"""公共数据合同、枚举常量、哈希与安全落盘工具（禁止 NaN/Infinity 与静默覆盖）。"""
from datetime import datetime, timezone, timedelta
import hashlib
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
SHANGHAI_TZ = timezone(timedelta(hours=8))

PROBLEM_TYPES = (
    'IMPLEMENTATION_DEFECT',
    'DATA_LIMITATION',
    'ESTIMAND_CHANGE',
    'NEGATIVE_RESULT',
)

DATA_STATUS = (
    'KNOWN_EVALUABLE',
    'KNOWN_NOT_APPLICABLE',
    'MISSING_FIELD',
    'ORDER_UNKNOWN',
)

SIGNAL_ACTION = (
    'BUY',
    'WAIT',
    'KNOWN_NOT_MET',
    'UNKNOWN',
)

QUOTE_EXECUTABILITY = (
    'QUOTE_FILLABLE',
    'CONFIRMED_UNFILLABLE',
    'FILL_UNCERTAIN',
    'NOT_APPLICABLE',
)

EXECUTION_STATUS = (
    'FILLED',
    'CONFIRMED_UNFILLABLE',
    'FILL_UNCERTAIN',
    'NOT_APPLICABLE',
)

OUTCOME_STATUS = (
    'SETTLED',
    'KNOWN_MTM_UNSETTLED',
    'OUTCOME_MISSING',
    'RIGHT_CENSORED_END',
    'NOT_APPLICABLE',
)


def now_shanghai_iso():
    return datetime.now(SHANGHAI_TZ).isoformat(timespec='seconds')


def sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def sha256_obj(obj):
    raw = json.dumps(obj, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(',', ':'))
    return hashlib.sha256(raw.encode('utf8')).hexdigest()


def rel_posix(path, base=ROOT):
    try:
        return Path(path).resolve().relative_to(Path(base).resolve()).as_posix()
    except ValueError:
        return Path(path).as_posix()


def assert_no_nan(obj, trail='root'):
    if isinstance(obj, float):
        if not math.isfinite(obj):
            raise ValueError(f'检测到非法浮点值 {obj!r} 于 {trail}')
        return
    if isinstance(obj, dict):
        for k, v in obj.items():
            assert_no_nan(v, f'{trail}.{k}')
    elif isinstance(obj, (list, tuple)):
        for i, v in enumerate(obj):
            assert_no_nan(v, f'{trail}[{i}]')


def make_envelope(schema_version, batch_id, protocol_hash, source_hashes, payload, generated_at=None):
    """构造满足 §11.1 合同的统一 JSON 顶层包络。"""
    doc = {
        'schema_version': schema_version,
        'batch_id': batch_id,
        'protocol_hash': protocol_hash,
        'source_hashes': source_hashes,
        'generated_at': generated_at or now_shanghai_iso(),
        'timezone': 'Asia/Shanghai',
    }
    doc.update(payload)
    assert_no_nan(doc)
    return doc


def write_json(path, obj, indent=2):
    assert_no_nan(obj)
    target = Path(path)
    with target.open('x', encoding='utf8') as f:
        json.dump(obj, f, ensure_ascii=False, allow_nan=False, indent=indent)
    return sha256_file(target)


def write_jsonl(path, rows):
    target = Path(path)
    count = 0
    with target.open('x', encoding='utf8') as f:
        for idx, row in enumerate(rows):
            assert_no_nan(row, f'jsonl[{idx}]')
            f.write(json.dumps(row, ensure_ascii=False, allow_nan=False, separators=(',', ':')) + '\n')
            count += 1
    return count, sha256_file(target)
