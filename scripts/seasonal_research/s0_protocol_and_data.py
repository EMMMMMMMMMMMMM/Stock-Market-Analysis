"""S0 协议冻结、数据加载、本地缓存独立核验与异常隔离模块。

严格遵循计划03与执行边界：
1. 只读消费计划02冻结的 standardized/ 两段式紧凑 JSON；
2. 复用本地 run_20261119_v8/prices/ 申万一级行业指数与 000985_long.json 时，
   独立核验来源、覆盖日期、SHA256 及重叠段对拍精度，完整登记；
3. 隔离 SZSE_002356 2013-10-07 非交易日记录、修正元旦重复主键，原件零改动；
4. 明确隔离 C01/C02/C04 无发布日/再分析数据，严禁进入 S2 事前触发。
"""

import bisect
import hashlib
import json
import pathlib
import re

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
STD_ROOT = REPO_ROOT / "backtest/data_seasonal_activation/ds_20261127_v1/standardized"
V8_PRICES_ROOT = REPO_ROOT / "backtest/output_rotation_research/run_20261119_v8/prices"

# 申万一级行业代码与名称映射（2021版31行业）
SW_L1_NAMES = {
    "801010": "农林牧渔", "801030": "基础化工", "801040": "钢铁", "801050": "有色金属",
    "801080": "电子", "801110": "家用电器", "801120": "食品饮料", "801130": "纺织服饰",
    "801140": "轻工制造", "801150": "医药生物", "801160": "公用事业", "801170": "交通运输",
    "801180": "房地产", "801200": "商贸零售", "801210": "社会服务", "801230": "综合",
    "801710": "建筑材料", "801720": "建筑装饰", "801730": "电力设备", "801740": "国防军工",
    "801750": "计算机", "801760": "传媒", "801770": "通信", "801780": "银行",
    "801790": "非银金融", "801880": "汽车", "801890": "机械设备", "801950": "煤炭",
    "801960": "石油石化", "801970": "环保", "801980": "美容护理",
}


def sha256_file(path):
    """计算文件真实 SHA256。"""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def load_compact_table(path):
    """读取两段式紧凑 JSON 并返回 (meta, fields, rows)。"""
    obj = json.loads(pathlib.Path(path).read_text(encoding="utf-8"))
    return obj.get("meta", {}), obj["fields"], obj["rows"]


def build_frozen_protocol(dataset_id="ds_20261127_v1", run_id="plan03_s0_s2_20261127_v1"):
    """生成冻结的 S0 研究协议（含样本边界、观察窗、主/敏感性标签、试验预算与历史接触声明）。"""
    return {
        "schema_version": "plan03_frozen_protocol_v1",
        "run_id": run_id,
        "dataset_id": dataset_id,
        "stock_cutoff_trade_date": "2026-11-26",
        "sw_index_cutoff_trade_date": "2026-11-20",
        "csi_all_share_spliced_cutoff": "2026-11-19",
        "sample_caveats": {
            "stock_universe_basis": "current_snapshot_20261127",
            "warning": "当前324只6位代码个股池存在幸存者与行业变更偏差，结论仅限定于本受限样本池，不得宣称为历史全行业无偏规律。",
            "rights_issue_status": "UNAVAILABLE（A06后复权因子未含配股调整）",
            "historical_contact_disclosure": "2010-2025及2026-11-26均属已接触历史（既有研究v4-v9及seasonality_v2已触达），严禁称为全新未见样本外；真正前向验证须待规则冻结后开启。",
        },
        "period_splits": {
            "warmup": ["2009-01-01", "2009-12-31"],
            "dev": ["2010-01-01", "2017-12-31"],
            "stability": ["2018-01-01", "2021-12-31"],
            "late": ["2022-01-01", "2025-12-31"],
            "contacted_2026_diag": ["2026-01-01", "2026-11-26"],
        },
        "observation_windows": {
            "E_power": {"name": "发电运营", "type": "calendar_months", "start_mmdd": "04-01", "end_mmdd": "08-31", "sw_proxy": "801160"},
            "C_coal": {"name": "煤炭", "type": "calendar_months", "start_mmdd": "07-01", "end_mmdd": "12-31", "sw_proxy": "801950"},
            "R_spring": {"name": "商贸零售·春节前40日", "type": "pre_holiday", "holiday": "春节", "lookback_td": 40, "sw_proxy": "801200"},
            "R_labor": {"name": "商贸零售·五一前40日", "type": "pre_holiday", "holiday": "劳动节", "lookback_td": 40, "sw_proxy": "801200"},
            "R_national": {"name": "商贸零售·国庆前40日", "type": "pre_holiday", "holiday": "国庆节", "lookback_td": 40, "sw_proxy": "801200"},
            "T_spring": {"name": "出行服务·春节前40日", "type": "pre_holiday", "holiday": "春节", "lookback_td": 40, "sw_proxy": "801210"},
            "T_labor": {"name": "出行服务·五一前40日", "type": "pre_holiday", "holiday": "劳动节", "lookback_td": 40, "sw_proxy": "801210"},
            "T_national": {"name": "出行服务·国庆前40日", "type": "pre_holiday", "holiday": "国庆节", "lookback_td": 40, "sw_proxy": "801210"},
        },
        "descriptive_labels": {
            "label_nature": "DESCRIPTIVE_PRICE_LAYER_ONLY（非扣费成交收益）",
            "entry_endpoint": "signal_day_t_next_open(t+1)",
            "exit_endpoint": "close(t+H)",
            "primary_horizon": 10,
            "sensitivity_horizons": [5, 15],
            "primary_threshold": {"abs_ret_min": 0.05, "excess_ret_min": 0.02},
            "sensitivity_thresholds": [
                {"id": "SENS_3_1", "abs_ret_min": 0.03, "excess_ret_min": 0.01},
                {"id": "SENS_8_3", "abs_ret_min": 0.08, "excess_ret_min": 0.03},
            ],
            "benchmarks": [
                {"id": "000985_spliced", "role": "primary", "range": "2009-01-05..2026-11-19", "note": "计划02(2009-2024)+本地核验v8缓存(2025-2026-11-19)，重叠3157天最大偏差0.000000%"},
                {"id": "000985_p02_only", "role": "strict_plan02_common", "range": "2009-01-05..2024-12-31", "note": "仅用计划02原包中证全指的完整共同区间"},
                {"id": "000300", "role": "separate_benchmark_exp", "range": "2009-01-05..2026-11-26", "note": "沪深300价格指数对照实验"},
                {"id": "000905", "role": "separate_benchmark_exp", "range": "2009-01-05..2026-11-26", "note": "中证500价格指数对照实验"},
            ],
        },
        "s2_trial_budget": {
            "max_families": 3,
            "max_templates_per_family": 2,
            "total_frozen_templates": 6,
            "max_entries_per_stock_per_season": 1,
            "allowed_feature_sources": ["A01_calendar", "A05_raw_daily", "A06_adjustment_factors", "A04_benchmarks_price_only"],
            "quarantined_excluded_from_s2_triggers": [
                "C01_electricity（published_date全空、latest_only、106条月末推算错）",
                "C02_weather（ERA5再分析非预报、4城限流失败）",
                "C03_coal（仅2015-2022动力煤期货）",
                "C04_retail_sales（published_date全空、latest_only）",
                "C05_events（仅2021-2022共5条）",
                "A04_000300_000905_amount（2025-2026新浪段成交额全空）",
            ],
        },
        "s3_s5_execution_status": "BLOCKED_PENDING_P0_BACKFILL（B02 ST、B03官方停复牌、B04涨跌停与规则、B05历史PIT成分、B01配股/到账日、B06过户费）",
    }


def load_calendar_and_holidays():
    """加载交易日历并修正 A02 元旦重复主键，生成 2010–2026 春节/五一/国庆节前最后交易日锚点。"""
    _, cf, crows = load_compact_table(STD_ROOT / "pack_A/calendar.json")
    i_d, i_open = cf.index("date"), cf.index("is_open")
    open_dates = sorted(r[i_d] for r in crows if r[i_open])
    open_set = set(open_dates)
    open_idx = {d: i for i, d in enumerate(open_dates)}

    _, hf, hrows = load_compact_table(STD_ROOT / "pack_A/holidays.json")
    hi_name = hf.index("holiday_name")
    hi_year = hf.index("holiday_year")
    hi_cs = hf.index("closure_start")
    hi_ce = hf.index("closure_end")
    hi_reopen = hf.index("reopen_date")

    anchors = {"春节": {}, "劳动节": {}, "国庆节": {}}
    fixed_new_year_dups = []
    for r in hrows:
        hname = r[hi_name]
        cs = r[hi_cs]
        reopen = r[hi_reopen]
        yr = int(r[hi_year])
        if hname == "元旦" and cs.endswith("-12-31"):
            fixed_new_year_dups.append({"orig_year": yr, "closure_start": cs, "corrected_year": yr + 1})
            continue
        if hname in anchors and 2010 <= yr <= 2026:
            # 节前最后一个交易日 = 严格早于 closure_start 的最近开市日
            pos = bisect.bisect_left(open_dates, cs) - 1
            if pos >= 0:
                anchors[hname][yr] = {
                    "last_td_before_holiday": open_dates[pos],
                    "last_td_idx": pos,
                    "closure_start": cs,
                    "closure_end": r[hi_ce],
                    "reopen_date": reopen,
                }

    return {
        "open_dates": open_dates,
        "open_set": open_set,
        "open_idx": open_idx,
        "holiday_anchors": anchors,
        "isolations": {
            "holiday_new_year_dup_pk_corrected_in_memory": fixed_new_year_dups,
        },
    }


def load_benchmarks_with_local_verification(open_set):
    """加载计划02指数并独立核验复用本地 run_20261119_v8 的 000985_long.json 与 31 个申万一级行业指数。"""
    benchmarks = {}
    local_audit = {"000985_long": None, "sw_l1_sectors": {}}

    # 1. 加载计划02 000300, 000905, 000985
    for code in ["000300", "000905", "000985"]:
        fp = STD_ROOT / f"pack_A/index_daily/{code}.json"
        _, flds, rows = load_compact_table(fp)
        id_d, id_o, id_h, id_l, id_c = flds.index("date"), flds.index("open"), flds.index("high"), flds.index("low"), flds.index("close")
        series = {r[id_d]: {"open": float(r[id_o]), "high": float(r[id_h]), "low": float(r[id_l]), "close": float(r[id_c])} for r in rows}
        benchmarks[code] = series

    benchmarks["000985_p02_only"] = dict(benchmarks["000985"])

    # 2. 独立核验并拼接本地 run_20261119_v8/prices/benchmarks/000985_long.json
    v8_985_fp = V8_PRICES_ROOT / "benchmarks/000985_long.json"
    if v8_985_fp.exists():
        raw_v8 = json.loads(v8_985_fp.read_text(encoding="utf-8"))
        v8_map = {}
        for item in raw_v8:
            td = str(item.get("tradeDate", ""))
            if len(td) == 8 and item.get("open") and item.get("close"):
                d = f"{td[:4]}-{td[4:6]}-{td[6:8]}"
                if d in open_set:
                    v8_map[d] = {
                        "open": float(item["open"]),
                        "high": float(item["high"]),
                        "low": float(item["low"]),
                        "close": float(item["close"]),
                    }
        p02_map = benchmarks["000985_p02_only"]
        overlap = sorted(set(p02_map) & set(v8_map))
        max_diff = max(abs(p02_map[d]["close"] - v8_map[d]["close"]) / p02_map[d]["close"] * 100.0 for d in overlap) if overlap else None
        spliced = dict(p02_map)
        added_days = 0
        for d, bar in sorted(v8_map.items()):
            if d > "2024-12-31":
                spliced[d] = bar
                added_days += 1
        benchmarks["000985_spliced"] = spliced
        local_audit["000985_long"] = {
            "source_path": str(v8_985_fp.relative_to(REPO_ROOT)),
            "sha256": sha256_file(v8_985_fp),
            "overlap_days": len(overlap),
            "overlap_max_close_diff_pct": round(max_diff, 6) if max_diff is not None else None,
            "post_2024_days_added": added_days,
            "spliced_start": min(spliced),
            "spliced_end": max(spliced),
            "verification_status": "VERIFIED_REUSE" if (max_diff is not None and max_diff < 1e-4) else "REJECTED",
        }

    # 3. 独立核验本地 31 个申万一级行业指数
    sw_dir = V8_PRICES_ROOT / "sectors"
    sw_indices = {}
    if sw_dir.exists():
        for fp in sorted(sw_dir.glob("SW*.json")):
            code = fp.stem.replace("SW", "")
            raw_list = json.loads(fp.read_text(encoding="utf-8"))
            bars = {}
            ohlc_bad = 0
            for item in raw_list:
                d = str(item.get("bargaindate", ""))[:10]
                o, h, l, c = item.get("openindex"), item.get("maxindex"), item.get("minindex"), item.get("closeindex")
                if not d or None in (o, h, l, c) or min(o, h, l, c) <= 0:
                    ohlc_bad += 1
                    continue
                if h < max(o, c, l) - 1e-4 or l > min(o, c, h) + 1e-4:
                    ohlc_bad += 1
                    continue
                if d >= "2009-01-01" and d in open_set:
                    bars[d] = {"open": float(o), "high": float(h), "low": float(l), "close": float(c)}
            sw_indices[code] = bars
            local_audit["sw_l1_sectors"][code] = {
                "name": SW_L1_NAMES.get(code, code),
                "source_path": str(fp.relative_to(REPO_ROOT)),
                "sha256": sha256_file(fp),
                "rows_2009_plus": len(bars),
                "actual_start": min(bars) if bars else None,
                "actual_end": max(bars) if bars else None,
                "ohlc_bad_rows": ohlc_bad,
                "verification_status": "VERIFIED_REUSE" if (len(bars) > 0 and ohlc_bad == 0) else "PARTIAL",
            }

    return benchmarks, sw_indices, local_audit


def load_stocks_adjusted(open_set):
    """加载全部 324 只 6 位代码个股未复权日线 + A06 后复权因子，隔离非交易日异常行并生成后复权可比价序列。"""
    _, sf, srows = load_compact_table(STD_ROOT / "pack_A/securities.json")
    si = {f: i for i, f in enumerate(sf)}
    sec_meta = {}
    for r in srows:
        code = str(r[si["code"]])
        if not re.fullmatch(r"\d{6}", code):
            continue
        exch = str(r[si["exchange"]])
        sec_meta[f"{exch}_{code}"] = {
            "exchange": exch,
            "code": code,
            "name": r[si["name"]],
            "group_id": r[si["group_id"]],
            "industry_name": r[si["industry_name"]],
            "sw_l3": r[si["sw_l3"]],
            "list_date": r[si["list_date"]],
            "former_name": r[si["former_name"]],
        }

    # 读取 A06 后复权因子（按日期正序阶梯）
    af_dir = STD_ROOT / "pack_A/adjustment_factors"
    factors_by_stock = {}
    for fp in sorted(af_dir.glob("*.json")):
        _, af_f, af_rows = load_compact_table(fp)
        i_d, i_fac = af_f.index("date"), af_f.index("factor")
        factors_by_stock[fp.stem] = [(r[i_d], float(r[i_fac])) for r in af_rows]

    rd_dir = STD_ROOT / "pack_A/raw_daily"
    stocks = {}
    isolated_bars = []

    for fp in sorted(rd_dir.glob("*.json")):
        stem = fp.stem
        if stem not in sec_meta:
            continue
        _, rf, rrows = load_compact_table(fp)
        ri = {f: i for i, f in enumerate(rf)}
        fac_list = factors_by_stock.get(stem, [])
        fac_dates = [x[0] for x in fac_list]

        dates = []
        opens, highs, lows, closes, vols, amts = [], [], [], [], [], []
        for r in rrows:
            d = r[ri["date"]]
            if d not in open_set:
                isolated_bars.append({"stock": stem, "date": d, "reason": "not_in_trading_calendar"})
                continue
            # 查找 <= d 的最近一条后复权因子；无因子则 1.0
            pos = bisect.bisect_right(fac_dates, d) - 1
            fac = fac_list[pos][1] if pos >= 0 else 1.0
            dates.append(d)
            opens.append(float(r[ri["open"]]) * fac)
            highs.append(float(r[ri["high"]]) * fac)
            lows.append(float(r[ri["low"]]) * fac)
            closes.append(float(r[ri["close"]]) * fac)
            vols.append(float(r[ri["volume"]] or 0.0))
            amts.append(float(r[ri["amount"]] or 0.0))

        stocks[stem] = {
            "meta": sec_meta[stem],
            "dates": dates,
            "date_to_idx": {d: i for i, d in enumerate(dates)},
            "open": opens,
            "high": highs,
            "low": lows,
            "close": closes,
            "volume": vols,
            "amount": amts,
        }

    return stocks, isolated_bars
