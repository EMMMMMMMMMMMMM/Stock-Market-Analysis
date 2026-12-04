"""跨机接续预检与重建脚本：核对代码/脚本完整性，并在新机缺少 phase2_followup_11 本地 JSON 时自动安全重建与校验。"""
import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backtest.yeren_replay.phase2.manifest_io import verify_batch
from backtest.yeren_replay.phase2.run import MIN, STD

REQUIRED_FILES = (
    'backtest/yeren_replay/run_m01_power_5m_replay.py',
    'backtest/yeren_replay/run_m04_m07_m11b_local_replay.py',
    'backtest/yeren_replay/m01_r2/loader.py',
    'backtest/yeren_replay/m01_r2/decisions.py',
    'backtest/yeren_replay/m01_r2/settlement.py',
    'backtest/yeren_replay/phase2/run.py',
    'backtest/yeren_replay/phase2/manifest_io.py',
    'backtest/yeren_replay/research_reset/baseline.py',
    'backtest/yeren_replay/research_reset/coverage.py',
    'backtest/yeren_replay/research_reset/coverage_m11b.py',
    'backtest/yeren_replay/research_reset/recognition.py',
    'backtest/yeren_replay/research_reset/p3_statistics.py',
    'backtest/yeren_replay/research_reset/p3_selection_season.py',
    'backtest/yeren_replay/research_reset/p3_timing.py',
    'backtest/yeren_replay/research_reset/p3_account.py',
    'scripts/verify_yeren_phase2.py',
    'scripts/run_yeren_research_reset.py',
    'scripts/verify_yeren_research_reset.py',
    'scripts/run_yeren_research_reset_p3.py',
    'scripts/verify_yeren_research_reset_p3.py',
    'backtest/output_yeren_replay/phase2_followup_11/manifest.json',
    'backtest/output_yeren_replay/research_reset_p0_p2_v4_1/baseline_receipt.json',
    'backtest/output_yeren_replay/research_reset_p3_v4_1/statistics.json',
)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--std', type=Path, default=STD, help='本地标准化日线目录')
    p.add_argument('--minute', type=Path, default=MIN, help='本地发电 5 分钟线目录')
    p.add_argument('--rebuild-phase2', action='store_true', help='若本地缺少 phase2_followup_11 30 份 JSON，自动重建并按 manifest 逐文件校验')
    p.add_argument('--run-tests', action='store_true', help='运行全部 34 项验证测试')
    args = p.parse_args()

    missing_code = [rel for rel in REQUIRED_FILES if not (ROOT / rel).is_file()]
    if missing_code:
        print('FAIL: 缺少仓库关键脚本/清单文件:', missing_code, file=sys.stderr)
        sys.exit(1)
    print(f'OK: 全部 {len(REQUIRED_FILES)} 项关键脚本与回执清单齐全')

    if not args.std.is_dir() or not args.minute.is_dir():
        print(f'WARN: 本地数据目录缺失，请确认 --std ({args.std}) 与 --minute ({args.minute}) 路径。', file=sys.stderr)
        sys.exit(2)
    print(f'OK: 本地数据目录存在 ({args.std.name}, {args.minute.name})')

    p2_dir = ROOT / 'backtest/output_yeren_replay/phase2_followup_11'
    rep = verify_batch(p2_dir)
    if rep['artifacts_match']:
        print(f"OK: phase2_followup_11 本地 30 份核心产物完整 ({rep['summary']})")
    elif args.rebuild_phase2:
        print('INFO: 本地缺少 phase2_followup_11 核心 JSON（Git 默认忽略大产物），开始安全重建...')
        with tempfile.TemporaryDirectory() as tmp:
            tmp_out = Path(tmp) / 'phase2_rebuild'
            subprocess.check_call([
                sys.executable, '-m', 'backtest.yeren_replay.phase2.run',
                '--out', str(tmp_out), '--std', str(args.std), '--minute', str(args.minute),
            ], cwd=str(ROOT))
            for fp in tmp_out.glob('*.json'):
                if fp.name in ('manifest.json', 'protocol.json'):
                    continue
                shutil.copy2(fp, p2_dir / fp.name)
        rep2 = verify_batch(p2_dir)
        if not rep2['artifacts_match']:
            print(f'FAIL: 重建后仍与 manifest 不一致: {rep2}', file=sys.stderr)
            sys.exit(1)
        print(f"OK: phase2_followup_11 重建并校验通过 ({rep2['summary']})")
    else:
        print(
            f"WARN: phase2_followup_11 缺少 {len(rep.get('missing_files', []))} 份本地 JSON 产物（Git 不跟踪大产物）。\n"
            f"请运行: python3 scripts/bootstrap_yeren_replay.py --rebuild-phase2 --run-tests",
            file=sys.stderr,
        )
        sys.exit(3)

    if args.run_tests:
        for script in ('scripts/verify_yeren_phase2.py', 'scripts/verify_yeren_research_reset.py', 'scripts/verify_yeren_research_reset_p3.py'):
            subprocess.check_call([sys.executable, str(ROOT / script)], cwd=str(ROOT))
        print('OK: 全部 34 项验证测试通过，本机已可无缝继续 P4–P6 任务。')


if __name__ == '__main__':
    main()
