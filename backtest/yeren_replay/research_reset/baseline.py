"""P0 基线封存、历史批次完整性校验、问题登记与原文逐条件映射。"""
import json
import platform
import subprocess
from pathlib import Path

from backtest.yeren_replay.phase2.manifest_io import (
    collect_code_hashes,
    collect_frozen_hashes,
    verify_batch,
)
from . import SCHEMA_VERSION
from .schema import (
    PROBLEM_TYPES,
    ROOT,
    make_envelope,
    rel_posix,
    sha256_file,
    sha256_obj,
)

RESET_DIR = Path(__file__).resolve().parent
DEFAULT_PHASE2_BATCH_A = ROOT / 'backtest/output_yeren_replay/phase2_followup_11'
DEFAULT_PHASE2_BATCH_B = ROOT / 'backtest/output_yeren_replay/phase2_followup_12'
VERIFIER_PHASE2 = ROOT / 'scripts/verify_yeren_phase2.py'


class BaselineIntegrityError(RuntimeError):
    """基线回执缺失、产物哈希损坏或双跑不一致时显式失败，绝不静默回退旧批次。"""


def _git_output(args):
    try:
        return subprocess.check_output(
            ['git', *args], cwd=str(ROOT), stderr=subprocess.DEVNULL
        ).decode('utf8').strip()
    except Exception:
        return None


def collect_reset_code_hashes():
    files = list(sorted(RESET_DIR.glob('*.py')))
    for rel in ('scripts/run_yeren_research_reset.py', 'scripts/verify_yeren_research_reset.py'):
        p = ROOT / rel
        if p.exists():
            files.append(p)
    return {rel_posix(p, ROOT): sha256_file(p) for p in files}


def _reconcile_phase2_numbers(batch_dir):
    """从 phase2_followup_11 落盘 JSON 直接对平 §十三 核心基线数字。"""
    def load_j(name):
        p = batch_dir / name
        if not p.exists():
            raise BaselineIntegrityError(f'缺少基线核心文件: {p}')
        return json.loads(p.read_bytes())

    checks = load_j('checks.json')
    family = load_j('family.json')
    e_intra = load_j('E_intraday_season.json')
    e_close = load_j('E_close_next_season.json')
    c_intra = load_j('C_intraday_season.json')
    c_close = load_j('C_close_next_season.json')
    m01_a = load_j('M01_A.json')
    m01_b = load_j('M01_B.json')
    m01_ab = load_j('M01_AB.json')
    m04 = load_j('M04.json')
    m07a = load_j('M07a.json')
    m07b = load_j('M07b.json')

    hist_pass_count = sum(1 for v in checks.values() if v.get('historical_pass'))
    e_sc = e_intra['scenarios']
    m11b_e_delta_main = round(e_sc['main']['rule']['return_pct'] - e_sc['main']['mean_random_return_pct'], 2)
    m11b_e_delta_top1 = round(e_sc['omit_top1']['rule']['return_pct'] - e_sc['omit_top1']['mean_random_return_pct'], 2)
    m11b_e_delta_top3 = round(e_sc['omit_top3']['rule']['return_pct'] - e_sc['omit_top3']['mean_random_return_pct'], 2)

    return {
        'historical_pass_count': hist_pass_count,
        'family_total_branches': len(checks),
        'r6_started': False,
        'primary_bh_min_q': min(v for v in family['q'].values() if v is not None),
        'exploratory_mtm_min_q': min(family['sensitivity_families']['all_order_attempts_mtm']['q'].values()),
        'exploratory_closed_draws_min_q': min(family['sensitivity_families']['paired_closed_draws']['q'].values()),
        'm01_a': {
            'source_file': 'M01_A.json',
            'days_known': m01_a['capture']['days_known_observable'],
            'days_total': m01_a['capture']['days'],
            'waves_known': m01_a['capture']['waves_observable_known'],
            'hit_known_day': m01_a['capture']['hit_known_observable_day'],
            'hit_all_waves': m01_a['capture']['hit_all_waves'],
            'all_waves': m01_a['capture']['all_waves_2020_to_cut'],
            'signals': m01_a['capture']['signals'],
            'trades': m01_a['base']['n'],
            'complete_pairs': m01_a['events']['n'],
            'all_attempts_mtm_pp': round(m01_a['events']['all_order_attempts_mtm']['avg_pp'], 4),
        },
        'm01_b': {
            'source_file': 'M01_B.json',
            'days_known': m01_b['capture']['days_known_observable'],
            'days_total': m01_b['capture']['days'],
            'waves_known': m01_b['capture']['waves_observable_known'],
            'hit_known_day': m01_b['capture']['hit_known_observable_day'],
            'hit_all_waves': m01_b['capture']['hit_all_waves'],
            'all_waves': m01_b['capture']['all_waves_2020_to_cut'],
            'signals': m01_b['capture']['signals'],
            'trades': m01_b['base']['n'],
            'rule_return_pct': round(m01_b['base']['return_pct'], 2),
            'all_attempts_mtm_pp': round(m01_b['events']['all_order_attempts_mtm']['avg_pp'], 4),
        },
        'm01_ab': {
            'source_file': 'M01_AB.json',
            'days_known': m01_ab['capture']['days_known_observable'],
            'waves_known': m01_ab['capture']['waves_observable_known'],
            'hit_known_day': m01_ab['capture']['hit_known_observable_day'],
            'hit_all_waves': m01_ab['capture']['hit_all_waves'],
            'all_waves': m01_ab['capture']['all_waves_2020_to_cut'],
            'signals': m01_ab['capture']['signals'],
            'trades': m01_ab['base']['n'],
        },
        'm11b_power_intraday_season': {
            'source_file': 'E_intraday_season.json',
            'complete_pairs': e_intra['events']['n'],
            'opportunities': e_intra['events']['opportunities'],
            'complete_pairs_avg_pp': round(e_intra['events']['avg_pp'], 4),
            'all_attempts_mtm_pp': round(e_intra['events']['all_order_attempts_mtm']['avg_pp'], 4),
            'year_ci95_pp': [round(x, 4) for x in e_intra['events']['year']['ci95']],
            'account_delta_main_pp': m11b_e_delta_main,
            'account_delta_omit_top1_pp': m11b_e_delta_top1,
            'account_delta_omit_top3_pp': m11b_e_delta_top3,
        },
        'm11b_power_close_next_season': {
            'source_file': 'E_close_next_season.json',
            'complete_pairs': e_close['events']['n'],
            'opportunities': e_close['events']['opportunities'],
            'complete_pairs_avg_pp': round(e_close['events']['avg_pp'], 4),
            'all_attempts_mtm_pp': round(e_close['events']['all_order_attempts_mtm']['avg_pp'], 4),
            'account_delta_main_pp': round(
                e_close['scenarios']['main']['rule']['return_pct']
                - e_close['scenarios']['main']['mean_random_return_pct'], 2
            ),
        },
        'm11b_coal_intraday_season': {
            'source_file': 'C_intraday_season.json',
            'complete_pairs': c_intra['events']['n'],
            'opportunities': c_intra['events']['opportunities'],
            'complete_pairs_avg_pp': round(c_intra['events']['avg_pp'], 4),
            'all_attempts_mtm_pp': round(c_intra['events']['all_order_attempts_mtm']['avg_pp'], 4),
        },
        'm11b_coal_close_next_season': {
            'source_file': 'C_close_next_season.json',
            'complete_pairs': c_close['events']['n'],
            'opportunities': c_close['events']['opportunities'],
            'complete_pairs_avg_pp': round(c_close['events']['avg_pp'], 4),
            'all_attempts_mtm_pp': round(c_close['events']['all_order_attempts_mtm']['avg_pp'], 4),
        },
        'm04': {'source_file': 'M04.json', 'n': m04['stats']['n'], 'avg_pp': round(m04['stats']['avg_pp'], 4), 'unknown': m04['unknown']},
        'm07a': {'source_file': 'M07a.json', 'opportunities': len(m07a['opportunities']), 'trades': m07a['base']['n'], 'all_attempts_mtm_pp': round(m07a['events']['all_order_attempts_mtm']['avg_pp'], 4)},
        'm07b': {'source_file': 'M07b.json', 'opportunities': len(m07b['opportunities']), 'trades': m07b['base']['n'], 'all_attempts_mtm_pp': round(m07b['events']['all_order_attempts_mtm']['avg_pp'], 4)},
    }


def _strip_recorded_base(recorded_path, recorded_base_rel, fallback_root=ROOT):
    """将历史 inputs.json 中的绝对路径稳定转为相对路径，便于跨目录复跑校验。"""
    p_str = Path(recorded_path).as_posix()
    base_norm = Path(recorded_base_rel).as_posix().strip('/')
    marker = f'/{base_norm}/'
    if marker in p_str:
        return p_str.split(marker, 1)[1]
    base_abs = (Path(fallback_root) / recorded_base_rel).resolve().as_posix().rstrip('/') + '/'
    if p_str.startswith(base_abs):
        return p_str[len(base_abs):]
    return None


def _verify_inputs_and_frozen(ba, man_a, std_dir, minute_dir, root_dir=ROOT):
    """实际读取并哈希校验本次传入的 std_dir/minute_dir 全部输入文件与冻结源码。"""
    std_path = Path(std_dir).resolve()
    min_path = Path(minute_dir).resolve()
    if not std_path.is_dir():
        raise BaselineIntegrityError(f'行情输入目录不存在: {std_path}')
    if not min_path.is_dir():
        raise BaselineIntegrityError(f'分钟输入目录不存在: {min_path}')

    inputs_json_path = ba / 'inputs.json'
    minute_json_path = ba / 'minute_inputs.json'
    if not inputs_json_path.exists() or not minute_json_path.exists():
        raise BaselineIntegrityError(f'基线批次缺少 inputs.json 或 minute_inputs.json: {ba}')

    run_args = man_a.get('run_args') or {}
    std_rel_rec = run_args.get('std_rel') or 'backtest/data_seasonal_activation/ds_20261128_v2/standardized'
    min_rel_rec = run_args.get('minute_rel') or 'backtest/data_seasonal_activation/s12_minutes_v1'

    raw_inputs = json.loads(inputs_json_path.read_bytes())
    raw_min = json.loads(minute_json_path.read_bytes())

    missing_files = []
    mismatched_files = []
    verified_unique = {}

    def _hash_cached(fp):
        key = fp.resolve().as_posix()
        if key not in verified_unique:
            verified_unique[key] = sha256_file(fp)
        return verified_unique[key]

    actual_inputs_rel = {}
    for k, expected_sha in sorted(raw_inputs.items()):
        rel_k = _strip_recorded_base(k, std_rel_rec, root_dir)
        if rel_k is None:
            raise BaselineIntegrityError(f'无法解析 inputs.json 相对路径: {k}')
        actual_p = std_path / rel_k
        if not actual_p.is_file():
            missing_files.append(f'std:{rel_k}')
            continue
        got_sha = _hash_cached(actual_p)
        actual_inputs_rel[rel_k] = got_sha
        if got_sha != expected_sha:
            mismatched_files.append({'file': f'std:{rel_k}', 'expected': expected_sha, 'actual': got_sha})

    actual_min_rel = {}
    for k, expected_sha in sorted(raw_min.items()):
        rel_from_min = _strip_recorded_base(k, min_rel_rec, root_dir)
        if rel_from_min is not None:
            rel_k = rel_from_min
            actual_p = min_path / rel_k
            tag = f'minute:{rel_k}'
        else:
            rel_from_std = _strip_recorded_base(k, std_rel_rec, root_dir)
            if rel_from_std is None:
                raise BaselineIntegrityError(f'无法解析 minute_inputs.json 相对路径: {k}')
            rel_k = rel_from_std
            actual_p = std_path / rel_k
            tag = f'std:{rel_k}'
        if not actual_p.is_file():
            missing_files.append(tag)
            continue
        got_sha = _hash_cached(actual_p)
        actual_min_rel[rel_k] = got_sha
        if got_sha != expected_sha:
            mismatched_files.append({'file': tag, 'expected': expected_sha, 'actual': got_sha})

    if missing_files or mismatched_files:
        raise BaselineIntegrityError(
            f'输入文件指纹校验失败: missing={len(missing_files)} mismatched={len(mismatched_files)} '
            f'sample_missing={missing_files[:5]} sample_mismatched={mismatched_files[:3]}'
        )

    actual_inputs_digest = sha256_obj(actual_inputs_rel)
    actual_minute_digest = sha256_obj(actual_min_rel)
    if actual_inputs_digest != man_a.get('inputs_digest'):
        raise BaselineIntegrityError(
            f'行情输入摘要不一致: expected={man_a.get("inputs_digest")} actual={actual_inputs_digest}'
        )
    if actual_minute_digest != man_a.get('minute_inputs_digest'):
        raise BaselineIntegrityError(
            f'分钟输入摘要不一致: expected={man_a.get("minute_inputs_digest")} actual={actual_minute_digest}'
        )

    # 实际校验冻结源码哈希，禁止仅记录不比对
    expected_frozen = man_a.get('frozen_sha256') or {}
    if not expected_frozen:
        raise BaselineIntegrityError('基线 manifest 缺少 frozen_sha256 预期哈希')
    current_frozen = {}
    frozen_diffs = {}
    for rel, exp_sha in sorted(expected_frozen.items()):
        fp = Path(root_dir) / rel
        if not fp.is_file():
            frozen_diffs[rel] = {'expected': exp_sha, 'actual': None}
            continue
        got_sha = sha256_file(fp)
        current_frozen[rel] = got_sha
        if got_sha != exp_sha:
            frozen_diffs[rel] = {'expected': exp_sha, 'actual': got_sha}
    if frozen_diffs:
        raise BaselineIntegrityError(f'冻结源码哈希与基线预期不一致: {frozen_diffs}')

    return {
        'actual_inputs_digest': actual_inputs_digest,
        'actual_minute_inputs_digest': actual_minute_digest,
        'inputs_count_verified': len(actual_inputs_rel),
        'minute_inputs_count_verified': len(actual_min_rel),
        'unique_input_files_verified': len(verified_unique),
        'inputs_match': True,
        'frozen_scripts_verified': len(current_frozen),
        'frozen_scripts_match': True,
        'frozen_scripts_sha256': current_frozen,
    }


def build_baseline_receipt(
    batch_id,
    protocol_hash,
    std_dir,
    minute_dir,
    phase2_batch_a=DEFAULT_PHASE2_BATCH_A,
    phase2_batch_b=DEFAULT_PHASE2_BATCH_B,
    verifier_path=VERIFIER_PHASE2,
    generated_at=None,
    root_dir=ROOT,
):
    """核验历史 phase2_followup_11/12 30 份核心产物、本次实际输入文件与冻结源码并生成补充基线回执。"""
    ba = Path(phase2_batch_a).resolve()
    bb = Path(phase2_batch_b).resolve() if phase2_batch_b else None

    rep_a = verify_batch(ba, verifier_path=verifier_path)
    if not rep_a.get('artifacts_match'):
        raise BaselineIntegrityError(f"基线批次 {ba.name} 核验失败: {rep_a.get('error_type')} {rep_a}")
    if not rep_a.get('code_match'):
        raise BaselineIntegrityError(f"基线批次 {ba.name} 运行源码与当前 phase2 不一致: {rep_a.get('code_diffs')}")

    man_a_path = ba / 'manifest.json'
    man_a = json.loads(man_a_path.read_bytes())

    # 实际校验本次传入目录的全部输入文件指纹与冻结源码哈希
    input_check = _verify_inputs_and_frozen(ba, man_a, std_dir, minute_dir, root_dir=root_dir)

    cross_batch = None
    if bb is not None:
        rep_b = verify_batch(bb, verifier_path=verifier_path)
        if not rep_b.get('artifacts_match'):
            raise BaselineIntegrityError(f"对照批次 {bb.name} 核验失败: {rep_b.get('error_type')} {rep_b}")
        man_b = json.loads((bb / 'manifest.json').read_bytes())
        diffs = {
            k: {'a': man_a['artifacts_sha256'].get(k), 'b': man_b['artifacts_sha256'].get(k)}
            for k in sorted(set(man_a['artifacts_sha256']) | set(man_b['artifacts_sha256']))
            if man_a['artifacts_sha256'].get(k) != man_b['artifacts_sha256'].get(k)
        }
        if diffs:
            raise BaselineIntegrityError(f"双跑批次 {ba.name} 与 {bb.name} 存在产物差异: {diffs}")
        cross_batch = {
            'batch_a': ba.name,
            'batch_b': bb.name,
            'manifest_a_sha256': sha256_file(man_a_path),
            'manifest_b_sha256': sha256_file(bb / 'manifest.json'),
            'core_artifacts_matched': len(man_a['artifacts_sha256']),
            'byte_identical': True,
        }

    dirty_raw = _git_output(['status', '--short']) or ''
    dirty_files = [line for line in dirty_raw.splitlines() if line.strip()]
    reconciled = _reconcile_phase2_numbers(ba)
    source_hashes = {
        'phase2_manifest_a_sha256': sha256_file(man_a_path),
        'phase2_inputs_digest': input_check['actual_inputs_digest'],
        'phase2_minute_inputs_digest': input_check['actual_minute_inputs_digest'],
        'verifier_phase2_current_sha256': sha256_file(verifier_path) if Path(verifier_path).exists() else None,
        'phase2_code_sha256': collect_code_hashes(),
        'frozen_scripts_sha256': input_check['frozen_scripts_sha256'],
        'research_reset_code_sha256': collect_reset_code_hashes(),
    }
    payload = {
        'git_head': _git_output(['rev-parse', 'HEAD']),
        'dirty_files': dirty_files,
        'python': platform.python_version(),
        'platform': platform.platform(),
        'windows_tested': platform.system().lower().startswith('win'),
        'untested_platforms': ['Windows'] if not platform.system().lower().startswith('win') else [],
        'input_dirs': {
            'std_rel': rel_posix(std_dir, ROOT),
            'minute_rel': rel_posix(minute_dir, ROOT),
        },
        'live_input_and_frozen_verification': {
            'inputs_count_verified': input_check['inputs_count_verified'],
            'minute_inputs_count_verified': input_check['minute_inputs_count_verified'],
            'unique_input_files_verified': input_check['unique_input_files_verified'],
            'inputs_match': input_check['inputs_match'],
            'frozen_scripts_verified': input_check['frozen_scripts_verified'],
            'frozen_scripts_match': input_check['frozen_scripts_match'],
        },
        'historical_batch_verification': {
            'primary_batch': ba.name,
            'artifacts_match': rep_a['artifacts_match'],
            'artifacts_checked': rep_a['artifacts_checked'],
            'phase2_run_code_match': rep_a['code_match'],
            'verifier_version_diff_only': (not rep_a['verifier_match']) and rep_a['artifacts_match'] and rep_a['code_match'],
            'verifier_recorded_sha256': rep_a['verifier_recorded_sha256'],
            'verifier_current_sha256': rep_a['verifier_current_sha256'],
            'verifier_diff_note': 'scripts/verify_yeren_phase2.py 仅事后补正了红股回归测试路径，未改动 phase2 研究源码或历史产物',
            'cross_batch_reproducibility': cross_batch,
        },
        'reused_verification_evidence': {
            'phase2_unit_tests': '19/19 PASS (scripts/verify_yeren_phase2.py)',
            'disk_prefix_cuts': ['2023-06-30', '2025-08-29'],
            'intraday_prefix_cuts': '20/20 PASS (phase2_followup_11/intraday_prefix.json)',
            'daily_high_perturbation_725d': '0/725 flips on M01_B 09:35 observability',
        },
        'reconciled_baseline_numbers': reconciled,
    }
    return make_envelope(SCHEMA_VERSION, batch_id, protocol_hash, source_hashes, payload, generated_at=generated_at)


def build_question_registry(batch_id, protocol_hash, baseline_receipt, generated_at=None):
    """生成 Q1–Q5 问题登记、14 分支基线台账、问题分类、已阅历史区间与原文逐条件映射。"""
    source_mapping = [
        {
            'mode': 'M01_A',
            'source_ref': '原稿 #41（龙头先封、中军响应）',
            'operational_def': 'PIT 发电池当日出现最早封板后，候选中军在后续 15 分钟内（最多 3 根 5m bar）出现响应则下一 bar 开盘买',
            'point_in_time_info': '申万发电运营 PIT 成分 + 4–8 月 5m OHLCV + 日涨跌停与交易状态',
            'proxy_substitution': '用单行业 PIT 电力替代全市场竞争题材；用 5m 结束时间戳代理实时封板与响应顺序',
            'missing_conditions': ['全市场 PIT 题材竞争与主线确认', '集合竞价强度', '逐笔/1m 封板与响应先后顺序', '第 3 日切龙头规则', '窗外 5m 数据'],
            'exit_basis': '工程设定（T+1 开盘弱走 / 盘中回撤止损 / 5 日持有）',
            'allowed_conclusions': '仅限发电 4–8 月 5m 降级代理的工程可观测性与事件诊断；不可外推为完整原文方法有效或无效',
        },
        {
            'mode': 'M01_B',
            'source_ref': '原稿 #41 + 用户单人盲标确认（#2/#8/#9 首根 09:35 快封直上）',
            'operational_def': 'PIT 发电池首根 09:35 5m bar 即出现封板，09:40 bar 开盘（09:35 时刻）尝试买入核心标的',
            'point_in_time_info': '09:35 首根 5m bar + 当日涨跌停与交易状态 + PIT 电力核心排序',
            'proxy_substitution': '5m 首根封板无法区分盘口排队与同 bar 内先后；单行业电力代理全市场主线',
            'missing_conditions': ['全市场题材竞争', '集合竞价与盘口封单量', '窗外 5m 数据'],
            'exit_basis': '同 M01_A 工程设定',
            'allowed_conclusions': '可检验 09:35 独立可观察分母、提示频率与延迟；当前代理账户落后随机，不支持继续同数据调参',
        },
        {
            'mode': 'M01_AB',
            'source_ref': 'M01_A 与 M01_B 共享单仓合并支',
            'operational_def': '同日若 M01_A 或 M01_B 触发买入信号则按事件槽位进入同一 10 万元单仓账户',
            'point_in_time_info': '同 M01_A / M01_B',
            'proxy_substitution': '研究组合口径，非原文单条规则',
            'missing_conditions': ['同 M01_A / M01_B'],
            'exit_basis': '同 M01_A 工程设定',
            'allowed_conclusions': '仅作合并代理对照；P1/P2 需拆开 A 与 B 独立解释',
        },
        {
            'mode': 'M04',
            'source_ref': '原稿 #23（板块成交连续 3 日居前确认主线）',
            'operational_def': '申万一级行业连续 3 日成交额前 5 且收涨、大盘放量时取首名行业，T+1 开盘至 T+5 收盘',
            'point_in_time_info': '申万一级日线 + 000985 宽基日线',
            'proxy_substitution': '用申万一级行业指数代理题材板块；仅实现五步主线中的成交居前一步',
            'missing_conditions': ['全市场 PIT 题材指数', '盘中领涨结构与退潮判定', '个股可成交执行层'],
            'exit_basis': '固定 5 日指数观察窗',
            'allowed_conclusions': '仅作行业主线观察信号，不可冒称个股可成交账户收益',
        },
        {
            'mode': 'M07a',
            'source_ref': '原稿 #16/#39（放量断板尾盘反包经典分支）',
            'operational_def': '前日涨停、当日 14:50 未涨停且累计成交额 >= 1.1x 前日、偏离 <=2% 时 14:55 开盘买',
            'point_in_time_info': '4–8 月 PIT 电力 5m + 日线涨跌停',
            'proxy_substitution': '缺“有辨识度核心”身份筛选与竞价确认，用全电力池数值条件代理',
            'missing_conditions': ['核心辨识度人工/题材定义', '真实尾盘委托排队与滑点', '窗外 5m'],
            'exit_basis': '次日跳空止损 / +5% 止盈 / 次日收盘',
            'allowed_conclusions': '当前降级代理显著落后随机，停止原样阈值寻优',
        },
        {
            'mode': 'M07b',
            'source_ref': '原稿 #39 进化深水分支',
            'operational_def': '前日放量断板，次日 5m 收盘首次跌至前收 -5% 以下时下一 bar 买入',
            'point_in_time_info': '4–8 月 PIT 电力 5m + 日线涨跌停',
            'proxy_substitution': '独立数值代理，缺核心身份及经典/进化分支前置关系校验',
            'missing_conditions': ['核心辨识度定义', '窗外 5m', '逐笔成交队列'],
            'exit_basis': '次日收盘退出',
            'allowed_conclusions': '当前降级代理显著落后随机，停止原样阈值寻优',
        },
        {
            'mode': 'M11b',
            'source_ref': '原稿 #25/#26/#53（波段低位放量 + 5% 硬止损）',
            'operational_def': '过去 120 根可比日线位置 <=45%、成交额 >= 20 日均额 2.5 倍、收阳非一字，次日开盘买，5% 止损（盘中预挂/收盘次开双版本并行）',
            'point_in_time_info': 'PIT 电力(E)/煤炭(C) 全年日线、复权因子、涨跌停、停牌、股本与公司行动',
            'proxy_substitution': '120 日 45%、2.5 倍量额、20 日工程退出均为研究数值定义；仅覆盖电力/煤炭池而非全市场',
            'missing_conditions': ['周/月线结构辅助', '盘中触价与跌停开板逐笔顺序', '全市场低位波段分母'],
            'exit_basis': '5% 止损双版本并行 + 20 日工程退出（P3 新增 5 日主诊断期限仅作独立诊断，不替换旧协议）',
            'allowed_conclusions': '当前电力季节完整配对仅 82/466 且去 Top1/Top3 转负，P1 需先解释缺失与选择偏差后再进 P3',
        },
    ]

    branches_14 = [
        'E_intraday_annual', 'E_intraday_season', 'E_close_next_annual', 'E_close_next_season',
        'C_intraday_annual', 'C_intraday_season', 'C_close_next_annual', 'C_close_next_season',
        'M04', 'M01_A', 'M01_B', 'M01_AB', 'M07a', 'M07b',
    ]

    payload = {
        'frozen_research_choices': {
            'm11b_stop_modes': ['intraday', 'close_next'],
            'm11b_dual_stop_parallel': True,
            'positioning': '诊断与识别问题重整，保留旧代码与历史裁定（0/14 历史初筛、R6 未启动）',
            'fixed_horizon_primary_td': 5,
            'fixed_horizon_secondary_td': [1, 3, 10],
            'fixed_horizon_note': '待冻结研究建议（用户已确认），仅用于独立诊断，不替代旧协议也不称作者原文规则',
            'e2_control_ratio': 5,
            'e2_control_note': '每个提示最多 5 个合格对照，P1 可行性检查后于 P3 冻结实施',
            'r6_gate_unchanged': True,
        },
        'problem_taxonomy_enum': list(PROBLEM_TYPES),
        'classified_issues': [
            {
                'id': 'ISSUE_01_M01_B_DENOM_LEAK',
                'category': 'ESTIMAND_CHANGE',
                'summary': 'phase2 中 M01_B 可观察判定在 BUY_SIGNAL 日跳过全池缺 bar 检查，导致 150/725 已知日全部为 BUY 日、13/13 命中成为条件筛选结果；P1 改为独立分母属新研究版本。',
            },
            {
                'id': 'ISSUE_02_M01_A_DATA_GAP',
                'category': 'DATA_LIMITATION',
                'summary': 'M01_A 严格可观察日 0/725、波段 0/25，源于每日均有非停牌成分缺完整 48 根 5m 线或缺涨跌停价，属数据能力限制而非结算 bug。',
            },
            {
                'id': 'ISSUE_03_M11B_COMPLETE_PAIRS_FILTER',
                'category': 'ESTIMAND_CHANGE',
                'summary': '电力季节盘中 82/466 完整配对要求规则与全部 100 次随机抽样同时结清，缺限价与未结清红股导致 384/466 被排除；需分离覆盖状态与选股增量。',
            },
            {
                'id': 'ISSUE_04_PROXY_NEGATIVE_RESULTS',
                'category': 'NEGATIVE_RESULT',
                'summary': 'M01_B、M07a、M07b 代理账户及煤炭季节账户落后随机，电力季节去 Top1/Top3 转负；作为反证资产永久保留，不再同数据调参。',
            },
            {
                'id': 'ISSUE_05_P2_BONUS_TEST_PATH',
                'category': 'IMPLEMENTATION_DEFECT',
                'summary': 'scripts/verify_yeren_phase2.py 原红股回归用例因卖价低于跌停价误入 EXIT_QUEUE，已于本轮补正并 19/19 通过。',
            },
        ],
        'viewed_historical_periods': {
            'development_viewed': '2020-01-01 .. 2023-12-31',
            'historical_recheck_viewed': '2024-01-01 .. 2025-12-31',
            'partial_year_viewed': '2026-01-01 .. 2026-11-26',
            'policy': '上述全部区间均已被反复查看与分析，只能称历史分段或开发诊断，不得重新命名为独立样本外（OOS）。',
        },
        'questions': [
            {'id': 'Q1', 'question': '既定季节是否具有增量', 'unit': '行业×年份×窗口', 'phase': 'P3'},
            {'id': 'Q2', 'question': '当时能否识别和及时行动', 'unit': '候选×决策时刻、波段事件', 'phase': 'P1–P2'},
            {'id': 'Q3', 'question': '规则选股是否优于同机会选股', 'unit': '同日期同状态下的选股机会', 'phase': 'P3'},
            {'id': 'Q4', 'question': '提示时点是否优于普通合格时点', 'unit': '固定行业篮子×决策时刻', 'phase': 'P2–P3'},
            {'id': 'Q5', 'question': '这些信息能否在账户兑现', 'unit': '完整单账户时间路径', 'phase': 'P3'},
        ],
        'baseline_14_branches': branches_14,
        'baseline_verdict_retained': {
            'historical_pass_count': baseline_receipt['reconciled_baseline_numbers']['historical_pass_count'],
            'total_branches': baseline_receipt['reconciled_baseline_numbers']['family_total_branches'],
            'r6_started': False,
        },
        'source_mapping': source_mapping,
    }
    semantic_receipt = {k: v for k, v in baseline_receipt.items() if k not in ('generated_at', 'batch_id')}
    return make_envelope(
        SCHEMA_VERSION,
        batch_id,
        protocol_hash,
        {'baseline_receipt_semantic_sha256': sha256_obj(semantic_receipt)},
        payload,
        generated_at=generated_at,
    )
