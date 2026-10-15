import os
import tempfile


def check(spec):
    # 必须在实际守护者中执行，桌面进程的读取成功不能替代此结果。
    root = os.path.realpath(spec['cwd'])
    access = spec.get('access', {})
    files = access.get('readFiles', [])
    directories = access.get('writeDirs', [root])
    checks = []
    for file in files:
        target = os.path.realpath(file)
        try:
            with open(target, 'rb') as source:
                source.read(1)
            checks.append({'path': target, 'operation': 'read'})
        except OSError as error:
            return {'ok': False, 'code': 'PROJECT_ACCESS_DENIED', 'path': target,
                    'operation': 'read', 'errno': error.errno, 'message': str(error)}
    for directory in directories:
        target = os.path.realpath(directory)
        try:
            # 只建立和删除本次唯一探针，不改动项目已有文件。
            with tempfile.TemporaryDirectory(prefix='.agentflow-access-', dir=target) as probe:
                file = os.path.join(probe, 'probe')
                with open(file, 'xb') as output:
                    output.write(b'access-probe')
                    output.flush()
                    os.fsync(output.fileno())
                with open(file, 'rb') as source:
                    if source.read() != b'access-probe':
                        raise OSError('目录读写核验不一致')
            checks.append({'path': target, 'operation': 'write'})
        except OSError as error:
            return {'ok': False, 'code': 'PROJECT_ACCESS_DENIED', 'path': target,
                    'operation': 'write', 'errno': error.errno, 'message': str(error)}
    return {'ok': True, 'checks': checks}
