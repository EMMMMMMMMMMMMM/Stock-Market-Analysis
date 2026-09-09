/**
 * NOAA RONI 事件台账抓取（设计方案_BS算法与样本研究路线图.md §3.18.4，2026-09-09）
 * 来源：NOAA CPC RONI 历史表（ERSSTv6，1991-2020 基期，Niño3.4 相对指数 3 个月滑动均值）
 * 冻结口径（预注册，禁止悄悄改）：
 *   - 阈值算子：暖季 RONI > 0.5；冷季 RONI < -0.5（严格不等式，按页面原文 greater/less than）
 *   - 事件定义：≥5 个连续重叠季满足阈值
 *   - 季节记法：沿用 NOAA 行年约定——行年 Y 的 DJF=Dec(Y-1)/Jan(Y)/Feb(Y)，NDJ=Nov(Y)/Dec(Y)/Jan(Y+1)
 *   - 五阶段：发生前=事件首季前 3 季；发展=首季~峰值季前；成熟=峰值季；衰减=峰值季后~末季；结束后=末季后 3 季
 *   - knownAt 保守口径 = 事件末季的季末次月 + 2 个月修订窗（页面明示最近值约 2 个月内可能修订）
 * 输出：backtest/data15enso/roni.json（季节序列 + 事件台账，含全部冻结参数）
 * 用法：
 *   node backtest/fetch_enso_roni.mjs                      远程抓取（30s 超时×2，防无限挂起）
 *   node backtest/fetch_enso_roni.mjs --file=<本地HTML>     解析本地快照（网络不通时用，
 *     例：curl.exe --ssl-no-revoke -A "Mozilla/5.0" -o roni.html <URL> 先下载——
 *     Windows schannel 证书吊销检查会导致普通 curl 失败，必须加 --ssl-no-revoke）
 */
import fs from 'node:fs';
import path from 'node:path';

const URL_RONI = 'https://www.cpc.ncep.noaa.gov/products/analysis_monitoring/enso/roni/';
const OUT_DIR = path.resolve('backtest/data15enso');
const SEASONS = ['DJF', 'JFM', 'FMA', 'MAM', 'AMJ', 'JJA', 'JAS', 'ASO', 'SON', 'OND', 'NDJ'];

(async () => {
  const fileArg = process.argv.find((a) => a.startsWith('--file='));
  let html;
  if (fileArg) {
    html = fs.readFileSync(fileArg.slice(7), 'utf8');
    console.log(`解析本地快照：${fileArg.slice(7)}（${(html.length / 1024).toFixed(0)}KB）`);
  } else {
    let lastErr;
    for (let a = 1; a <= 2 && html == null; a++) {
      try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 30000);
        const res = await fetch(URL_RONI, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
          signal: ctl.signal,
        });
        clearTimeout(t);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        html = await res.text();
      } catch (e) {
        lastErr = e;
        console.error(`远程抓取失败（第${a}次）：${e.message}`);
      }
    }
    if (html == null) throw lastErr;
  }

  // 解析季节表：行年（<th scope="row"><p>YYYY</p>）+ 1~12 个季节值（<td><span class="roni-*">V</span></td>，
  // 近年行末未发布的季直接没有单元格，补 null；NOAA 自带的 warm/cold class 不采信，按冻结阈值自行判定）
  const rows = [];
  const rowRe = /<th scope="row"><p>(\d{4})<\/p><\/th>((?:<td>(?:<span[^>]*>)?(-?\d+(?:\.\d+)?)(?:<\/span>)?<\/td>|<td><\/td>)*)/g;
  let m;
  while ((m = rowRe.exec(html))) {
    const year = m[1];
    const vals = [...m[2].matchAll(/<td>(?:<span[^>]*>)?(-?\d+(?:\.\d+)?)(?:<\/span>)?<\/td>|<td><\/td>/g)].map((x) => (x[1] == null ? null : +x[1]));
    while (vals.length < 12) vals.push(null);
    if (vals.length === 12) rows.push([year, ...vals]);
  }
  if (rows.length < 70) throw new Error(`解析行数异常：${rows.length}（页面结构可能变更，先人工核对 HTML）`);

  // 展平为 [seasonKey, value] 序列（seasonKey = 行年-季节）
  const flat = [];
  for (const [year, ...vals] of rows) {
    SEASONS.forEach((s, i) => flat.push({ key: `${year}-${s}`, year: +year, si: i, v: vals[i] }));
  }
  const isWarm = (v) => v != null && v > 0.5;
  const isCold = (v) => v != null && v < -0.5;

  // 连续季扫描：≥5 个连续（按 flat 顺序相邻即重叠季连续）同向满足阈值 → 事件
  const events = [];
  let i = 0;
  while (i < flat.length) {
    const warm = isWarm(flat[i].v);
    const cold = isCold(flat[i].v);
    if (!warm && !cold) { i++; continue; }
    let j = i;
    const pred = warm ? isWarm : isCold;
    while (j + 1 < flat.length && pred(flat[j + 1].v)) j++;
    if (j - i + 1 >= 5) {
      const run = flat.slice(i, j + 1);
      // 峰值季：|RONI| 最大，并列取首个
      let pk = 0;
      run.forEach((r, k) => { if (Math.abs(r.v) > Math.abs(run[pk].v)) pk = k; });
      // knownAt：事件末季季末次月 + 2 个月修订窗（保守：认为该季数值此后不再修订）
      const endMonth = (run[run.length - 1].si + 2) % 12 + 1; // 季节末月 = 三个月的中位+2（DJF→Feb...NDJ→Jan 次年）
      const endYear = run[run.length - 1].si >= 10 ? run[run.length - 1].year + 1 : run[run.length - 1].year;
      const ka = new Date(Date.UTC(endYear, endMonth - 1 + 2, 1)); // 季末月 + 2 个月
      events.push({
        eventId: `RONI-${warm ? 'W' : 'C'}-${run[0].key}`,
        type: warm ? 'warm' : 'cold',
        startSeason: run[0].key,
        peakSeason: run[pk].key,
        endSeason: run[run.length - 1].key,
        lengthSeasons: run.length,
        peakValue: run[pk].v,
        knownAt: ka.toISOString().slice(0, 10),
        phases: {
          pre: [3, 2, 1].map((k) => flat[i - k]?.key).filter(Boolean),
          developing: run.slice(0, pk).map((r) => r.key),
          mature: run[pk].key,
          decaying: run.slice(pk + 1).map((r) => r.key),
          post: [1, 2, 3].map((k) => flat[j + k]?.key).filter(Boolean),
        },
      });
    }
    i = j + 1;
  }

  const d = new Date();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(OUT_DIR, 'roni.json'),
    JSON.stringify(
      {
        meta: {
          indexName: 'RONI（Relative Oceanic Niño Index，相对尼诺3.4指数 3 个月滑动均值）',
          dataVersion: 'ERSSTv6，1991-2020 基期，热带均值（20N-20S）已扣除，方差对齐原 Niño3.4',
          source: URL_RONI,
          downloadedAt: d.toISOString().slice(0, 10),
          thresholdOperator: 'warm: RONI > 0.5（严格大于）；cold: RONI < -0.5（严格小于）',
          minConsecutiveSeasons: 5,
          seasonNotation: '沿用 NOAA 行年：行年Y的DJF=Dec(Y-1)/Jan(Y)/Feb(Y)，NDJ=Nov(Y)/Dec(Y)/Jan(Y+1)',
          phaseRule: '发生前=首季前3季；发展=首季~峰值季前；成熟=峰值季；衰减=峰值季后~末季；结束后=末季后3季',
          revisionNote: '页面每月5日前更新，最近约2个月内数值可能修订；knownAt=事件末季季末月+2个月（保守口径，此后视为可知）',
          cols: ['year', ...SEASONS],
        },
        seasons: rows,
        events,
      },
      null,
      1,
    ),
    'utf8',
  );

  console.log(`季节序列 ${rows.length} 行（${rows[0][0]}~${rows[rows.length - 1][0]}），事件 ${events.length} 个：`);
  for (const e of events) {
    console.log(`  ${e.eventId}  ${e.startSeason}~${e.endSeason}（${e.lengthSeasons}季，峰值 ${e.peakValue}）`);
  }
  const win = events.filter((e) => e.endSeason >= '2010' && e.startSeason <= '2026');
  console.log(`\n15 年窗口（2010 起）内：暖事件 ${win.filter((e) => e.type === 'warm').length} 个、冷事件 ${win.filter((e) => e.type === 'cold').length} 个`);
})();
