import ctypes
import errno
import json
import os
import time
import uuid

# 资源coalition由内核继承，脱组、清空环境和父进程退出均不改变归属。
lib = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_ulonglong,
                            ctypes.c_void_p, ctypes.c_int]
lib.proc_listpids.argtypes = [ctypes.c_uint, ctypes.c_uint, ctypes.c_void_p, ctypes.c_int]
lib.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint]
lib.coalition_info_resource_usage.argtypes = [ctypes.c_ulonglong, ctypes.c_void_p, ctypes.c_size_t]
system = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
boot_buffer = ctypes.create_string_buffer(128)
boot_size = ctypes.c_size_t(ctypes.sizeof(boot_buffer))
if system.sysctlbyname(b'kern.bootsessionuuid', boot_buffer, ctypes.byref(boot_size), None, 0):
    raise OSError(ctypes.get_errno(), '系统启动身份探测失败')
BOOT = boot_buffer.value.decode('ascii')


class Timebase(ctypes.Structure):
    _fields_ = [('numer', ctypes.c_uint32), ('denom', ctypes.c_uint32)]


timebase = Timebase()
system.mach_timebase_info.argtypes = [ctypes.POINTER(Timebase)]
system.mach_absolute_time.restype = ctypes.c_uint64
if system.mach_timebase_info(ctypes.byref(timebase)) or not timebase.denom:
    raise RuntimeError('系统运行时钟读取失败')


def awake_ms():
    # 此时钟在系统休眠时暂停，跨进程使用同一系统启动纪元。
    return system.mach_absolute_time() * timebase.numer / timebase.denom / 1000000


def pid_info(pid, flavor, size):
    data = ctypes.create_string_buffer(size)
    ctypes.set_errno(0)
    copied = lib.proc_pidinfo(pid, flavor, 0, data, size)
    if copied == size:
        return data.raw
    error = ctypes.get_errno()
    if error == errno.ESRCH:
        return None
    raise OSError(error or errno.EIO, '内核进程身份探测失败')


def identity(pid):
    data = pid_info(pid, 17, 56)
    if data is None:
        return None
    return {'pid': pid, 'birth': str(int.from_bytes(data[16:24], 'little')), 'boot': BOOT}


def coalition(pid):
    data = pid_info(pid, 20, 40)
    if data is None:
        return None
    return str(int.from_bytes(data[:8], 'little'))


def is_member(pid, scope):
    return scope['boot'] == BOOT and coalition(pid) == scope['id']


def active(scope):
    if scope['boot'] != BOOT:
        return 0
    data = (ctypes.c_ulonglong * 100)()
    ctypes.set_errno(0)
    if lib.coalition_info_resource_usage(int(scope['id']), data, ctypes.sizeof(data)):
        error = ctypes.get_errno()
        # 内核只能在没有成员后回收作用域；编号在本次系统启动内不复用。
        if error == errno.ESRCH:
            return 0
        raise OSError(error or errno.EIO, '监管作用域探测失败')
    if data[0] < data[1]:
        raise RuntimeError('内核作用域计数无效')
    return data[0] - data[1]


def members(scope):
    size = lib.proc_listpids(4, os.getuid(), None, 0)
    if size <= 0:
        raise OSError(ctypes.get_errno() or errno.EIO, '内核进程清单探测失败')
    buffer = (ctypes.c_int * (size // 4 + 1024))()
    copied = lib.proc_listpids(4, os.getuid(), buffer, ctypes.sizeof(buffer))
    if copied <= 0 or copied >= ctypes.sizeof(buffer):
        raise RuntimeError('内核进程清单不完整')
    result = []
    for pid in buffer[:copied // 4]:
        if pid <= 0:
            continue
        if coalition(pid) == scope['id']:
            value = identity(pid)
            if value:
                result.append(value)
    return result


def trusted_members(scope, exclude):
    # 只豁免已核实出生身份和内核归属的原生宿主，不能用任意PID降低清理标准。
    trusted = {exclude} if exclude else set()
    host = scope.get('nativeHost')
    if exclude and host and identity(host['pid']) == host:
        if coalition(host['pid']) != scope['id']:
            raise RuntimeError('原生宿主监管归属已变化')
        trusted.add(host['pid'])
    return trusted


def clean(scope, exclude=None, timeout=3):
    if scope['boot'] != BOOT:
        return True
    started = time.monotonic()
    prefix = scope['control']
    temporary = prefix + '.' + uuid.uuid4().hex + '.tmp'
    with open(temporary, 'w', encoding='utf-8') as file:
        json.dump({'executionId': scope['executionId']}, file)
    os.replace(temporary, prefix + '.stop')
    # 不给缓存PID发信号，节点看门狗核验归属后在自己的进程上下文结束自身。
    # 未接入安全终止通道的成员会阻止清理确认，不得因其自然退出静默抹去缺口。
    while time.monotonic() - started < timeout:
        if os.path.exists(prefix + '.unmanaged-active'):
            return False
        trusted = trusted_members(scope, exclude)
        if active(scope) == len(trusted):
            if exclude and coalition(exclude) != scope['id']:
                raise RuntimeError('守护者监管归属已变化')
            return True
        if time.monotonic() - started > 1:
            for member in members(scope):
                if member['pid'] in trusted:
                    continue
                file = prefix + '.node-' + str(member['pid']) + '-' + member['birth']
                if not os.path.exists(file):
                    with open(prefix + '.unmanaged-active', 'w', encoding='utf-8') as output:
                        json.dump(member, output)
                    return False
        time.sleep(.025)
    return False


def create(spec):
    cid = coalition(os.getpid())
    if not cid or cid == spec['supervisorCoalition']:
        raise RuntimeError('未建立独立内核监管作用域，拒绝启动模型')
    scope = {'platform': 'darwin', 'id': cid, 'boot': BOOT, 'label': spec['label'],
             'domain': spec['domain'],
             'control': spec['prefix'], 'executionId': spec['executionId']}
    if spec.get('nativeHostBinary'):
        parent = os.getppid()
        data = ctypes.create_string_buffer(4096)
        copied = lib.proc_pidpath(parent, data, ctypes.sizeof(data))
        if (str(parent) != os.environ.get('AGENTFLOW_NATIVE_HOST_PID') or not copied
                or os.path.realpath(data.value.decode()) != os.path.realpath(spec['nativeHostBinary'])
                or coalition(parent) != cid):
            raise RuntimeError('原生宿主身份或内核归属不匹配，拒绝启动模型')
        scope['nativeHost'] = identity(parent)
        if not scope['nativeHost']:
            raise RuntimeError('原生宿主出生身份未确认')
    if active(scope) != len(trusted_members(scope, os.getpid())):
        raise RuntimeError('初始作用域不独占，拒绝启动模型')
    return scope


def acknowledge(scope, guardian):
    # 人工请求只能解除已独立核实的阻塞，不能用布尔确认跳过内核计数。
    if scope['boot'] != BOOT or identity(guardian['pid']) != guardian:
        return False
    if coalition(guardian['pid']) != scope['id'] or active(scope) != len(trusted_members(scope, guardian['pid'])):
        return False
    file = scope['control'] + '.unmanaged-active'
    if os.path.exists(file):
        os.unlink(file)
    return True
