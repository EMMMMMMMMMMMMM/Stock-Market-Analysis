/**
 * 大样本验证报告生成器：49股×5年证伪与重构报告
 * 数据源：output_v33/{pool_v33,pool_combo,pool_exit,pool_weekly}.json + 硬编码归因数据
 * 输出：docs/BS信号大样本验证报告.html
 * 用法：node backtest/make_report_pool.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const POOL = JSON.parse(fs.readFileSync(path.resolve('backtest/output_v33/pool_v33.json'), 'utf8'));
const COMBO = JSON.parse(fs.readFileSync(path.resolve('backtest/output_v33/pool_combo.json'), 'utf8'));
const EXIT = JSON.parse(fs.readFileSync(path.resolve('backtest/output_v33/pool_exit.json'), 'utf8'));
const WEEKLY = JSON.parse(fs.readFileSync(path.resolve('backtest/output_v33/pool_weekly.json'), 'utf8'));

const V32 = POOL.results[0].stats, V33 = POOL.results[1].stats;
const segs = ['D', 'A', 'B', 'C'];
const segName = { D: 'D 2021-11~2023-08 熊市', A: 'A 2023-08~2024-11 熊转牛', B: 'B 2024-11~2025-08 结构市', C: 'C 2025-08~2026-08 近一年' };
const pfCell = (v) => {
  if (v == null) return '<td class="num pf-pos">∞</td>';
  const c = v >= 1.4 ? 'pos' : v >= 1.0 ? 'mid' : v >= 0.8 ? 'low' : 'neg';
  return `<td class="num pf-${c}">${v.toFixed(2)}</td>`;
};
const cell = (s) => s ? `<td class="num">${s.n}</td><td class="num">${(s.wr * 100).toFixed(0)}%</td><td class="num ${s.mean > 0 ? 'pos' : 'neg'}">${(s.mean * 100).toFixed(2)}%</td>${pfCell(s.pf)}` : '<td class="num">0</td><td class="num">-</td><td class="num">-</td><td class="num">-</td>';

const headSeg = (label) => `<th rowspan="2">${label}</th>` + segs.map((g) => `<th colspan="4">${g} 段</th>`).join('') + '<th colspan="4">全期</th><th rowspan="2">复合</th>';
const headSub = segs.map(() => '<th>笔数</th><th>胜率</th><th>期望</th><th>PF</th>').join('') + '<th>笔数</th><th>胜率</th><th>期望</th><th>PF</th>';

function rowSeg(label, st, hl = false) {
  const eq = st.all.eq;
  return `<tr class="${hl ? 'row-bad' : ''}"><td class="name">${label}</td>${segs.map((g) => cell(st.seg[g])).join('')}${cell({ n: st.all.n, wr: st.all.winRate, mean: st.all.mean, pf: st.all.pf })}<td class="num ${eq > 0 ? 'pos' : 'neg'}">${eq}%</td></tr>`;
}

// ---- 表1：9股 vs 49股 ----
const table1 = rowSeg('V3.2 · 9 股（原样本）', { seg: { D: null, A: { n: 25, wr: 0.28, mean: -0.0056, pf: 0.72 }, B: { n: 31, wr: 0.42, mean: -0.0017, pf: 0.91 }, C: { n: 23, wr: 0.35, mean: -0.0010, pf: 0.95 } }, all: { n: 79, winRate: 0.35, mean: -0.0027, pf: 0.86, eq: -25.0 } })
  + rowSeg('V3.2 · 49 股（大样本）', V32)
  + rowSeg('V3.3 · 9 股（原样本）', { seg: { D: null, A: { n: 8, wr: 0.5, mean: 0.0126, pf: 1.92 }, B: { n: 11, wr: 0.45, mean: 0.006, pf: 1.47 }, C: { n: 4, wr: 0.5, mean: 0.0082, pf: 1.88 } }, all: { n: 23, winRate: 0.48, mean: 0.0087, pf: 1.69, eq: 20.1 } }, true)
  + rowSeg('V3.3 · 49 股（大样本）', V33, true);

// ---- 表2：归因（原9 vs 新40）----
const attrRows = [
  ['V3.2 规则', '120笔', '38%', '-0.29%', '0.85', '528笔', '30%', '-0.97%', '0.64'],
  ['V3.3 规则', '31笔', '45%', '+0.25%', '1.16', '52笔', '23%', '-1.28%', '0.51'],
].map((r) => `<tr><td class="name">${r[0]}</td><td class="num">${r[1]}</td><td class="num">${r[2]}</td><td class="num ${r[3].startsWith('+') ? 'pos' : 'neg'}">${r[3]}</td>${pfCell(+r[4])}<td class="num">${r[5]}</td><td class="num">${r[6]}</td><td class="num ${r[7].startsWith('+') ? 'pos' : 'neg'}">${r[7]}</td>${pfCell(+r[8])}</tr>`).join('');

// ---- 表3：因子切分 ----
const cuts = [
  ['距20日高 ≥ -1%（V3.3 核心）', '209笔 / 30% / -0.98% / 0.60', '439笔 / 32% / -0.78% / 0.71', 'bad'],
  ['量比 ≤ 1.2', '264笔 / 36% / -0.35% / 0.85', '384笔 / 28% / -1.18% / 0.57', 'mid'],
  ['量比 ≤ 1.5', '391笔 / 34% / -0.44% / 0.82', '257笔 / 27% / -1.47% / 0.49', 'mid'],
  ['零轴上金叉', '380笔 / 33% / -0.48% / 0.81', '268笔 / 28% / -1.36% / 0.48', 'good'],
  ['确认分 = 3（最高）', '125笔 / 24% / -1.84% / 0.39', '523笔 / 33% / -0.61% / 0.76', 'bad'],
  ['确认分 ≤ 1（最低）', '120笔 / 38% / +0.14% / 1.07', '528笔 / 30% / -1.07% / 0.61', 'good'],
  ['顺趋势（MA60 上）', '618笔 / 31% / -0.81% / 0.69', '30笔 / 30% / -1.66% / 0.45', 'mid'],
  ['指数 MA60 上方（择时）', '（V3.3+择时全期 PF 0.54，更差）', '-', 'bad'],
];
const cutRows = cuts.map(([c, y, n, tag]) => {
  const cls = tag === 'good' ? 'pos' : tag === 'bad' ? 'neg' : '';
  return `<tr><td class="name">${c}</td><td class="num ${cls}">${y}</td><td class="num">${n}</td></tr>`;
}).join('');

// ---- 表4：行业 ----
const inds = [['能源公用', 60, '42%', '+0.72%', 1.42, 'good'], ['家电汽车', 61, '38%', '+0.59%', 1.28, 'good'], ['金融', 86, '41%', '+0.15%', 1.09, 'good'], ['化工机械', 43, '30%', '-0.37%', 0.86, 'mid'], ['有色', 49, '33%', '-1.28%', 0.62, 'bad'], ['科技', 82, '30%', '-1.18%', 0.56, 'bad'], ['消费零售', 10, '40%', '-1.18%', 0.50, 'bad'], ['交运物流', 60, '27%', '-1.41%', 0.49, 'bad'], ['医药', 64, '16%', '-1.83%', 0.40, 'bad'], ['白酒食品', 62, '27%', '-1.94%', 0.33, 'bad'], ['地产建材', 39, '26%', '-2.48%', 0.24, 'bad']];
const indRows = inds.map(([n, cnt, wr, mean, pf, tag]) => `<tr><td class="name">${n}</td><td class="num">${cnt}</td><td class="num">${wr}</td><td class="num ${mean.startsWith('+') ? 'pos' : 'neg'}">${mean}</td>${pfCell(pf)}</tr>`).join('');

// ---- 表5：组合搜索 ----
const comboRows = COMBO.map((r) => {
  const train = r.train, test = r.test;
  const ok = test && test.pf != null && test.pf >= 1;
  return `<tr><td class="name">${r.name}</td>${cell(train)}${cell(test)}${cell(r.all)}<td class="num ${r.all?.eq > 0 ? 'pos' : 'neg'}">${r.all?.eq ?? '-'}%</td></tr>`;
}).join('');

// ---- 表6：退出扫描（验证段） ----
const exitRows = EXIT.map((r) => `<tr><td class="name">${r.label}</td>${cell(r.train)}${cell(r.test)}${cell(r.all)}</tr>`).join('');

// ---- 表7：周K ----
const weekRows = WEEKLY.map((r) => `<tr class="${r.label === '零轴上 20周/2.5ATR' ? 'row-hl' : ''}"><td class="name">${r.label}</td>${cell(r.train)}${cell(r.test)}${cell(r.all)}</tr>`).join('');
const weekYear = [['2022', 3, '0.99', '-0.12%'], ['2023', 14, '0.67', '-2.36%'], ['2024', 23, '3.38', '+8.91%'], ['2025', 27, '3.00', '+5.64%'], ['2026*', 6, '0.00', '-11.34%']];
const weekYearRows = weekYear.map(([y, n, pf, mean]) => `<tr><td class="name">${y}</td><td class="num">${n}</td>${pfCell(+pf)}<td class="num ${mean.startsWith('+') ? 'pos' : 'neg'}">${mean}</td></tr>`).join('');

// ---- 参数平原（发现段PF / 验证段PF，来自 pool_weekly.mjs plateau 重扫）----
const plateau = [
  ['15周', '1.21 / 0.88', '1.45 / 1.14', '1.70 / 1.10'],
  ['18周', '1.19 / 0.79', '1.65 / 1.28', '1.69 / 1.18'],
  ['20周', '1.28 / 0.77', '1.71 / 1.68', '1.73 / 1.55'],
  ['22周', '1.32 / 0.81', '1.58 / 1.64', '1.73 / 1.70'],
  ['25周', '1.06 / 0.89', '1.39 / 1.71', '1.45 / 1.79'],
];
const plateauRows = plateau.map(([te, a, b, c]) => `<tr><td class="name">${te}</td><td class="num">${a}</td><td class="num ${b.startsWith('1.71') ? 'pos' : ''}">${b}</td><td class="num">${c}</td></tr>`).join('');

const trades26 = [['2026-01-12', '科大讯飞', '止损', '-15.65%'], ['2026-01-19', '紫光国微', '止损', '-18.32%'], ['2026-03-02', '中国神华', '止损', '-11.42%'], ['2026-03-23', '宁德时代', '时间退出', '-3.39%'], ['2026-03-30', '宇通客车', '止损', '-17.54%'], ['2026-05-18', '京东方A', '跳空止损', '-1.72%']];
const trades26Rows = trades26.map((t) => `<tr><td>${t[0]}</td><td class="name">${t[1]}</td><td>${t[2]}</td><td class="num neg">${t[3]}</td></tr>`).join('');

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>BS信号大样本验证报告（49股×5年）</title>
<style>
  :root{--bg:#0d1117;--card:#151b26;--card2:#1a2230;--bd:#242e40;--tx:#dbe2ee;--tx2:#8b95a8;--tx3:#5b6577;--red:#e05561;--grn:#35c98f;--blu:#4da3ff;--yel:#e8b04b}
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:var(--bg);color:var(--tx);font-family:"Segoe UI","Microsoft YaHei",sans-serif;line-height:1.6;padding:32px 20px}
  .wrap{max-width:1180px;margin:0 auto}
  h1{font-size:26px;font-weight:700;margin-bottom:6px}
  h1 em{font-style:normal;color:var(--red)}
  h1 em.g{color:var(--grn)}
  .meta{color:var(--tx2);font-size:13px;margin-bottom:28px}
  h2{font-size:19px;margin:40px 0 14px;padding-left:12px;border-left:3px solid var(--yel)}
  h2.g{border-left-color:var(--grn)}
  h2.r{border-left-color:var(--red)}
  h3{font-size:15px;margin:18px 0 8px;color:var(--tx)}
  p{font-size:14px;margin:8px 0}
  .sub{color:var(--tx2);font-size:13px}
  .card{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:20px;margin:14px 0}
  table{width:100%;border-collapse:collapse;font-size:12.5px;margin:10px 0}
  th{background:var(--card2);color:var(--tx2);font-weight:600;padding:8px 6px;text-align:center;border-bottom:1px solid var(--bd);white-space:nowrap}
  td{padding:7px 6px;border-bottom:1px solid #1c2433;text-align:center;white-space:nowrap}
  td.name{text-align:left}
  tr:hover td{background:#1a2332}
  .num{font-variant-numeric:tabular-nums}
  .pos{color:var(--grn)}.neg{color:var(--red)}.mid{color:var(--yel)}
  .pf-pos{color:var(--grn);font-weight:700}.pf-mid{color:var(--yel);font-weight:700}.pf-low{color:#d88f6b}.pf-neg{color:var(--red)}
  .row-hl td{background:rgba(53,201,143,.07)}
  .row-bad td{background:rgba(224,85,97,.06)}
  .verdict{display:flex;gap:12px;margin:12px 0;background:var(--card2);border:1px solid var(--bd);border-radius:8px;padding:14px 16px}
  .verdict .no{flex:none;width:26px;height:26px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px}
  .v-red .no{background:rgba(224,85,97,.15);color:var(--red)}
  .v-grn .no{background:rgba(53,201,143,.15);color:var(--grn)}
  .v-yel .no{background:rgba(232,176,75,.15);color:var(--yel)}
  .note{background:rgba(232,176,75,.07);border:1px solid rgba(232,176,75,.25);border-radius:8px;padding:12px 16px;font-size:13px;color:#d8c9a3;margin:12px 0}
  .good{background:rgba(53,201,143,.07);border:1px solid rgba(53,201,143,.25);border-radius:8px;padding:12px 16px;font-size:13px;color:#a8d8c2;margin:12px 0}
  .bad{background:rgba(224,85,97,.07);border:1px solid rgba(224,85,97,.25);border-radius:8px;padding:12px 16px;font-size:13px;color:#d8a8ac;margin:12px 0}
  .grids{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:12px}
  .grid-card{background:var(--card2);border:1px solid var(--bd);border-radius:8px;padding:14px}
  .grid-card h4{font-size:13px;margin-bottom:8px}
  .kpi-strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:14px 0}
  .kpi{background:var(--card2);border:1px solid var(--bd);border-radius:8px;padding:12px}
  .kpi .l{font-size:11px;color:var(--tx2)}
  .kpi .v{font-size:20px;font-weight:700;margin-top:2px}
  .scroll{max-height:480px;overflow:auto;border:1px solid var(--bd);border-radius:8px}
  .scroll table{margin:0}
  .scroll th{position:sticky;top:0;z-index:2}
  .disclaim{margin-top:44px;padding-top:18px;border-top:1px solid var(--bd);color:var(--tx3);font-size:12px}
</style>
</head>
<body>
<div class="wrap">

<h1>BS 信号大样本验证报告：<em>V3.3 被证伪</em> 与 <em class="g">周K 结构浮现</em></h1>
<div class="meta">
  报告日期：2026-08-26 · 样本：49 只 A 股（跨 11 行业）× 5 年（2021-08-01 ~ 2026-08-26，648 笔 B 交易） ·
  数据源：东方财富 + 腾讯行情接口（前复权日K，backtest/fetch_pool.mjs / fetch_pool_tx.mjs） ·
  引擎：backtest/pool_{v33,analysis,combo,exit,weekly}.mjs
</div>

<div class="card">
  <p><b>本报告回答的问题：</b>"还要提供什么数据来提高命中率？"——答案是先提供<b>更大的样本</b>。本报告把股票池从 9 只扩到 49 只、历史从 3 年拉到 5 年（含 2022 大熊市），用同一引擎复验全部历史结论。结果是一次彻底的证伪与一个新方向的浮现。</p>
  <div class="kpi-strip">
    <div class="kpi"><div class="l">V3.3 在 9 股样本</div><div class="v grn">PF 1.69</div></div>
    <div class="kpi"><div class="l">V3.3 在 49 股样本</div><div class="v red">PF 0.66</div></div>
    <div class="kpi"><div class="l">日频全部 18 种退出配置</div><div class="v red">验证段全 &lt;1</div></div>
    <div class="kpi"><div class="l">周K 零轴上 20周/2.5ATR</div><div class="v grn">PF 1.69</div></div>
    <div class="kpi"><div class="l">周K 结构发现/验证段</div><div class="v grn">1.71 / 1.68</div></div>
  </div>
</div>

<h2 class="r">一、证伪：V3.3 的"突破性改善"是股票选择偏差</h2>
<div class="card">
  <table>
    <thead><tr>${headSeg('策略 × 样本')}<tr>${headSub}</tr></thead>
    <tbody>${table1}</tbody>
  </table>
  <div class="bad"><b>V3.3 在 49 股上全面崩溃</b>：PF 1.69 → 0.66，复合 +20.1% → -52.3%。且不是时段问题——在与原样本完全相同的 A/B/C 时段，B 段 PF 0.56（原 1.47）、C 段 0.27（原 1.88）。唯一还有效的时段是 A 段（1.55 vs 原 1.92）。</div>
  <div class="verdict v-red"><div class="no">1</div><div><b>归因：原 9 股是"幸运样本"。</b>V3.2 规则在原 9 股 PF 0.85 vs 新增 40 股 0.64——原样本本身就偏强（当初按主观偏好挑选）。V3.3 过滤器恰好捕捉了原 9 股在 B/C 段的走势特征，属于对 79 笔样本的过拟合。</div></div>
  <table>
    <thead><tr><th>规则</th><th colspan="4">原 9 股（D+A+B+C 段）</th><th colspan="4">新增 40 股</th></tr>
    <tr><th></th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th></tr></thead>
    <tbody>${attrRows}</tbody>
  </table>
  <p class="sub">原 9 股上 V3.3 过滤仍带来改善（0.85→1.16），但新增 40 股上反而恶化（0.64→0.51）——过滤器学到的是"这 9 只股票的个性"，不是市场规律。</p>
</div>

<h2 class="r">二、证伪：9 股时代的因子结论大面积失效</h2>
<div class="card">
  <p class="sub">对 49 股 648 笔 V3.2 交易做单因子切分（满足组 vs 不满足组）。与 9 股时代（79 笔）的结论对照：</p>
  <table>
    <thead><tr><th>条件</th><th>满足组：笔数/胜率/期望/PF</th><th>不满足组</th></tr></thead>
    <tbody>${cutRows}</tbody>
  </table>
  <div class="verdict v-red"><div class="no">2</div><div><b>"距 20 日高"因子方向反转。</b>9 股时代：距高近的 PF 1.51 vs 远的 0.70（强正因子）；49 股上：0.60 vs 0.71（负因子）。V3.3 的核心条件在统计上不成立。</div></div>
  <div class="verdict v-yel"><div class="no">3</div><div><b>幸存的两条线索方向一致但幅度减半：</b>低量比（≤1.2：PF 0.85 vs 0.57）与零轴上金叉（0.81 vs 0.48）在两个样本上方向相同，可作为减亏过滤，但单独不足以转正。</div></div>
  <div class="verdict v-red"><div class="no">4</div><div><b>确认计分制方向反了。</b>确认分=3（趋势+超卖反弹+放量三确认齐全）PF 0.39 全场最差；确认分≤1 反而 PF 1.07。系统评分体系奖励的"完美信号"实际是追高信号——放量确认在其中贡献了负 alpha。</div></div>
  <h3>行业差异（V3.2 基线 648 笔）</h3>
  <div class="grids">
    <div class="grid-card"><h4>盈利行业</h4><table><thead><tr><th>行业</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th></tr></thead><tbody>${indRows.split('</tbody>')[0].split('<tbody>')[1]}</tbody></table></div>
    <div class="grid-card"><h4>亏损行业（续）</h4><table><thead><tr><th>行业</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th></tr></thead><tbody>（同表，见左）</tbody></table>
    <p class="sub">完整行业表：</p>
    <table><thead><tr><th>行业</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th></tr></thead><tbody>${indRows}</tbody></table></div>
  </div>
  <div class="note">行业因子幅度最大（能源公用 1.42 vs 地产建材 0.24），但按行业挑股票 = 又一层选择偏差，且行业周期会轮动。不作为正式规则，仅作风险提示：本信号系统在地产、白酒、医药板块上是系统性亏损源。</div>
</div>

<h2 class="r">三、证伪：日频短线结构无边际（穷尽搜索）</h2>
<div class="card">
  <h3>3.1 入场组合搜索（11 组合 × 发现/验证拆分）</h3>
  <table>
    <thead><tr><th rowspan="2">入场组合</th><th colspan="4">发现段 2021-11~2024-11</th><th colspan="4">验证段 2024-11~2026-08</th><th colspan="4">全期</th><th rowspan="2">复合</th></tr><tr>${'<th>笔数</th><th>胜率</th><th>期望</th><th>PF</th>'.repeat(3)}</tr></thead>
    <tbody>${comboRows}</tbody>
  </table>
  <div class="bad">发现段最佳组合"零轴上+量比≤1.2"（PF 1.35）在验证段跌至 0.53。11 个组合没有一个验证段 PF ≥ 1。含距高条件的组合验证段全部最差（0.14~0.43），再次确认该因子无效。</div>
  <h3>3.2 退出结构网格（18 配置：持仓 10/20/40 根 × 止损 1.5/2.5/3 ATR × 信号集）</h3>
  <div class="scroll"><table>
    <thead><tr><th rowspan="2">配置</th><th colspan="4">发现段</th><th colspan="4">验证段</th><th colspan="4">全期</th></tr><tr>${'<th>笔数</th><th>胜率</th><th>期望</th><th>PF</th>'.repeat(3)}</tr></thead>
    <tbody>${exitRows}</tbody>
  </table></div>
  <div class="bad">长持仓（40 根 ≈ 2 个月）也不救：全部信号 40根/3ATR 全期 PF 0.74。日频 MACD 金叉入场 + 任何 ATR 止损/时间退出组合，在 49 股 5 年样本上均无正期望。<b>日频层面的问题是信号本身，不是参数。</b></div>
</div>

<h2 class="g">四、重构方向：周K 中期动量结构</h2>
<div class="card">
  <p>将 49 股日K聚合为周K（255 周/股），运行同一信号引擎（MACD/KDJ/RSI/MA60/冷却分层全部沿用，仅 K 线周期变化）。<b>这是全场唯一发现段/验证段双稳定的配置族：</b></p>
  <table>
    <thead><tr><th rowspan="2">周K 配置</th><th colspan="4">发现段</th><th colspan="4">验证段</th><th colspan="4">全期</th></tr><tr>${'<th>笔数</th><th>胜率</th><th>期望</th><th>PF</th>'.repeat(3)}</tr></thead>
    <tbody>${weekRows}</tbody>
  </table>
  <div class="good"><b>零轴上金叉 + 20 周持仓 + 2.5 ATR 止损</b>：发现段 PF 1.71 / 验证段 1.68 / 全期 1.69（73 笔，期望 +3.50%/笔）。发现/验证一致性在全部实验中独一无二。</div>
  <h3>4.1 参数平原（发现段PF / 验证段PF）</h3>
  <table>
    <thead><tr><th>持仓 \ 止损</th><th>2.0 ATR</th><th>2.5 ATR</th><th>3.0 ATR</th></tr></thead>
    <tbody>${plateauRows}</tbody>
  </table>
  <p class="sub">2.5~3.0 ATR × 18~25 周构成参数平原（发现/验证双段 PF ≥ 1.10），核心区 20~22 周 × 2.5~3.0 ATR 双段 ≥ 1.55——20周/2.5ATR 非孤峰。平原的存在是"真实效应"的必要证据——与 9 股时代"距高 -1%"的尖峰阈值形成对比。注意 2.0 ATR 列验证段全部 &lt; 0.90：周线动量必须给足止损宽度，窄止损会在趋势中途被震出。</p>
  <h3>4.2 分年表现（20周/2.5ATR）</h3>
  <table>
    <thead><tr><th>年份</th><th>笔数</th><th>PF</th><th>期望</th></tr></thead>
    <tbody>${weekYearRows}</tbody>
  </table>
  <div class="verdict v-yel"><div class="no">5</div><div><b>两个必须正视的风险：</b>① 2023 年 PF 0.67、期望 -2.36%（熊市中零上金叉照样失败，中期动量并非全天候）；② 2026 年已平仓 6 笔全亏是<b>删失偏差</b>——4 月后入场的 20 周持仓在样本末端尚未平仓被剔除（另有 6 笔在持仓中未计入），留下的全是提前止损的交易。真实 2026 表现要等持仓走完才能判定，且样本内确实出现了 4 笔 -11%~-18% 的周线级止损（详见下表）。</div></div>
  <details><summary>2026 年已平仓 6 笔明细（全部亏损，删失样本）</summary>
    <table><thead><tr><th>入场信号周</th><th>股票</th><th>出场</th><th>收益</th></tr></thead><tbody>${trades26Rows}</tbody></table>
    <p class="sub">2026 年 1~3 月集中出现的科技/周期股零上金叉（科大讯飞、紫光国微、中国神华、宇通客车）全部触发 2.5ATR 周线止损。同期仍在持仓、未计入统计的 6 笔：美的集团 ×2（04-27 / 07-06 信号）、宇通客车（08-03）、洛阳钼业（08-03）、中国石油（08-10）、中国神华（08-17）。</p>
  </details>
</div>

<h2>五、结论与处置</h2>
<div class="card">
  <div class="verdict v-red"><div class="no">1</div><div><b>V3.3 入场质量过滤（距高≥-1% + 量比≤1.5）回退为"9 股样本特化规则"，从正式规则中移除。</b>其表观改善来自股票选择偏差，在大样本上使绩效恶化。V3.2 的混合退出结构保留（它只声称减亏，且 49 股上确实把 V3.1 的更差表现收窄）。</div></div>
  <div class="verdict v-red"><div class="no">2</div><div><b>日频 B 信号系统整体判定：无稳定正期望。</b>648 笔基线 PF 0.67；11 个入场组合、18 个退出配置的穷举搜索中，验证段无一达标。9 股样本上 V3.1→V3.3 的全部"进步"无法泛化。确认计分制的方向性问题（确认分越高越差）意味着系统设计假设需要推翻重来。</div></div>
  <div class="verdict v-grn"><div class="no">3</div><div><b>唯一存活的结构：周K 零轴上金叉 + 20~22 周持仓 + 2.5~3 ATR 止损。</b>中期动量在 A 股大盘股周频上存在，日频上不存在——这与 A 股散户主导的短期反转、机构主导的中期趋势特征一致。建议作为 V4.0 的设计基线。</div></div>
  <div class="verdict v-yel"><div class="no">4</div><div><b>下一步的数据需求（按优先级）：</b>① <b>更长历史</b>——把 49 股拉到 2010 年起（15 年、4+ 轮牛熊），周K 结构需要每段 3~5 年的完整周期验证，当前 5 年只有 2022 单一熊市样本；② <b>更广股票池</b>——加入中证 500 成分与行业 ETF（验证行业中性化后的动量）；③ 行业指数日K——量化"行业β过滤"能否解释行业间 PF 差异（1.42 vs 0.24）；④ 资金流数据暂缓——量比已捕捉大部分量能信息。</div></div>
</div>

<div class="disclaim">
  本报告为历史数据回测研究。49 只股票为按行业代表性主观挑选的大中盘样本，不代表全市场。所有交易含 0.1% 滑点与双边佣金（卖出含 0.05% 印花税）。
  周K 结果基于 5 年样本且 2026 年存在删失偏差，采用前必须以更长历史验证。本系统仅用于辅助观察与回测研究，不构成任何投资建议。
</div>

</div>
</body>
</html>
`;

const OUT = path.resolve('docs/BS信号大样本验证报告.html');
fs.writeFileSync(OUT, html);
console.log(`已生成: ${OUT} (${(html.length / 1024).toFixed(1)} KB)`);
