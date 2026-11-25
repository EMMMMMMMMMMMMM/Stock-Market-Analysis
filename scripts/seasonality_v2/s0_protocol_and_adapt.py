"""S0 协议冻结、数据适配与时间线可用性修复模块。

职责：
1. 核验冻结交付包与本机只读申万 31 行业缓存的完整性与哈希指纹；
2. 将交付包 CSV 适配为两段式紧凑 JSON（meta + fields + rows），不修改原件；
3. 按盘前证据规则修复 71 节点时间线可用时间（另存，不改原件）；
4. 输出冻结的 protocol.json、data_audit.json、sample_manifest.json。
"""

import bisect
import csv
import hashlib
import json
from pathlib import Path

from verify_seasonality_delivery import DEFAULT_DEST, ROOT, verify

# 本机只读申万 31 一级行业缓存目录（严禁写入）
LOCAL_SW31_DIR = ROOT / 'backtest/output_rotation_research/run_20261119_v8/prices/sectors'

# 申万 2021 一级行业代码名称映射（与本机缓存一致）
SW31_NAMES = {
    'SW801010': '农林牧渔', 'SW801030': '基础化工', 'SW801040': '钢铁', 'SW801050': '有色金属',
    'SW801080': '电子', 'SW801110': '家用电器', 'SW801120': '食品饮料', 'SW801130': '纺织服饰',
    'SW801140': '轻工制造', 'SW801150': '医药生物', 'SW801160': '公用事业', 'SW801170': '交通运输',
    'SW801180': '房地产', 'SW801200': '商贸零售', 'SW801210': '社会服务', 'SW801230': '综合',
    'SW801710': '建筑材料', 'SW801720': '建筑装饰', 'SW801730': '电力设备', 'SW801740': '国防军工',
    'SW801750': '计算机', 'SW801760': '传媒', 'SW801770': '通信', 'SW801780': '银行',
    'SW801790': '非银金融', 'SW801880': '汽车', 'SW801890': '机械设备', 'SW801950': '煤炭',
    'SW801960': '石油石化', 'SW801970': '环保', 'SW801980': '美容护理',
}


def sha256_file(path: Path) -> str:
    """计算文件 SHA256 哈希。"""
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def sha256_bytes(data: bytes) -> str:
    """计算字节串 SHA256 哈希。"""
    return hashlib.sha256(data).hexdigest()


def write_json(path: Path, payload) -> str:
    """以确定性 UTF-8 JSON 格式落盘并返回 SHA256。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = (json.dumps(payload, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
    path.write_bytes(raw)
    return sha256_bytes(raw)


def read_csv_by_prefix(folder: Path, prefix: str) -> tuple[Path, list[dict]]:
    """按精确文件名或唯一前缀读取交付包 CSV 文件。"""
    if prefix.endswith('.csv'):
        target = folder / prefix
        if not target.exists():
            raise ValueError(f'CSV 表不存在: {prefix}')
        with target.open(encoding='utf-8-sig', newline='') as stream:
            return target, list(csv.DictReader(stream))
    paths = sorted(folder.glob(prefix + '*.csv'))
    if len(paths) != 1:
        raise ValueError(f'CSV 表不存在或前缀不唯一: {prefix} ({len(paths)})')
    with paths[0].open(encoding='utf-8-sig', newline='') as stream:
        return paths[0], list(csv.DictReader(stream))


def resolve_usable_trade_date(pub_date: str, pub_time, precision: str, calendar: list[str]) -> dict:
    """根据首次可核实公开时间与盘前证据，确定最早可用于开盘交易决策的交易日。

    规则（S0 冻结）：
    - 精度为“仅日期”或时刻为空：无盘前证据，一律顺延至 pub_date 之后的下一个实际交易日开盘；
    - 有精确时刻 HH:MM 且 pub_date 为交易日且时刻 < 09:25：当日开盘可用；
    - 有精确时刻 HH:MM 但时刻 >= 09:25，或 pub_date 非交易日：顺延至下一个实际交易日开盘。
    """
    if not pub_date or len(pub_date) != 10:
        return {
            'earliest_usable_trade_date': None,
            'usable_session': 'UNKNOWN_DATE',
            'rule_applied': 'INVALID_OR_MISSING_PUB_DATE',
        }
    idx = bisect.bisect_left(calendar, pub_date)
    is_trading_day = idx < len(calendar) and calendar[idx] == pub_date
    next_idx = idx + 1 if is_trading_day else idx
    next_trade_day = calendar[next_idx] if next_idx < len(calendar) else None

    time_str = (pub_time or '').strip() if isinstance(pub_time, str) else ''
    has_minute_time = bool(time_str) and ':' in time_str and precision != '仅日期'

    if not has_minute_time:
        return {
            'earliest_usable_trade_date': next_trade_day,
            'usable_session': 'NEXT_TRADING_DAY_OPEN' if next_trade_day else 'AFTER_CALENDAR_END',
            'rule_applied': 'DATE_ONLY_NO_PREMARKET_PROOF_SHIFT_NEXT_OPEN',
        }

    # 解析 HH:MM
    parts = time_str.split(':')
    hh, mm = int(parts[0]), int(parts[1])
    if is_trading_day and (hh < 9 or (hh == 9 and mm < 25)):
        return {
            'earliest_usable_trade_date': pub_date,
            'usable_session': 'SAME_DAY_OPEN',
            'rule_applied': 'VERIFIED_PREMARKET_BEFORE_0925',
        }
    return {
        'earliest_usable_trade_date': next_trade_day,
        'usable_session': 'NEXT_TRADING_DAY_OPEN' if next_trade_day else 'AFTER_CALENDAR_END',
        'rule_applied': 'INTRADAY_OR_AFTERHOURS_OR_NONTRADING_SHIFT_NEXT_OPEN',
    }


def fix_timeline_availability(timeline_path: Path, calendar: list[str]) -> dict:
    """读取 15_时间线修订_v2.json（只读），输出严格修复后的信息可用时间副本与变更日志。"""
    raw_obj = json.loads(timeline_path.read_text(encoding='utf-8'))
    nodes = raw_obj.get('nodes', [])
    fixed_nodes = []
    revisions = []

    for node in nodes:
        pub = node.get('首次可核实公开时间') or {}
        pub_date = pub.get('日期')
        pub_time = pub.get('时刻')
        precision = pub.get('精度') or '仅日期'
        orig_avail = node.get('最早可用于交易决策的日期与时点') or node.get('最早可用交易日') or None
        resolved = resolve_usable_trade_date(pub_date, pub_time, precision, calendar)
        new_date = resolved['earliest_usable_trade_date']

        # 检查是否存在原标当天可用但无盘前证据的情况
        changed = False
        reason = None
        if orig_avail and new_date and orig_avail != new_date:
            changed = True
            reason = f'原标 {orig_avail}（精度={precision}, 时刻={pub_time}），无盘前证据修正为 {new_date}'
        elif not orig_avail and new_date:
            changed = True
            reason = f'补全缺失的最早可用交易日为 {new_date}（规则={resolved["rule_applied"]}）'

        updated = dict(node)
        updated['s0_availability_fix'] = {
            'original_field_value': orig_avail,
            'pub_date': pub_date,
            'pub_time': pub_time,
            'precision': precision,
            'earliest_usable_trade_date': new_date,
            'usable_session': resolved['usable_session'],
            'rule_applied': resolved['rule_applied'],
            'changed_from_original': changed,
        }
        fixed_nodes.append(updated)
        if changed:
            revisions.append({
                'node_id': node.get('编号'),
                'event_name': node.get('事件名称'),
                'pub_date': pub_date,
                'pub_time': pub_time,
                'precision': precision,
                'original_available': orig_avail,
                'fixed_available_trade_date': new_date,
                'usable_session': resolved['usable_session'],
                'reason': reason,
            })

    same_day_fixed = [r for r in revisions if r['original_available'] == r['pub_date']]
    return {
        'meta': {
            'source_file': str(timeline_path.name),
            'source_sha256': sha256_file(timeline_path),
            'rule': '无明确盘前(<09:25)时刻证据的仅日期节点，一律修正为下一实际交易日开盘；不修改原文件。',
            'total_nodes': len(fixed_nodes),
            'total_revisions': len(revisions),
            'same_day_date_only_corrected_count': len(same_day_fixed),
            'same_day_corrected_node_ids': [r['node_id'] for r in same_day_fixed],
        },
        'revisions': revisions,
        'nodes': fixed_nodes,
    }


def adapt_csv_to_compact_json(csv_path: Path, fields: list[str], meta: dict, transform=None) -> dict:
    """将 CSV 转换为两段式紧凑 JSON（meta + fields + rows）。"""
    rows = []
    with csv_path.open(encoding='utf-8-sig', newline='') as stream:
        for row in csv.DictReader(stream):
            if transform:
                rows.append(transform(row))
            else:
                rows.append([row.get(f, '') for f in fields])
    return {
        'meta': {
            **meta,
            'source_file': csv_path.name,
            'source_sha256': sha256_file(csv_path),
            'row_count': len(rows),
        },
        'fields': fields,
        'rows': rows,
    }


def build_frozen_protocol(delivery_fingerprint: str, sw31_hashes: dict) -> dict:
    """生成 S0 冻结协议 protocol.json。"""
    return {
        'protocol_version': 'seasonality_v2_s0_frozen_20261124',
        'isAdoptedInProduction': False,
        'liveTradingAuthorized': False,
        'research_scope': {
            'target': 'A股个股季节/节假日观察窗 + 事前可知走势条件 + 5/10/15交易日执行验证',
            'primary_history_window': {'start': '2010-01-01', 'end': '2025-12-31', 'years': 16},
            'diagnostic_window_not_oos': {'start': '2026-01-01', 'end': '2026-11-24', 'role': 'DIAGNOSTIC_ONLY_ALREADY_SEEN'},
            'case_stocks_diagnostic_only': ['600744', '601086'],
            'sample_universe_limitation': '当前个股池为交付包 22 只固定代表股（非全市场 PIT 历史成分），结论不得外推为全市场个股已验证。',
            'classification_isolation': '申万31一级行业（本机只读缓存）、中证800十大行业（交付包）、同花顺5主题指数（交付包）严格分表独立统计，严禁跨分类拼接。',
        },
        'horizons': {
            'primary_horizon_trading_days': 10,
            'sensitivity_horizons_trading_days': [5, 15],
            'counting_rule': '信号日t收盘冻结决策，t+1实际交易日原始开盘买入（计第1日），第H个实际交易日原始收盘卖出；严格按市场实际交易日历推进，缺bar不得跳过压缩持有期。',
        },
        'seasonal_hypotheses_frozen': {
            'power_summer': {
                'label': '电力夏季窗口（5-7月）',
                'months': [5, 6, 7],
                'industry_prefixes': ['电力-'],
                'anchor_rule': 'G10固定锚点为5/6/7月各自首个实际交易日（信号日为其前一日收盘）',
            },
            'coal_heating': {
                'label': '煤炭与上游能源秋冬窗口（8-11月）',
                'months': [8, 9, 10, 11],
                'industry_prefixes': ['煤炭', '天然气'],
                'anchor_rule': 'G10固定锚点为8/9/10/11月各自首个实际交易日（信号日为其前一日收盘）',
            },
            'retail_holiday': {
                'label': '商贸零售与出行节前窗口（春节/五一/国庆前20交易日）',
                'holidays': ['春节', '五一', '国庆'],
                'pre_holiday_trading_days': 20,
                'industry_prefixes': ['商贸零售', '旅游', '酒店'],
                'anchor_rule': 'G10固定锚点为各节日节前第20个交易日与第10个交易日（分别评估，跨节持有单列）',
            },
        },
        'trend_templates_frozen': {
            'max_templates': 2,
            'price_basis_for_signals': '后复权日线（仅使用 <= 信号日t 的前缀数据，严格防未来函数）',
            'warmup_bars': 20,
            'templates': [
                {
                    'id': 'T1_RECLAIM_MA5',
                    'name': '止跌后重新站上5日均线',
                    'formula': 'past_5d_below_ma5 AND close[t] > ma5[t] AND close[t] > close[t-1] AND ret_10d[t] <= 15%',
                    'cancel_condition': '若10日累计涨幅 > 15% 或收盘低于20日均线超10%，当日取消触发',
                },
                {
                    'id': 'T2_PULLBACK_SHRINK_STABILIZE',
                    'name': '趋势内缩量回踩企稳',
                    'formula': 'ma5[t] > ma20[t] AND close[t] > ma20[t] AND (low[t-1] <= ma5[t-1]*1.01 OR close[t-1] < close[t-2]) AND vol[t] < ma5_vol[t] AND close[t] >= open[t] AND close[t] > close[t-1] AND ret_10d[t] <= 15%',
                    'cancel_condition': '若跌破20日均线或放量下跌或10日涨幅 > 15%，当日取消触发',
                },
            ],
        },
        'execution_and_costs_frozen': {
            'initial_capital_cny': 300000.0,
            'per_trade_notional_cny': 30000.0,
            'lot_size_shares': 100,
            'match_price_basis': '原始挂牌价（05_个股日线_原始.csv）',
            'corporate_actions_accounting': '独立按除权除息日入账现金分红与送转股，绝不用后复权价代替现金账',
            'commission_rate_each_side': 0.00025,
            'min_commission_cny': 5.0,
            'transfer_fee_rate_each_side': 0.00001,
            'stamp_duty_sell_only': {'before_2023_08_28': 0.001, 'from_2023_08_28': 0.0005},
            'base_slippage_bps_each_side': 10.0,
            'stress_slippage_bps_grid': [0.0, 10.0, 20.0, 30.0],
            'inherit_old_day3_loss_stop': False,
            'trading_restrictions': {
                'missing_bar_entry': 'REJECT_MISSING_BAR_ENTRY（不直接断言停牌，标明原因未知）',
                'limit_up_open_entry': 'REJECT_LIMIT_UP_OPEN（主板10%近似涨停开盘拒单）',
                'missing_bar_or_limit_down_exit': 'DELAYED_EXIT 至首个可成交非跌停日收盘；样本末仍未卖出保留 OPEN_MTM_AT_END',
                'st_history_limitation': '交付包全部22股历史ST状态均为未知，执行结果仅作受限模拟净收益，不得宣称已通过完整实盘成交限制验收',
            },
        },
        'trial_registry': {
            'directions': 3,
            'trend_templates': 2,
            'horizons': 3,
            'total_preregistered_combinations': 18,
            'note': '全部18组结果均完整落盘，禁止只报最优组合；多假设检验须结合年度留一、个股留一与成本压力联合裁定。',
        },
        'inputs': {
            'delivery_input_fingerprint': delivery_fingerprint,
            'local_sw31_dir': str(LOCAL_SW31_DIR.relative_to(ROOT)),
            'local_sw31_count': len(sw31_hashes),
            'local_sw31_fingerprint': sha256_bytes(json.dumps(sw31_hashes, sort_keys=True).encode('utf-8')),
        },
    }


def run_s0(input_root: Path, output_dir: Path, sw31_dir: Path = LOCAL_SW31_DIR) -> dict:
    """执行 S0 数据核验、独立 JSON 适配、时间线修复与协议冻结。"""
    verification = verify(input_root)
    folder = input_root / 'full'

    # 1. 核验本机申万 31 行业缓存（只读）
    sw31_files = sorted(sw31_dir.glob('SW*.json'))
    if len(sw31_files) != 31:
        raise ValueError(f'本机申万 31 行业缓存数量异常: {len(sw31_files)}')
    sw31_hashes = {}
    sw31_coverage = []
    for f in sw31_files:
        rows = json.loads(f.read_text(encoding='utf-8'))
        sw31_hashes[f.name] = sha256_file(f)
        first_d = rows[0]['bargaindate'] if rows else None
        last_d = rows[-1]['bargaindate'] if rows else None
        years_2010_2025 = sorted({r['bargaindate'][:4] for r in rows if '2010-01-01' <= r['bargaindate'] <= '2025-12-31'})
        sw31_coverage.append({
            'code': f.stem,
            'name': SW31_NAMES.get(f.stem, f.stem),
            'rows': len(rows),
            'first_date': first_d,
            'last_date': last_d,
            'history_years_2010_2025': len(years_2010_2025),
            'insufficient_history_lt10y': len(years_2010_2025) < 10,
        })

    # 2. 读取核心交付表并适配为独立紧凑 JSON
    cal_path, cal_rows = read_csv_by_prefix(folder, '01_')
    calendar = [r['trade_date'] for r in cal_rows]
    if calendar != sorted(set(calendar)):
        raise ValueError('交付包交易日历存在重复或乱序')

    adapted_dir = output_dir / 'adapted'
    adapted_hashes = {}

    cal_json = adapt_csv_to_compact_json(cal_path, ['trade_date'], {'dataset': 'trading_calendar_2010_2026'})
    adapted_hashes['adapted/calendar.json'] = write_json(adapted_dir / 'calendar.json', cal_json)

    def _opt_float(v):
        return float(v) if v not in ('', None) else None

    bench_path, _ = read_csv_by_prefix(folder, '02_')
    bench_json = adapt_csv_to_compact_json(
        bench_path, ['date', 'code', 'open', 'high', 'low', 'close'],
        {'dataset': 'benchmarks_000300_000985'},
        lambda r: [r['date'], r['code'], _opt_float(r['open']), _opt_float(r['high']), _opt_float(r['low']), _opt_float(r['close'])],
    )
    adapted_hashes['adapted/benchmarks.json'] = write_json(adapted_dir / 'benchmarks.json', bench_json)

    ca_path, ca_rows = read_csv_by_prefix(folder, '08_公司行动.csv')
    ca_json = adapt_csv_to_compact_json(
        ca_path, ['code', 'ex_date', 'cash_per_10', 'bonus_per_10', 'split_per_10', 'action_type'],
        {'dataset': 'corporate_actions'},
        lambda r: [
            r['code'], r['ex_date'],
            float(r['cash_per_10']) if r['cash_per_10'] else 0.0,
            float(r['bonus_per_10']) if r['bonus_per_10'] else 0.0,
            float(r['split_per_10']) if r['split_per_10'] else 0.0,
            r['action_type'],
        ],
    )
    adapted_hashes['adapted/corporate_actions.json'] = write_json(adapted_dir / 'corporate_actions.json', ca_json)

    hol_path, _ = read_csv_by_prefix(folder, '11_节假日窗口')
    hol_json = adapt_csv_to_compact_json(
        hol_path, ['window_id', 'holiday', 'year', 'last_trading_day', 'reopen_day', 'T_minus_10', 'T_minus_5', 'T_plus_5', 'T_plus_10', 'calendar_status'],
        {'dataset': 'holiday_windows_2012_2026'},
    )
    adapted_hashes['adapted/holiday_windows.json'] = write_json(adapted_dir / 'holiday_windows.json', hol_json)

    # 3. 样本与交易约束清单
    meta_path, meta_rows = read_csv_by_prefix(folder, '09_交易约束')
    miss_path, miss_rows = read_csv_by_prefix(folder, '09_停牌与缺失日')
    sample_manifest = {
        'meta': {
            'source_file': meta_path.name,
            'source_sha256': sha256_file(meta_path),
            'stock_count': len(meta_rows),
            'missing_bar_records_total': len(miss_rows),
            'st_known_count': sum(1 for r in meta_rows if r.get('st_status') not in ('', '未知', None)),
            'st_unknown_count': sum(1 for r in meta_rows if r.get('st_status') in ('', '未知', None)),
            'warning': '全部22股历史ST状态均为未知；缺失bar不直接断言停牌，按未知缺口处理。',
        },
        'stocks': [
            {
                'code': r['code'],
                'name': r['name'],
                'research_industry': r['research_industry'],
                'sample_role': r['sample_role'],
                'listing_date_first_bar': r['listing_date_first_bar'],
                'last_date': r['last_date'],
                'rows_2010plus': int(r['rows_2010plus']),
                'expected_trading_days_2010plus': int(r['expected_trading_days_2010plus']),
                'missing_days_2010plus': int(r['missing_days_2010plus']),
                'board': r['board'],
                'limit_rule': r['limit_rule'],
                'st_status': r['st_status'],
            }
            for r in sorted(meta_rows, key=lambda x: x['code'])
        ],
    }

    # 4. 修复 71 节点时间线可用性（另存，不改原件）
    timeline_fixed = fix_timeline_availability(folder / '15_时间线修订_v2.json', calendar)

    # 5. 生成协议与数据审计
    protocol = build_frozen_protocol(verification['input_fingerprint'], sw31_hashes)
    data_audit = {
        'delivery_verification': verification,
        'sw31_local_cache': {
            'dir': str(sw31_dir.relative_to(ROOT)),
            'count': len(sw31_coverage),
            'full_2010_2025_count': sum(1 for x in sw31_coverage if x['history_years_2010_2025'] >= 16),
            'mid_2014_2025_count': sum(1 for x in sw31_coverage if 10 <= x['history_years_2010_2025'] < 16),
            'lt10y_insufficient_count': sum(1 for x in sw31_coverage if x['insufficient_history_lt10y']),
            'industries': sw31_coverage,
        },
        'sample_denominators': {
            'stocks_total': len(meta_rows),
            'corporate_actions_total': len(ca_rows),
            'missing_bar_rows_total': len(miss_rows),
            'st_history_known': False,
            'trading_calendar_days': len(calendar),
            'trading_calendar_range': [calendar[0], calendar[-1]],
        },
        'timeline_availability_audit': timeline_fixed['meta'],
        'adapted_json_hashes': adapted_hashes,
        'blocking_caveats_for_live_adoption': [
            '交付包 22 股历史 ST 状态均为未知（st_history_known=false），可执行净收益属受限模拟。',
            '交付包为固定 22 只代表股，缺少全市场历史成分（PIT），不可外推全A股。',
            '2026 年行情已见，单列诊断，不计入独立样本外。',
        ],
    }

    write_json(output_dir / 'protocol.json', protocol)
    write_json(output_dir / 'data_audit.json', data_audit)
    write_json(output_dir / 'sample_manifest.json', sample_manifest)
    write_json(output_dir / 'timeline_availability_fixed.json', timeline_fixed)

    return {
        'protocol': protocol,
        'data_audit': data_audit,
        'sample_manifest': sample_manifest,
        'timeline_fixed': timeline_fixed,
        'calendar': calendar,
    }
