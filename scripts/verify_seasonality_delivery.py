"""用户交付包的离线解压与验源；不导入或运行附件脚本。"""

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DEST = ROOT / 'backtest/data_seasonality/delivery_20261124'
RECEIPT = 'extraction_receipt.json'


def digest(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(chunk)
    return value.hexdigest()


def safe_name(name):
    path = PurePosixPath(name)
    if not name or '\\' in name or path.is_absolute() or '..' in path.parts:
        raise ValueError('附件路径越界: ' + name)
    return path


def inspect_archive(path):
    with zipfile.ZipFile(path) as archive:
        entries = archive.infolist()
        if not entries or sum(x.file_size for x in entries) > 1024 ** 3:
            raise ValueError('压缩包为空或解压体积超限')
        names = set()
        for item in entries:
            safe_name(item.filename)
            if item.filename in names or item.is_dir():
                raise ValueError('附件主键重复或含非预期目录')
            if stat.S_ISLNK(item.external_attr >> 16):
                raise ValueError('附件禁止符号链接')
            names.add(item.filename)
        manifest = json.loads(archive.read('manifest.json'))
        declared = manifest.get('files', [])
        if not declared or manifest.get('file_count') != len(declared):
            raise ValueError('清单数量错误')
        seen = set()
        for item in declared:
            name = item['file']
            safe_name(name)
            if name in seen:
                raise ValueError('清单主键重复')
            seen.add(name)
            # 核心包只携带完整清单中的文档子集，缺行情文件不冒充完整包。
            if name not in names:
                continue
            data = archive.read(name)
            if len(data) != item['bytes'] or hashlib.sha256(data).hexdigest() != item['sha256']:
                raise ValueError('清单哈希不匹配: ' + name)
        return manifest, names


def extract(full_zip, core_zip, dest):
    dest = Path(dest).resolve()
    if dest.exists():
        raise ValueError('目标已存在，请先 verify 或选择新目录，禁止覆盖')
    full_zip, core_zip = Path(full_zip).resolve(), Path(core_zip).resolve()
    full_manifest, names = inspect_archive(full_zip)
    inspect_archive(core_zip)
    if any(x['file'] not in names for x in full_manifest['files']):
        raise ValueError('完整包缺少清单文件')
    with zipfile.ZipFile(full_zip) as full, zipfile.ZipFile(core_zip) as core:
        for name in set(full.namelist()) & set(core.namelist()):
            if full.read(name) != core.read(name):
                raise ValueError('两包同名附件内容不同: ' + name)
    dest.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix='.delivery_', dir=dest.parent))
    try:
        receipt = {'schema_version': 1, 'archives': {}, 'files': {}}
        for label, source in [('full', full_zip), ('core', core_zip)]:
            receipt['archives'][label] = {'source_path': str(source), 'sha256': digest(source)}
            with zipfile.ZipFile(source) as archive:
                for item in archive.infolist():
                    relative = label + '/' + item.filename
                    target = staging / relative
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with archive.open(item) as src, target.open('xb') as dst:
                        shutil.copyfileobj(src, dst)
                    receipt['files'][relative] = {'bytes': target.stat().st_size, 'sha256': digest(target)}
        (staging / RECEIPT).write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + '\n')
        # 发布前再次检查，已有输入始终不覆盖。
        if dest.exists():
            raise ValueError('目标在发布前已存在')
        os.rename(staging, dest)
    finally:
        if staging.exists():
            shutil.rmtree(staging)
    return verify(dest)


def verify(dest):
    dest = Path(dest).resolve()
    receipt_path = dest / RECEIPT
    if receipt_path.is_symlink():
        raise ValueError('回执禁止符号链接')
    receipt = json.loads(receipt_path.read_text())
    files = receipt.get('files', {})
    if not files:
        raise ValueError('验源回执没有附件')
    actual = {str(p.relative_to(dest)) for p in dest.rglob('*') if p.is_file()}
    if actual != set(files) | {RECEIPT}:
        raise ValueError('解压目录出现额外附件或文件缺失')
    for name, expected in files.items():
        safe_name(name)
        path = dest / name
        if path.is_symlink() or not path.resolve().is_relative_to(dest):
            raise ValueError('附件路径越界: ' + name)
        if not path.is_file() or path.stat().st_size != expected['bytes'] or digest(path) != expected['sha256']:
            raise ValueError('附件篡改或缺失: ' + name)
    return {'status': 'VERIFIED', 'file_count': len(files), 'input_fingerprint': digest(receipt_path)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['extract', 'verify'])
    parser.add_argument('--dest', type=Path, default=DEFAULT_DEST)
    parser.add_argument('--full-zip', type=Path, default=Path.home() / 'Downloads/A股季节数据包_v1_完整.zip')
    parser.add_argument('--core-zip', type=Path, default=Path.home() / 'Downloads/核心文档与时间线.zip')
    args = parser.parse_args()
    result = extract(args.full_zip, args.core_zip, args.dest) if args.action == 'extract' else verify(args.dest)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
