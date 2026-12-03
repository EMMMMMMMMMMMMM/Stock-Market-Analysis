"""可重跑回执生成与分级核验模块（§3：产物/源码/验收器版本分离报告）。"""
import hashlib
import json
import platform
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
PHASE2_DIR = Path(__file__).resolve().parent
FROZEN_SCRIPTS = [
    'backtest/yeren_replay/run_m01_power_5m_replay.py',
    'backtest/yeren_replay/run_m04_m07_m11b_local_replay.py',
    'backtest/yeren_replay/m01_r2/loader.py',
    'backtest/yeren_replay/m01_r2/decisions.py',
    'backtest/yeren_replay/m01_r2/settlement.py',
]


def sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _rel(path, base):
    try:
        return Path(path).resolve().relative_to(Path(base).resolve()).as_posix()
    except ValueError:
        return Path(path).as_posix()


def git_head():
    try:
        return subprocess.check_output(
            ['git', 'rev-parse', 'HEAD'], cwd=str(ROOT), stderr=subprocess.DEVNULL
        ).decode('utf8').strip()
    except Exception:
        return None


def collect_code_hashes():
    return {
        p.name: sha256_file(p)
        for p in sorted(PHASE2_DIR.glob('*.py'))
    }


def collect_frozen_hashes():
    out = {}
    for rel in FROZEN_SCRIPTS:
        p = ROOT / rel
        if p.exists():
            out[rel] = sha256_file(p)
    return out


def build_manifest(out_dir, std_dir, minute_dir, run_args, verifier_path=None):
    """为新批次生成精选复现回执（使用相对路径便于跨机对比）。"""
    out_dir = Path(out_dir).resolve()
    verifier = Path(verifier_path) if verifier_path else (ROOT / 'scripts/verify_yeren_phase2.py')
    artifacts = {}
    for p in sorted(out_dir.glob('*.json')):
        if p.name in ('manifest.json', 'manifest_verifier_supplement.json'):
            continue
        artifacts[p.name] = sha256_file(p)

    # 将输入文件清单转存为相对路径键，便于换目录复跑后语义一致对比。
    inputs_rel = {}
    inputs_path = out_dir / 'inputs.json'
    if inputs_path.exists():
        raw_inputs = json.loads(inputs_path.read_bytes())
        for k, v in sorted(raw_inputs.items()):
            inputs_rel[_rel(k, std_dir)] = v
    minute_rel = {}
    min_path = out_dir / 'minute_inputs.json'
    if min_path.exists():
        raw_min = json.loads(min_path.read_bytes())
        for k, v in sorted(raw_min.items()):
            rel_k = _rel(k, minute_dir) if str(Path(minute_dir).resolve()) in k else _rel(k, std_dir)
            minute_rel[rel_k] = v

    family = json.loads((out_dir / 'family.json').read_bytes()) if (out_dir / 'family.json').exists() else None
    manifest = {
        'schema_version': 'phase2_manifest_v2',
        'base_commit': git_head(),
        'python': platform.python_version(),
        'platform': platform.platform(),
        'windows_tested': platform.system().lower().startswith('win'),
        'run_args': {
            'std_rel': _rel(std_dir, ROOT),
            'minute_rel': _rel(minute_dir, ROOT),
            'out_name': out_dir.name,
            **({k: v for k, v in (run_args or {}).items()}),
        },
        'code_sha256': collect_code_hashes(),
        'verifier_sha256': sha256_file(verifier) if verifier.exists() else None,
        'frozen_sha256': collect_frozen_hashes(),
        'inputs_count': len(inputs_rel),
        'inputs_digest': hashlib.sha256(
            json.dumps(inputs_rel, sort_keys=True, separators=(',', ':')).encode()
        ).hexdigest(),
        'minute_inputs_count': len(minute_rel),
        'minute_inputs_digest': hashlib.sha256(
            json.dumps(minute_rel, sort_keys=True, separators=(',', ':')).encode()
        ).hexdigest(),
        'artifacts_sha256': artifacts,
        'artifact_count': len(artifacts),
        'family': family,
    }
    return manifest


def write_manifest(out_dir, std_dir, minute_dir, run_args=None, verifier_path=None):
    manifest = build_manifest(out_dir, std_dir, minute_dir, run_args, verifier_path)
    target = Path(out_dir) / 'manifest.json'
    with target.open('x', encoding='utf8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    return manifest


def verify_batch(batch_dir, verifier_path=None):
    """分级核验批次：分别报告产物一致、运行源码一致、当前验收器版本差异。"""
    batch_dir = Path(batch_dir).resolve()
    manifest_path = batch_dir / 'manifest.json'
    if not manifest_path.exists():
        return {
            'ok': False,
            'error_type': 'MISSING_MANIFEST',
            'detail': f'缺少回执文件: {manifest_path}',
        }
    manifest = json.loads(manifest_path.read_bytes())
    expected_artifacts = manifest.get('artifacts_sha256', {})
    missing_files = []
    corrupted_files = []
    for name, expected_hash in sorted(expected_artifacts.items()):
        p = batch_dir / name
        if not p.exists():
            missing_files.append(name)
        else:
            actual_hash = sha256_file(p)
            if actual_hash != expected_hash:
                corrupted_files.append({
                    'file': name,
                    'expected': expected_hash,
                    'actual': actual_hash,
                })

    artifacts_match = not missing_files and not corrupted_files

    # 核对运行源码指纹（兼容旧回执在 protocol.json 中的 code 字段与新回执 code_sha256）
    recorded_code = manifest.get('code_sha256')
    if recorded_code is None and (batch_dir / 'protocol.json').exists():
        recorded_code = json.loads((batch_dir / 'protocol.json').read_bytes()).get('code', {})
    current_code = collect_code_hashes()
    code_diffs = {}
    if recorded_code:
        for k in sorted(set(recorded_code) | set(current_code)):
            if recorded_code.get(k) != current_code.get(k):
                code_diffs[k] = {'recorded': recorded_code.get(k), 'current': current_code.get(k)}
    code_match = bool(recorded_code) and not code_diffs

    # 核对验收器版本（旧回执字段为 test_source_sha256，新回执为 verifier_sha256）
    verifier = Path(verifier_path) if verifier_path else (ROOT / 'scripts/verify_yeren_phase2.py')
    recorded_verifier = manifest.get('verifier_sha256') or manifest.get('test_source_sha256')
    current_verifier = sha256_file(verifier) if verifier.exists() else None
    verifier_match = (recorded_verifier == current_verifier)

    error_type = None
    if missing_files:
        error_type = 'MISSING_ARTIFACT'
    elif corrupted_files:
        error_type = 'CORRUPTED_ARTIFACT'
    elif not verifier_match:
        error_type = 'VERIFIER_VERSION_DIFF'

    return {
        'ok': artifacts_match,
        'error_type': error_type,
        'artifacts_match': artifacts_match,
        'artifacts_checked': len(expected_artifacts),
        'missing_files': missing_files,
        'corrupted_files': corrupted_files,
        'code_match': code_match,
        'code_diffs': code_diffs,
        'verifier_match': verifier_match,
        'verifier_recorded_sha256': recorded_verifier,
        'verifier_current_sha256': current_verifier,
        'summary': (
            f"产物一致({len(expected_artifacts)}项)" if artifacts_match else f"产物异常({error_type})"
        ) + ' | ' + (
            '运行源码一致' if code_match else f'运行源码有差异({len(code_diffs)}项)'
        ) + ' | ' + (
            '当前验收器版本一致' if verifier_match else '当前验收器版本不同'
        ),
    }
