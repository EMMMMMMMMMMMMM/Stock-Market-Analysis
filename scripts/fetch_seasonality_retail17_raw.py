"""只读拉取 17 只零重叠中证 500 PIT 零售出行股（含 002187 广百股份）的原始价、后复权日线与历史分红送转。

特性：
1. 日线行情支持【东财 push2his ↔ 腾讯自选股 web.ifzq.gtimg.cn】自动轮换与失败切换（含 push2delay 兜底）；
2. 分红送转支持【东财 datacenter-web → 新浪财经 ShareBonus】自动失败切换；
3. 每只股票实时打印进度与命中的数据源，8 秒超时不卡死；单股缓存至 /tmp/retail17_cache/ 断点续传；
4. 同步拉取 000300 / 000985 双基准（同样支持东财 ↔ 腾讯切换），零修改仓库受保护基线。
"""

from __future__ import annotations

import json
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

CACHE_DIR = Path('/tmp/retail17_cache')
EM_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
    'Referer': 'https://quote.eastmoney.com/',
    'Accept': 'application/json, text/plain, */*',
}
TX_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
    'Referer': 'https://gu.qq.com/',
}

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

TX_YEAR_CHUNKS = (
    (2009, 2010), (2011, 2012), (2013, 2014), (2015, 2016),
    (2017, 2018), (2019, 2020), (2021, 2022), (2023, 2024), (2025, 2025),
)


def _http_get(url: str, headers: dict, timeout: int = 8) -> bytes:
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def _fetch_kline_eastmoney(secid: str, fqt: int) -> list[dict]:
    last_err = None
    for host in ('https://push2his.eastmoney.com', 'https://push2delay.eastmoney.com'):
        url = (
            f'{host}/api/qt/stock/kline/get'
            f'?secid={secid}&klt=101&fqt={fqt}&beg=20090101&end=20251231'
            f'&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56'
        )
        try:
            j = json.loads(_http_get(url, EM_HEADERS, timeout=8).decode('utf-8'))
            klines = (j.get('data') or {}).get('klines') or []
            if not klines:
                raise ValueError('东财返回空 klines')
            out = []
            for line in klines:
                d, o, cl, h, lo, v = line.split(',')
                if float(o) > 0 and float(cl) > 0:
                    out.append({
                        'date': d, 'open': float(o), 'high': float(h),
                        'low': float(lo), 'close': float(cl), 'volume': float(v) * 100.0,
                    })
            return out
        except Exception as exc:
            last_err = exc
    raise RuntimeError(f'eastmoney 失败: {last_err}')


def _fetch_kline_tencent(sym: str, fqt: int) -> list[dict]:
    fq_suffix = ',hfq' if fqt == 2 else ''
    by_date: dict[str, dict] = {}
    for y1, y2 in TX_YEAR_CHUNKS:
        url = f'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={sym},day,{y1}-01-01,{y2}-12-31,640{fq_suffix}'
        j = json.loads(_http_get(url, TX_HEADERS, timeout=8).decode('utf-8'))
        data_obj = j.get('data')
        node = data_obj.get(sym) if isinstance(data_obj, dict) else None
        if not isinstance(node, dict):
            continue
        rows = node.get('hfqday') if fqt == 2 else None
        if not rows:
            rows = node.get('day') or []
        for r in rows:
            if len(r) < 6:
                continue
            d, o, cl, h, lo, v = str(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5])
            if '2009-01-01' <= d <= '2025-12-31' and o > 0 and cl > 0:
                by_date[d] = {'date': d, 'open': o, 'high': h, 'low': lo, 'close': cl, 'volume': v * 100.0}
    if not by_date:
        raise RuntimeError('tencent 返回空日线')
    return [by_date[d] for d in sorted(by_date)]


def fetch_kline_dual(code: str, fqt: int, prefer_tencent: bool, is_index: bool = False) -> tuple[list[dict], str]:
    secid = f'1.{code}' if (is_index or code.startswith('6')) else f'0.{code}'
    sym = f'sh{code}' if (is_index or code.startswith('6')) else f'sz{code}'
    order = (
        [('tencent', lambda: _fetch_kline_tencent(sym, fqt)), ('eastmoney', lambda: _fetch_kline_eastmoney(secid, fqt))]
        if prefer_tencent else
        [('eastmoney', lambda: _fetch_kline_eastmoney(secid, fqt)), ('tencent', lambda: _fetch_kline_tencent(sym, fqt))]
    )
    errs = []
    for src, fn in order:
        try:
            rows = fn()
            return rows, src
        except Exception as exc:
            errs.append(f'{src}: {exc}')
            print(f'  [SWITCH] {code}(fqt={fqt}) {src} 失败({exc})，自动切换备用源...', flush=True)
            time.sleep(0.3)
    raise RuntimeError(' | '.join(errs))


def _fetch_ca_eastmoney(code: str) -> list[dict]:
    filt = urllib.parse.quote(f'(SECURITY_CODE="{code}")')
    url = (
        f'https://datacenter-web.eastmoney.com/api/data/v1/get'
        f'?sortColumns=EX_DIVIDEND_DATE&sortTypes=1&pageSize=200&pageNumber=1'
        f'&reportName=RPT_SHAREBONUS_DET'
        f'&columns=SECURITY_CODE,EX_DIVIDEND_DATE,PRETAX_BONUS_RMB,BONUS_IT_RATIO,IT_RATIO,IMPL_PLAN_PROFILE'
        f'&filter={filt}'
    )
    j = json.loads(_http_get(url, EM_HEADERS, timeout=8).decode('utf-8'))
    rows = ((j.get('result') or {}).get('data')) or []
    out = []
    for r in rows:
        ex = str(r.get('EX_DIVIDEND_DATE') or '')[:10]
        if not ex or ex < '2009-01-01' or ex > '2025-12-31':
            continue
        cash = float(r.get('PRETAX_BONUS_RMB') or 0) / 10.0
        bonus = float(r.get('BONUS_IT_RATIO') or 0) / 10.0
        trans = float(r.get('IT_RATIO') or 0) / 10.0
        if cash > 0 or bonus > 0 or trans > 0:
            out.append({
                'code': code, 'ex_date': ex,
                'cash_dividend_per_share': round(cash, 6),
                'bonus_shares_per_share': round(bonus, 6),
                'transfer_shares_per_share': round(trans, 6),
                'plan': r.get('IMPL_PLAN_PROFILE') or '',
            })
    return out


def _fetch_ca_sina(code: str) -> list[dict]:
    url = f'https://vip.stock.finance.sina.com.cn/corp/go.php/vISSUE_ShareBonus/stockid/{code}.phtml'
    html = _http_get(url, {'User-Agent': EM_HEADERS['User-Agent']}, timeout=10).decode('gbk', errors='ignore')
    m = re.search(r'id="sharebonus_1".*?<tbody>(.*?)</tbody>', html, re.S)
    if not m:
        return []
    out = []
    for tr in re.findall(r'<tr[^>]*>(.*?)</tr>', m.group(1), re.S):
        tds = [re.sub(r'<[^>]+>', '', x).strip() for x in re.findall(r'<td[^>]*>(.*?)</td>', tr, re.S)]
        if len(tds) < 6 or tds[4] != '实施':
            continue
        ex = tds[5]
        if not re.match(r'^\d{4}-\d{2}-\d{2}$', ex) or ex < '2009-01-01' or ex > '2025-12-31':
            continue
        bonus = float(tds[1] or 0) / 10.0
        trans = float(tds[2] or 0) / 10.0
        cash = float(tds[3] or 0) / 10.0
        if cash > 0 or bonus > 0 or trans > 0:
            out.append({
                'code': code, 'ex_date': ex,
                'cash_dividend_per_share': round(cash, 6),
                'bonus_shares_per_share': round(bonus, 6),
                'transfer_shares_per_share': round(trans, 6),
                'plan': f'sina_10送{tds[1]}转{tds[2]}派{tds[3]}',
            })
    return sorted(out, key=lambda x: x['ex_date'])


def fetch_ca_dual(code: str) -> tuple[list[dict], str]:
    try:
        return _fetch_ca_eastmoney(code), 'eastmoney'
    except Exception as exc:
        print(f'  [SWITCH] {code}:分红 东财失败({exc})，切换新浪财经...', flush=True)
        return _fetch_ca_sina(code), 'sina'


def main() -> None:
    out_file = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('/tmp/seasonality_oop_retail17_raw_ca.json')
    targets = list(FROZEN_RETAIL_17)
    print(f'[TARGET] 17 只零重叠零售股（东财 ↔ 腾讯轮换切换），缓存目录: {CACHE_DIR}', flush=True)
    CACHE_DIR.mkdir(parents=True, exist_ok=True)

    raw_bars, hfq_bars, corp_actions, meta, failed = {}, {}, {}, [], []
    for idx, (code, name, ind) in enumerate(targets, 1):
        cfile = CACHE_DIR / f'{code}.json'
        t0 = time.time()
        if cfile.exists():
            rec = json.loads(cfile.read_text(encoding='utf-8'))
            print(f'[{idx}/{len(targets)}] {code} {name} (缓存命中) raw={len(rec["raw"])} hfq={len(rec["hfq"])} ca={len(rec["ca"])}', flush=True)
        else:
            prefer_tx = (idx % 2 == 0)  # 偶数股优先腾讯、奇数股优先东财，单源失败自动切另一源
            print(f'[{idx}/{len(targets)}] 拉取 {code} {name} (首选={"tencent" if prefer_tx else "eastmoney"})...', flush=True)
            try:
                raw, s_raw = fetch_kline_dual(code, 0, prefer_tencent=prefer_tx)
                hfq, s_hfq = fetch_kline_dual(code, 2, prefer_tencent=not prefer_tx)
                ca, s_ca = fetch_ca_dual(code)
                rec = {
                    'code': code, 'name': name, 'industry': ind,
                    'sources': {'raw': s_raw, 'hfq': s_hfq, 'ca': s_ca},
                    'raw': raw, 'hfq': hfq, 'ca': ca,
                }
                cfile.write_text(json.dumps(rec, ensure_ascii=False), encoding='utf-8')
                print(f'  -> 完成 raw={len(raw)}({s_raw}) hfq={len(hfq)}({s_hfq}) ca={len(ca)}({s_ca}) [{time.time() - t0:.2f}s]', flush=True)
            except Exception as exc:
                print(f'  -> [FAIL] {code} {name}: {exc}', flush=True)
                failed.append({'code': code, 'name': name, 'error': str(exc)})
                continue
            time.sleep(0.25)
        raw_bars[code], hfq_bars[code], corp_actions[code] = rec['raw'], rec['hfq'], rec['ca']
        meta.append({
            'code': code, 'name': name, 'industry': ind,
            'sources': rec.get('sources', {'raw': 'eastmoney', 'hfq': 'eastmoney', 'ca': 'eastmoney'}),
            'raw_days': len(rec['raw']), 'hfq_days': len(rec['hfq']), 'ca_count': len(rec['ca']),
        })

    bench_map = {}
    for idx, (bcode, bname) in enumerate((('000300', '沪深300'), ('000985', '中证全指'))):
        bcfile = CACHE_DIR / f'bench_{bcode}.json'
        if bcfile.exists():
            bench_map[bcode] = json.loads(bcfile.read_text(encoding='utf-8'))
            print(f'[BENCH] {bcode} {bname} (缓存命中) rows={len(bench_map[bcode])}', flush=True)
        else:
            print(f'[BENCH] 拉取 {bcode} {bname}...', flush=True)
            try:
                rows, bsrc = fetch_kline_dual(bcode, 0, prefer_tencent=(idx == 0), is_index=True)
                compact = [{'date': r['date'], 'open': r['open'], 'close': r['close']} for r in rows]
                bcfile.write_text(json.dumps(compact, ensure_ascii=False), encoding='utf-8')
                bench_map[bcode] = compact
                print(f'  -> 完成 rows={len(compact)}({bsrc})', flush=True)
            except Exception as exc:
                print(f'  -> [WARN] 基准 {bcode} 拉取失败({exc})，先留空不中断主文件落盘', flush=True)
                bench_map[bcode] = []

    payload = {
        'source': 'eastmoney_tencent_sina_dual_failover_readonly',
        'target_count': len(targets),
        'loaded_count': len(raw_bars),
        'failed': failed,
        'st_history_known': False,
        'meta': meta,
        'raw_bars': raw_bars,
        'hfq_bars': hfq_bars,
        'corp_actions': corp_actions,
        'benchmarks': bench_map,
    }
    out_file.parent.mkdir(parents=True, exist_ok=True)
    out_file.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
    print(json.dumps({'status': 'RETAIL17_READY', 'out': str(out_file), 'target': len(targets), 'loaded': len(raw_bars), 'failed': len(failed)}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
