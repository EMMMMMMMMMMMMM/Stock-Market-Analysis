import ctypes
from ctypes import wintypes as W
import os
import subprocess
import time

# Job句柄固定监管对象；创建时加入且禁止breakaway，不依赖PID或父子轮询。
k = ctypes.WinDLL('kernel32', use_last_error=True)
HANDLE = W.HANDLE
SIZE = ctypes.c_size_t
ULONG = ctypes.c_ulonglong


class BasicLimit(ctypes.Structure):
    _fields_ = [('processTime', ULONG), ('jobTime', ULONG), ('flags', W.DWORD),
                ('minWorking', SIZE), ('maxWorking', SIZE), ('active', W.DWORD),
                ('affinity', SIZE), ('priority', W.DWORD), ('scheduling', W.DWORD)]


class ExtendedLimit(ctypes.Structure):
    _fields_ = [('basic', BasicLimit), ('io', ULONG * 6), ('processMemory', SIZE),
                ('jobMemory', SIZE), ('peakProcess', SIZE), ('peakJob', SIZE)]


class Accounting(ctypes.Structure):
    _fields_ = [('times', ULONG * 4), ('faults', W.DWORD), ('total', W.DWORD),
                ('active', W.DWORD), ('terminated', W.DWORD)]


class Startup(ctypes.Structure):
    _fields_ = [('cb', W.DWORD), ('reserved', W.LPWSTR), ('desktop', W.LPWSTR),
                ('title', W.LPWSTR), ('x', W.DWORD), ('y', W.DWORD),
                ('xSize', W.DWORD), ('ySize', W.DWORD), ('xChars', W.DWORD),
                ('yChars', W.DWORD), ('fill', W.DWORD), ('flags', W.DWORD),
                ('show', W.WORD), ('reservedSize', W.WORD), ('reservedBytes', ctypes.c_void_p),
                ('stdin', HANDLE), ('stdout', HANDLE), ('stderr', HANDLE)]


class StartupEx(ctypes.Structure):
    _fields_ = [('startup', Startup), ('attributes', ctypes.c_void_p)]


class ProcessInfo(ctypes.Structure):
    _fields_ = [('process', HANDLE), ('thread', HANDLE), ('pid', W.DWORD), ('tid', W.DWORD)]


def bind(name, args, result=W.BOOL):
    f = getattr(k, name)
    f.argtypes, f.restype = args, result
    return f


create_job = bind('CreateJobObjectW', [ctypes.c_void_p, W.LPCWSTR], HANDLE)
open_job = bind('OpenJobObjectW', [W.DWORD, W.BOOL, W.LPCWSTR], HANDLE)
close = bind('CloseHandle', [HANDLE])
query_job = bind('QueryInformationJobObject', [HANDLE, ctypes.c_int, ctypes.c_void_p, W.DWORD, ctypes.c_void_p])
set_job = bind('SetInformationJobObject', [HANDLE, ctypes.c_int, ctypes.c_void_p, W.DWORD])
terminate_job = bind('TerminateJobObject', [HANDLE, W.UINT])
open_process = bind('OpenProcess', [W.DWORD, W.BOOL, W.DWORD], HANDLE)
process_times = bind('GetProcessTimes', [HANDLE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p])
get_code = bind('GetExitCodeProcess', [HANDLE, ctypes.POINTER(W.DWORD)])
wait_handle = bind('WaitForSingleObject', [HANDLE, W.DWORD], W.DWORD)
init_attributes = bind('InitializeProcThreadAttributeList', [ctypes.c_void_p, W.DWORD, W.DWORD, ctypes.POINTER(SIZE)])
update_attribute = bind('UpdateProcThreadAttribute', [ctypes.c_void_p, W.DWORD, SIZE, ctypes.c_void_p, SIZE, ctypes.c_void_p, ctypes.c_void_p])
delete_attributes = bind('DeleteProcThreadAttributeList', [ctypes.c_void_p], None)
create_process = bind('CreateProcessW', [W.LPCWSTR, W.LPWSTR, ctypes.c_void_p, ctypes.c_void_p,
                                      W.BOOL, W.DWORD, ctypes.c_void_p, W.LPCWSTR,
                                      ctypes.c_void_p, ctypes.POINTER(ProcessInfo)])
get_std = bind('GetStdHandle', [W.DWORD], HANDLE)
set_handle = bind('SetHandleInformation', [HANDLE, W.DWORD, W.DWORD])
in_job = bind('IsProcessInJob', [HANDLE, HANDLE, ctypes.POINTER(W.BOOL)])
job_handle = None


def checked(value):
    if not value:
        raise ctypes.WinError(ctypes.get_last_error())
    return value


def identity(pid):
    handle = open_process(0x101000, False, pid)
    if not handle:
        if ctypes.get_last_error() == 87:
            return None
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        times = [ULONG() for _ in range(4)]
        checked(process_times(handle, *(ctypes.byref(item) for item in times)))
        code = W.DWORD()
        checked(get_code(handle, ctypes.byref(code)))
        status = wait_handle(handle, 0)
        if status not in (0, 258):
            raise ctypes.WinError(ctypes.get_last_error())
        return {'pid': pid, 'birth': str(times[0].value)} if status == 258 else None
    finally:
        close(handle)


def create(spec):
    global job_handle
    name = 'Local\\AgentFlow-' + spec['executionId']
    job_handle = checked(create_job(None, name))
    if ctypes.get_last_error() == 183:
        close(job_handle)
        raise RuntimeError('监管Job名称已被占用，拒绝接纳未知成员')
    limits = ExtendedLimit()
    limits.basic.flags = 0x2000
    checked(set_job(job_handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)))
    return {'platform': 'win32', 'id': name}


def active(scope):
    handle = open_job(4, False, scope['id'])
    if not handle:
        if ctypes.get_last_error() == 2:
            return None
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        data = Accounting()
        checked(query_job(handle, 1, ctypes.byref(data), ctypes.sizeof(data), None))
        return data.active
    finally:
        close(handle)


def is_member(pid, scope):
    process = checked(open_process(0x400, False, pid))
    job = open_job(4, False, scope['id'])
    try:
        if not job:
            if ctypes.get_last_error() == 2:
                return False
            raise ctypes.WinError(ctypes.get_last_error())
        result = W.BOOL()
        checked(in_job(process, job, ctypes.byref(result)))
        return bool(result.value)
    finally:
        close(process)
        if job:
            close(job)


def clean(scope, exclude=None, timeout=3):
    handle = open_job(12, False, scope['id'])
    if not handle:
        if ctypes.get_last_error() == 2:
            return False
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        checked(terminate_job(handle, 1))
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if active(scope) == 0:
                return True
            time.sleep(.025)
        return False
    finally:
        close(handle)


class Model:
    def __init__(self, handle):
        self.handle, self.returncode = handle, None

    def poll(self):
        status = wait_handle(self.handle, 0)
        if status == 258:
            return None
        if status != 0:
            raise ctypes.WinError(ctypes.get_last_error())
        code = W.DWORD()
        checked(get_code(self.handle, ctypes.byref(code)))
        self.returncode = code.value
        return self.returncode

    def wait(self):
        checked(wait_handle(self.handle, 3000) == 0)
        result = self.poll()
        close(self.handle)
        return result


def start(spec):
    size = SIZE()
    init_attributes(None, 1, 0, ctypes.byref(size))
    attributes = ctypes.create_string_buffer(size.value)
    checked(init_attributes(attributes, 1, 0, ctypes.byref(size)))
    try:
        handles = (HANDLE * 1)(job_handle)
        checked(update_attribute(attributes, 0, 0x2000d, handles, ctypes.sizeof(handles), None, None))
        startup = StartupEx()
        startup.startup.cb = ctypes.sizeof(startup)
        startup.startup.flags = 0x100
        startup.startup.stdin = get_std(-10 & 0xffffffff)
        startup.startup.stdout = get_std(-11 & 0xffffffff)
        startup.startup.stderr = get_std(-12 & 0xffffffff)
        for handle in [startup.startup.stdin, startup.startup.stdout, startup.startup.stderr]:
            if handle and handle != ctypes.c_void_p(-1).value:
                checked(set_handle(handle, 1, 1))
        startup.attributes = ctypes.cast(attributes, ctypes.c_void_p)
        command = ctypes.create_unicode_buffer(subprocess.list2cmdline([
            spec['node'], spec['windowsChild'], spec['specFile']]))
        # Job在CreateProcess内部完成分配；创建者崩溃没有分配前逃逸窗口。
        environment = ctypes.create_unicode_buffer('\0'.join(
            key + '=' + value for key, value in sorted(spec['env'].items())) + '\0\0')
        result = ProcessInfo()
        checked(create_process(spec['node'], command, None, None, True, 0x80000 | 0x400 | 0x8000000,
                               environment, spec['cwd'], ctypes.byref(startup), ctypes.byref(result)))
        close(result.thread)
        return Model(result.process)
    finally:
        delete_attributes(attributes)
