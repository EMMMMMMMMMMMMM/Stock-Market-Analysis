import json
import os
import signal
import subprocess
import sys
import time
import threading
import socket
import uuid
from project_access import check as check_access
from heartbeat_clock import fresh

if sys.platform == 'darwin':
    import native_macos as backend
elif sys.platform == 'win32':
    import native_windows as backend
else:
    raise RuntimeError('当前原生监管仅支持Windows和macOS，禁止退回进程组清理')


def write(file, value):
    temporary = file + '.' + uuid.uuid4().hex + '.tmp'
    try:
        with open(temporary, 'w', encoding='utf-8') as output:
            json.dump(value, output, ensure_ascii=False)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, file)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def read(file):
    with open(file, encoding='utf-8') as source:
        return json.load(source)


def stop_primary(model):
    # 仅操作本守护者尚未回收的直接子进程，退出后的僵尸仍占据PID；禁止用于缓存后代PID。
    # 子进程的poll／wait均在本线程，Popen确认已回收时send_signal不会向复用PID发信号。
    if not model or model.poll() is not None:
        return
    model.terminate()
    try:
        model.wait(timeout=.5)
    except subprocess.TimeoutExpired:
        model.kill()
        model.wait()


def owner_healthy(spec, owner):
    if sys.platform == 'darwin':
        return fresh(owner, spec['executionId'], backend.awake_ms(), backend.BOOT, time.time() * 1000)
    return fresh(owner, spec['executionId'], None, None, time.time() * 1000)


def guard(spec):
    prefix = spec['prefix']
    scope = backend.create(spec)
    if sys.platform == 'darwin':
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        socket_file = os.path.join(os.path.dirname(prefix), 'control.sock')
        listener.bind(socket_file)
        os.chmod(socket_file, 0o600)
        listener.listen(128)

        def admit(connection):
            try:
                connection.settimeout(5)
                message = b''
                while b'\n' not in message and len(message) < 4096:
                    chunk = connection.recv(4096)
                    if not chunk:
                        raise RuntimeError('节点核验连接提前结束')
                    message += chunk
                data = json.loads(message)
                if data['executionId'] != spec['executionId']:
                    raise RuntimeError('节点不属于当前执行身份')
                # 连接者PID由内核提供，客户端不能指定另一个进程登记。
                pid = int.from_bytes(connection.getsockopt(0, 2, 4), 'little')
                who = backend.identity(pid)
                member = backend.is_member(pid, scope)
                if member and who and data.get('action') != 'lease':
                    write(prefix + '.node-' + str(pid) + '-' + who['birth'],
                          {'executionId': spec['executionId'], 'identity': who})
                result = {'ok': True, 'identity': who, 'member': member,
                          'ownerHealthy': owner_healthy(spec, read(prefix + '.heartbeat'))}
            except Exception as error:
                result = {'ok': False, 'error': str(error)}
            try:
                connection.sendall((json.dumps(result) + '\n').encode('utf-8'))
            finally:
                connection.close()

        def accept_nodes():
            while True:
                connection, _ = listener.accept()
                threading.Thread(target=admit, args=(connection,), daemon=True).start()

        threading.Thread(target=accept_nodes, daemon=True).start()
    me = backend.identity(os.getpid())
    # 先登记独立作用域，再做可能等待系统授权的预检；等待中也有完整清理身份。
    write(prefix + '.ready', {'executionId': spec['executionId'], 'scope': scope, 'identity': me})
    access = check_access(spec)
    write(prefix + '.access', {'executionId': spec['executionId'], 'result': access})
    stopping = not access['ok']

    def stop(*_):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    model = None
    code = 1 if access['ok'] else 78
    while True:
        try:
            owner = read(prefix + '.heartbeat')
            if not owner_healthy(spec, owner):
                stopping = True
            if backend.identity(spec['supervisor']['pid']) != spec['supervisor']:
                stopping = True
            if scope.get('nativeHost') and backend.identity(scope['nativeHost']['pid']) != scope['nativeHost']:
                stopping = True
            if os.path.exists(prefix + '.stop'):
                stopping = True
            if not model and not stopping and os.path.exists(prefix + '.permit'):
                permit = read(prefix + '.permit')
                if permit['executionId'] != spec['executionId'] or permit['scope'] != scope:
                    raise RuntimeError('启动许可不属于当前监管作用域')
                # 参数在作用域登记后一次性消费，辅助进程不得重启旧模型。
                os.unlink(prefix + '.permit')
                if sys.platform == 'win32':
                    model = backend.start(spec)
                else:
                    command = [spec['command']]
                    if spec['nodeScript']:
                        command.insert(0, spec['node'])
                    model = subprocess.Popen(command + spec['args'], cwd=spec['cwd'],
                                             env=spec['env'], stdin=subprocess.PIPE)
                    def send_input():
                        try:
                            model.stdin.write((spec.get('input') or '').encode('utf-8'))
                            model.stdin.close()
                        except BrokenPipeError:
                            pass
                    threading.Thread(target=send_input, daemon=True).start()
            if model and model.poll() is not None:
                code = model.returncode
                stopping = True
            if stopping:
                if sys.platform == 'darwin':
                    stop_primary(model)
                if os.path.exists(prefix + '.probe-block'):
                    raise RuntimeError('监管探测被阻断')
                exclude = os.getpid() if sys.platform == 'darwin' else None
                if backend.clean(scope, exclude):
                    if model:
                        model.wait()
                    write(prefix + '.done', {'executionId': spec['executionId'], 'scope': scope,
                                            'code': code, 'emptyConfirmed': True})
                    return
                raise RuntimeError('监管作用域仍有活动成员')
        except Exception as error:
            stopping = True
            write(prefix + '.scope-error', {'executionId': spec['executionId'], 'error': str(error)})
        time.sleep(.025)


def request(data):
    action = data['action']
    if action == 'runtime':
        return {'python': sys.executable}
    if action == 'identity':
        return {'identity': backend.identity(data['pid'])}
    if action == 'coalition':
        return {'id': backend.coalition(data['pid'])}
    if action == 'clock' and sys.platform == 'darwin':
        return {'awakeMs': backend.awake_ms(), 'boot': backend.BOOT, 'pid': os.getpid()}
    scope = data['scope']
    if scope['platform'] != sys.platform:
        raise RuntimeError('监管作用域与当前系统不匹配')
    if action == 'ack':
        if sys.platform != 'darwin':
            raise RuntimeError('当前平台不能用人工确认替代Job退出证明')
        return {'acknowledged': backend.acknowledge(scope, data['guardian'])}
    if sys.platform == 'darwin' and scope['boot'] != backend.BOOT:
        if action == 'probe':
            return {'active': 0, 'sameBoot': False}
        if action == 'clean':
            return {'empty': True}
    if data.get('prefix') and os.path.exists(data['prefix'] + '.probe-block'):
        raise RuntimeError('监管探测被阻断')
    if data.get('prefix') and os.path.exists(data['prefix'] + '.unmanaged-active'):
        raise RuntimeError('存在未接入安全终止通道的成员，须独立核实清理')
    if action == 'service':
        return {'identity': backend.identity(data['pid']), 'member': backend.is_member(data['pid'], scope)}
    if action == 'probe':
        return {'active': backend.active(scope),
                'sameBoot': sys.platform != 'darwin' or scope['boot'] == backend.BOOT}
    if action == 'clean':
        return {'empty': backend.clean(scope)}
    raise RuntimeError('未知原生监管请求')


if sys.argv[1] == 'guard':
    guard(read(sys.argv[2]))
elif sys.argv[1] == 'broker':
    for line in sys.stdin:
        data = json.loads(line)
        try:
            result = {'ok': True, **request(data)}
        except Exception as error:
            result = {'ok': False, 'error': str(error)}
        print(json.dumps({**result, 'requestId': data['requestId']}), flush=True)
else:
    try:
        print(json.dumps({'ok': True, **request(json.load(sys.stdin))}))
    except Exception as error:
        print(json.dumps({'ok': False, 'error': str(error)}))
