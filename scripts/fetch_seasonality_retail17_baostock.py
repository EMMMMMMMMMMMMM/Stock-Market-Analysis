"""通过 Baostock（证券宝）免费 TCP 长连接拉取 17 只零重叠零售股的原始价、后复权、历史分红送转、逐日历史 isST 与双基准。

优势与完整性保证：
1. 免费免 token，TCP 直连不受东财/腾讯 HTTP 限流影响；
2. 逐日保存 isST 的显式 0/1 状态与未知日期清单（st_daily / st_zero_days / st_one_days / st_unknown_dates），
   严禁把空字段或短行当作非 ST；仅当全部 17 股 100% 交易日均显式覆盖 0/1 且零未知、零失败时，才标记 st_history_known=true；
3. 单股缓存至 /tmp/retail17_bs_cache_v2/ 断点续传，最终输出 /tmp/seasonality_oop_retail17_raw_ca.json。
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

CACHE_DIR = Path('/tmp/retail17_bs_cache_v2')
FROZEN_RETAIL_17 = (
    ('000061', '农产品', '一般零售'),
    ('000501', '鄂武商A', '一般零售'),
    ('000785', '居然智家', '一般零售'),
    ('002187', '广百股份', '一般零售'),
    ('002416', '爱施德', '专业连锁'),
    ('002419', '天虹股份', '一般零售'),
    ('002818', '富森美', '一般零售'),
    ('300144', '宋城演艺', '旅游及景区'),
    ('600258', '首旅酒店', '酒店餐饮'),
    ('600415', '小商品城', '一般零售'),
    ('600655', '豫园股份', '一般零售'),
    ('600729', '重庆百货', '一般零售'),
    ('600827', '百联股份', '一般零售'),
    ('601007', '金陵饭店', '酒店餐饮'),
    ('601828', '美凯龙', '一般零售'),
    ('601933', '永辉超市', '一般零售'),
    ('603708', '家家悦', '一般零售'),
)


def _bs_code(code: str, is_index: bool = False) -> str:
    prefix = 'sh' if (is_index or code.startswith('6')) else 'sz'
    return f'{prefix}.{code}'


def parse_baostock_bar_rows(raw_rows: list[list[str]], include_st: bool) -> dict:
    """纯函数解析 Baostock 行情行，严格核查逐日 isST（0/1/未知），拒绝将空字段或短行误判为非 ST。"""
    bars: list[dict] = []
    st_daily: dict[str, int] = {}
    st_dates: list[str] = []
    st_unknown_dates: list[str] = []
    st_zero_days = 0
    st_one_days = 0

    for idx, r in enumerate(raw_rows):
        if not r or len(r) < 6:
            if include_st:
                st_unknown_dates.append(str(r[0]) if r else f'SHORT_ROW_{idx}')
            continue
        d = str(r[0]).strip()
        if include_st:
            if len(r) < 8:
                st_unknown_dates.append(d or f'SHORT_ROW_{idx}')
                continue
            trade_status = str(r[6]).strip()
            is_st_raw = str(r[7]).strip()
            if is_st_raw == '0':
                st_daily[d] = 0
                st_zero_days += 1
            elif is_st_raw == '1':
                st_daily[d] = 1
                st_one_days += 1
                st_dates.append(d)
            else:
                st_unknown_dates.append(d or f'UNKNOWN_ST_{idx}')
            if trade_status == '0':  # 停牌日无有效成交，不计入可成交 bar
                continue

        if not r[1] or not r[4]:
            continue
        o, h, lo, cl = float(r[1]), float(r[2]), float(r[3]), float(r[4])
        vol = float(r[5]) if r[5] else 0.0
        if o > 0 and cl > 0:
            bars.append({'date': d, 'open': o, 'high': h, 'low': lo, 'close': cl, 'volume': vol})

    st_complete = False
    if include_st:
        st_complete = (
            len(bars) > 0
            and len(st_unknown_dates) == 0
            and all(b['date'] in st_daily for b in bars)
        )

    return {
        'bars': bars,
        'st_daily': st_daily,
        'st_dates': sorted(set(st_dates)),
        'st_zero_days': st_zero_days,
        'st_one_days': st_one_days,
        'st_unknown_dates': sorted(set(st_unknown_dates)),
        'st_complete': st_complete,
    }


def collect_baostock_resultset(rs, label: str, include_st: bool) -> dict:
    """从 Baostock ResultData 完整读取结果并拦截初始失败与中途查询中断。"""
    if getattr(rs, 'error_code', None) != '0':
        raise RuntimeError(f'{label} 查询失败: {getattr(rs, "error_msg", "unknown")}')
    raw_rows = []
    while rs.next():
        if getattr(rs, 'error_code', '0') != '0':
            raise RuntimeError(f'{label} 查询中途中断: {getattr(rs, "error_msg", "unknown")}')
        raw_rows.append(rs.get_row_data())
    if getattr(rs, 'error_code', '0') != '0':
        raise RuntimeError(f'{label} 查询结束状态异常: {getattr(rs, "error_msg", "unknown")}')
    return parse_baostock_bar_rows(raw_rows, include_st=include_st)


def _query_bars(bs_mod, bs_sym: str, adjustflag: str, include_st: bool) -> dict:
    fields = 'date,open,high,low,close,volume,tradestatus,isST' if include_st else 'date,open,high,low,close,volume'
    rs = bs_mod.query_history_k_data_plus(
        bs_sym, fields,
        start_date='2009-01-01', end_date='2025-12-31',
        frequency='d', adjustflag=adjustflag,
    )
    return collect_baostock_resultset(rs, f'{bs_sym}(adj={adjustflag})', include_st=include_st)


def _query_stock_basic(bs_mod, bs_sym: str) -> dict:
    """从 Baostock 独立证券基本信息表拉取上市日期（ipoDate）与退市日期（outDate），不依赖行情序列推导。"""
    rs = bs_mod.query_stock_basic(code=bs_sym)
    if rs.error_code != '0':
        raise RuntimeError(f'{bs_sym} query_stock_basic 失败: {rs.error_msg}')
    fidx = {name: i for i, name in enumerate(rs.fields)}
    while rs.next():
        r = rs.get_row_data()
        ipo = (r[fidx['ipoDate']] if 'ipoDate' in fidx else '').strip()
        out_d = (r[fidx['outDate']] if 'outDate' in fidx else '').strip() or None
        status = (r[fidx['status']] if 'status' in fidx else '').strip()
        return {'ipo_date': ipo or None, 'out_date': out_d, 'listing_status': status or None, 'source': 'baostock_query_stock_basic'}
    return {'ipo_date': None, 'out_date': None, 'listing_status': None, 'source': 'baostock_query_stock_basic'}


def _query_corp_actions(bs_mod, bs_sym: str, code: str) -> list[dict]:
    by_ex: dict[str, dict] = {}
    for year in range(2009, 2026):
        rs = bs_mod.query_dividend_data(code=bs_sym, year=str(year), yearType='operate')
        if rs.error_code != '0':
            continue
        fidx = {name: i for i, name in enumerate(rs.fields)}
        while rs.next():
            r = rs.get_row_data()
            ex = r[fidx['dividOperateDate']] if 'dividOperateDate' in fidx else ''
            if not ex or ex < '2009-01-01' or ex > '2025-12-31':
                continue
            pay = (r[fidx['dividPayDate']] if 'dividPayDate' in fidx else '').strip() or ex
            cash = float(r[fidx['dividCashPsBeforeTax']] or 0) if 'dividCashPsBeforeTax' in fidx else 0.0
            bonus = float(r[fidx['dividStocksPs']] or 0) if 'dividStocksPs' in fidx else 0.0
            trans = float(r[fidx['dividReserveToStockPs']] or 0) if 'dividReserveToStockPs' in fidx else 0.0
            if cash > 0 or bonus > 0 or trans > 0:
                by_ex[ex] = {
                    'code': code, 'ex_date': ex, 'pay_date': pay,
                    'cash_dividend_per_share': round(cash, 6),
                    'bonus_shares_per_share': round(bonus, 6),
                    'transfer_shares_per_share': round(trans, 6),
                    'plan': f'baostock_cash={cash}_bonus={bonus}_trans={trans}',
                }
    return [by_ex[d] for d in sorted(by_ex)]


def main() -> None:
    import baostock as bs

    out_file = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('/tmp/seasonality_oop_retail17_raw_ca.json')
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    lg = bs.login()
    if lg.error_code != '0':
        raise RuntimeError(f'Baostock 登录失败: {lg.error_msg}')
    print(f'[BAOSTOCK] 登录成功，开始拉取 {len(FROZEN_RETAIL_17)} 只零重叠零售股（含逐日 0/1/未知 ST 审计）...', flush=True)

    try:
        raw_bars, hfq_bars, corp_actions, stock_basics = {}, {}, {}, {}
        st_daily_map, st_dates_map, st_audit_map = {}, {}, {}
        meta, failed = [], []
        for idx, (code, name, ind) in enumerate(FROZEN_RETAIL_17, 1):
            cfile = CACHE_DIR / f'{code}.json'
            sym = _bs_code(code)
            t0 = time.time()
            if cfile.exists():
                rec = json.loads(cfile.read_text(encoding='utf-8'))
                if not isinstance(rec.get('stock_basic'), dict) or not rec['stock_basic'].get('ipo_date'):
                    rec['stock_basic'] = _query_stock_basic(bs, sym)
                    cfile.write_text(json.dumps(rec, ensure_ascii=False), encoding='utf-8')
                sa = rec['st_audit']
                sb = rec['stock_basic']
                print(f'[{idx}/{len(FROZEN_RETAIL_17)}] {code} {name} (缓存命中) ipo={sb.get("ipo_date")} out={sb.get("out_date")} raw={len(rec["raw"])} st0={sa["st_zero_days"]} unk={len(sa["st_unknown_dates"])}', flush=True)
            else:
                print(f'[{idx}/{len(FROZEN_RETAIL_17)}] 拉取 {sym} {name}...', flush=True)
                try:
                    sb = _query_stock_basic(bs, sym)
                    raw_res = _query_bars(bs, sym, '3', include_st=True)
                    hfq_res = _query_bars(bs, sym, '1', include_st=False)
                    ca = _query_corp_actions(bs, sym, code)
                    sa = {
                        'st_zero_days': raw_res['st_zero_days'],
                        'st_one_days': raw_res['st_one_days'],
                        'st_unknown_dates': raw_res['st_unknown_dates'],
                        'st_complete': raw_res['st_complete'],
                    }
                    rec = {
                        'code': code, 'name': name, 'industry': ind, 'stock_basic': sb,
                        'raw': raw_res['bars'], 'hfq': hfq_res['bars'], 'ca': ca,
                        'st_daily': raw_res['st_daily'], 'st_dates': raw_res['st_dates'], 'st_audit': sa,
                    }
                    cfile.write_text(json.dumps(rec, ensure_ascii=False), encoding='utf-8')
                    print(f'  -> 完成 ipo={sb.get("ipo_date")} raw={len(rec["raw"])} hfq={len(rec["hfq"])} ca={len(ca)} st0={sa["st_zero_days"]} unk={len(sa["st_unknown_dates"])} [{time.time() - t0:.2f}s]', flush=True)
                except Exception as exc:
                    print(f'  -> [FAIL] {code} {name}: {exc}', flush=True)
                    failed.append({'code': code, 'name': name, 'error': str(exc)})
                    continue
            raw_bars[code], hfq_bars[code], corp_actions[code] = rec['raw'], rec['hfq'], rec['ca']
            st_daily_map[code], st_dates_map[code], st_audit_map[code] = rec['st_daily'], rec['st_dates'], rec['st_audit']
            stock_basics[code] = rec['stock_basic']
            meta.append({
                'code': code, 'name': name, 'industry': ind, 'source': 'baostock',
                'ipo_date': rec['stock_basic'].get('ipo_date'), 'out_date': rec['stock_basic'].get('out_date'),
                'raw_days': len(rec['raw']), 'hfq_days': len(rec['hfq']), 'ca_count': len(rec['ca']),
                **rec['st_audit'],
            })

        bench_map = {}
        for bcode, bname in (('000300', '沪深300'), ('000985', '中证全指')):
            bcfile = CACHE_DIR / f'bench_{bcode}.json'
            if bcfile.exists():
                bench_map[bcode] = json.loads(bcfile.read_text(encoding='utf-8'))
                print(f'[BENCH] {bcode} {bname} (缓存命中) rows={len(bench_map[bcode])}', flush=True)
            else:
                print(f'[BENCH] 拉取 {_bs_code(bcode, True)} {bname}...', flush=True)
                try:
                    bres = _query_bars(bs, _bs_code(bcode, True), '3', include_st=False)
                    compact = [{'date': r['date'], 'open': r['open'], 'close': r['close']} for r in bres['bars']]
                    bcfile.write_text(json.dumps(compact, ensure_ascii=False), encoding='utf-8')
                    bench_map[bcode] = compact
                    print(f'  -> 完成 rows={len(compact)}', flush=True)
                except Exception as exc:
                    print(f'  -> [WARN] 基准 {bcode} 失败: {exc}', flush=True)
                    bench_map[bcode] = []

        all_st_complete = (
            len(failed) == 0
            and len(raw_bars) == len(FROZEN_RETAIL_17)
            and all(st_audit_map[c]['st_complete'] and bool(stock_basics[c].get('ipo_date')) for c in raw_bars)
        )
        payload = {
            'source': 'baostock_tcp_raw_hfq_dividend_isst_lifecycle_v3_readonly',
            'target_count': len(FROZEN_RETAIL_17),
            'loaded_count': len(raw_bars),
            'failed': failed,
            'st_history_known': all_st_complete,
            'stock_basics': stock_basics,
            'st_daily': st_daily_map,
            'st_dates': st_dates_map,
            'st_audit': st_audit_map,
            'meta': meta,
            'raw_bars': raw_bars,
            'hfq_bars': hfq_bars,
            'corp_actions': corp_actions,
            'benchmarks': bench_map,
        }
        out_file.parent.mkdir(parents=True, exist_ok=True)
        out_file.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
        print(json.dumps({
            'status': 'RETAIL17_BAOSTOCK_READY', 'out': str(out_file),
            'target': len(FROZEN_RETAIL_17), 'loaded': len(raw_bars),
            'failed': len(failed), 'st_history_known': all_st_complete,
        }, ensure_ascii=False), flush=True)
    finally:
        bs.logout()


if __name__ == '__main__':
    main()
