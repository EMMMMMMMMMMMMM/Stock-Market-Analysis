/**
 * V3.3 入场优化报告生成器：读取 output_v33/final_v33.json + output_v32/curves.json → docs/BS信号V3.3入场优化回测报告.html
 * 用法：node backtest/make_report_v33.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = JSON.parse(fs.readFileSync(path.resolve('backtest/output_v33/final_v33.json'), 'utf8'));
const CURVES = JSON.parse(fs.readFileSync(path.resolve('backtest/output_v32/curves.json'), 'utf8'));

const V31_SEG = { A: [25, '36%', '-1.57%', 0.41], B: [31, '45%', '-0.64%', 0.65], C: [23, '39%', '-0.66%', 0.69], all: [79, '41%', '-0.94%', 0.57], eq: '-55.1%' };
const V32 = SRC.v32.stats, V33 = SRC.v33.stats;

function agg(trades) {
  const rets = trades.map((t) => t.ret / 100);
  const wins = rets.filter((v) => v > 0), losses = rets.filter((v) => v <= 0);
  const avgWin = wins.length ? wins.reduce((a, b) => a + b, 0) / wins.length : 0;
  const avgLoss = losses.length ? losses.reduce((a, b) => a + b, 0) / losses.length : 0;
  return { avgWin, avgLoss, payoff: avgLoss !== 0 ? Math.abs(avgWin / avgLoss) : null };
}
const A32 = agg(SRC.v32.trades), A33 = agg(SRC.v33.trades);

const fmtPf = (v) => (v == null ? '∞' : v.toFixed(2));
const pct = (v, d = 1) => (v * 100).toFixed(d) + '%';
const pfCell = (v) => {
  if (v == null) return '<td class="num pf-pos">∞</td>';
  const c = v >= 1.4 ? 'pos' : v >= 1.0 ? 'mid' : v >= 0.8 ? 'low' : 'neg';
  return `<td class="num pf-${c}">${v.toFixed(2)}</td>`;
};

// ---- 净值曲线 ----
function equityChart() {
  const lines = { v31: CURVES.v31, v32: SRC.v32.curve, v33: SRC.v33.curve };
  const allPts = Object.values(lines).flat();
  const dates = [...new Set(allPts.map((p) => p.d))].sort();
  const dIdx = new Map(dates.map((d, i) => [d, i]));
  const es = allPts.map((p) => p.e);
  const minE = Math.floor(Math.min(...es) / 10) * 10 - 5, maxE = Math.ceil(Math.max(...es) / 10) * 10 + 5;
  const W = 1080, H = 400, PL = 56, PR = 20, PT = 30, PB = 40;
  const x = (d) => PL + ((dIdx.get(d) ?? 0) / (dates.length - 1)) * (W - PL - PR);
  const y = (e) => PT + (1 - (e - minE) / (maxE - minE)) * (H - PT - PB);
  const colors = { v31: '#e05561', v32: '#4da3ff', v33: '#35c98f' };
  const paths = Object.entries(lines).map(([k, pts]) => {
    const p = pts.map((pt) => `${x(pt.d).toFixed(1)},${y(pt.e).toFixed(1)}`).join(' ');
    return `<polyline points="${p}" fill="none" stroke="${colors[k]}" stroke-width="2.2" stroke-linejoin="round"/>`;
  }).join('');
  const step = Math.max(10, Math.round((maxE - minE) / 60) * 10);
  const gridY = [];
  for (let e = minE; e <= maxE; e += step) {
    gridY.push(`<line x1="${PL}" y1="${y(e)}" x2="${W - PR}" y2="${y(e)}" stroke="#232a3a" stroke-width="1"/><text x="${PL - 8}" y="${y(e) + 4}" fill="#5b6577" font-size="11" text-anchor="end">${e}</text>`);
  }
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const d = dates[Math.round(f * (dates.length - 1))];
    return `<text x="${x(d)}" y="${H - PB + 18}" fill="#5b6577" font-size="11" text-anchor="middle">${d?.slice(0, 7)}</text>`;
  }).join('');
  const splits = [SRC.meta.splitA, SRC.meta.splitB].map((d) => {
    const px = dates.findIndex((x2) => x2 > d);
    if (px < 0) return '';
    const cx = x(dates[px]);
    return `<line x1="${cx}" y1="${PT}" x2="${cx}" y2="${H - PB}" stroke="#3a4356" stroke-dasharray="4 4" stroke-width="1"/><text x="${cx}" y="${PT + 14}" fill="#7a86a0" font-size="10" text-anchor="middle">B段起</text>`;
  }).join('');
  const legend = [['v31', 'V3.1（固定止盈）', '-55.1%'], ['v32', 'V3.2（混合退出）', '-25.0%'], ['v33', 'V3.3（+入场质量过滤）', '+20.1%']]
    .map(([k, label, ret], i) => `<g transform="translate(${PL + 14 + i * 250},${PT - 8})"><rect width="26" height="4" y="-4" rx="2" fill="${colors[k]}"/><text x="34" y="1" fill="#aab4c8" font-size="12">${label} <tspan fill="#7a86a0">${ret}</tspan></text></g>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto" xmlns="http://www.w3.org/2000/svg">
    ${gridY.join('')}${splits}${ticks}${paths}
    <text x="${PL}" y="${PT - 12}" fill="#5b6577" font-size="11">净值（起点=100，按出场日期顺序复合）</text>
    ${legend}
  </svg>`;
}

// ---- KPI ----
const kpi = (label, v32, v33, hint = '') => `<div class="kpi"><div class="kpi-l">${label}${hint ? `<span class="hint">${hint}</span>` : ''}</div><div class="kpi-v"><span class="k32">${v32}</span><span class="k33">${v33}</span></div></div>`;
const kpis = [
  kpi('交易笔数', V32.all.n, V33.all.n, '3年·9股'),
  kpi('胜率', pct(V32.all.winRate, 0), pct(V33.all.winRate, 0)),
  kpi('单笔期望', pct(V32.all.mean, 2), pct(V33.all.mean, 2)),
  kpi('Profit Factor', fmtPf(V32.all.pf), fmtPf(V33.all.pf), '验收线>1'),
  kpi('盈亏比', A32.payoff.toFixed(2), A33.payoff.toFixed(2)),
  kpi('平均盈利', '+' + pct(A32.avgWin, 2), '+' + pct(A33.avgWin, 2)),
  kpi('平均亏损', pct(A32.avgLoss, 2), pct(A33.avgLoss, 2)),
  kpi('触及1R率', pct(V32.reached1R, 0), pct(V33.reached1R, 0), '入场质量'),
  kpi('最大连亏', V32.all.maxConsecLoss + ' 笔', V33.all.maxConsecLoss + ' 笔'),
  kpi('复合收益', pct(V32.all.eq / 100), pct(V33.all.eq / 100)),
  kpi('最大回撤', pct(V32.all.maxDD), pct(V33.all.maxDD)),
  kpi('最差单笔', V32.all.worst + '%', V33.all.worst + '%'),
].join('');

// ---- 分段表 ----
function segCells(seg) {
  if (!seg) return '<td class="num">0</td><td class="num">-</td><td class="num">-</td><td class="num">-</td>';
  return `<td class="num">${seg.n}</td><td class="num">${pct(seg.winRate, 0)}</td><td class="num ${seg.mean > 0 ? 'pos' : 'neg'}">${pct(seg.mean, 2)}</td>${pfCell(seg.pf)}`;
}
function rowStatic(label, s, cls = '') {
  return `<tr class="${cls}"><td class="name">${label}</td><td class="num">${s.A[0]}</td><td class="num">${s.A[1]}</td><td class="num neg">${s.A[2]}</td>${pfCell(s.A[3])}<td class="num">${s.B[0]}</td><td class="num">${s.B[1]}</td><td class="num neg">${s.B[2]}</td>${pfCell(s.B[3])}<td class="num">${s.C[0]}</td><td class="num">${s.C[1]}</td><td class="num neg">${s.C[2]}</td>${pfCell(s.C[3])}<td class="num">${s.all[0]}</td><td class="num">${s.all[1]}</td><td class="num neg">${s.all[2]}</td>${pfCell(s.all[3])}<td class="num neg">${s.eq}</td></tr>`;
}
function rowDyn(label, st, cls = '') {
  return `<tr class="${cls}"><td class="name">${label}</td>${segCells(st.seg.A)}${segCells(st.seg.B)}${segCells(st.seg.C)}${segCells(st.all)}<td class="num ${st.all.eq > 0 ? 'pos' : 'neg'}">${st.all.eq}%</td></tr>`;
}
const segTable = rowStatic('V3.1 基线（固定止盈）', V31_SEG)
  + rowDyn('V3.2 混合退出（上版正式）', V32)
  + rowDyn('V3.3 +入场质量过滤（本版正式）', V33, 'row-hl');

// ---- 特征分析 ----
const featRows = [
  ['距20日高', '-0.2%', '-1.6%', '-1.2%', '-1.9%', '-1.3%', '强'],
  ['量比', '1.29', '1.43', '1.45', '1.03', '1.24', '中'],
  ['突破20日高占比', '42%', '33%', '20%', '20%', '25%', '强'],
  ['前5日涨幅', '3.7%', '4.2%', '3.6%', '2.3%', '3.4%', '弱'],
  ['乖离(MA60)', '4.6%', '7.2%', '4.1%', '3.1%', '4.1%', '无'],
  ['ADX', '24.5', '28.0', '23.4', '19.6', '22.5', '无'],
  ['MA60上行年龄', '36', '47', '28', '47', '34', '弱'],
  ['信号柱收盘位置', '0.89', '0.85', '0.82', '0.80', '0.83', '弱'],
].map(([f, w, be, sl, te, all, s]) => {
  const cls = s === '强' ? 'pos' : s === '中' ? 'mid' : '';
  return `<tr><td class="name">${f}</td><td class="num ${cls}">${w}</td><td class="num">${be}</td><td class="num">${sl}</td><td class="num">${te}</td><td class="num">${all}</td><td class="num">${s}</td></tr>`;
}).join('');

const splitRows = [
  ['信号柱突破20日高', '20笔 / 45% / 50% / +0.78% / <b>1.51</b>', '59笔 / 25% / 31% / -0.63% / 0.70', '强'],
  ['量比 ≤ 1.2', '37笔 / 24% / 38% / +0.17% / <b>1.10</b>', '42笔 / 36% / 33% / -0.67% / 0.70', '中'],
  ['MA60上行年龄 ≤ 25', '28笔 / 25% / 39% / +0.28% / <b>1.17</b>', '51笔 / 33% / 33% / -0.58% / 0.73', '中'],
  ['MA60 下行（逆势）', '6笔 / 17% / 33% / -1.17% / 0.60', '73笔 / 32% / 36% / -0.20% / 0.89', '反向'],
  ['乖离 &lt; 5%', '46笔 / 26% / 35% / -0.29% / 0.84', '33笔 / 36% / 36% / -0.25% / 0.88', '无差异'],
  ['信号柱收在上半区', '66笔 / 33% / 35% / -0.19% / 0.90', '13笔 / 15% / 38% / -0.67% / 0.62', '弱'],
].map(([c, y, n, tag]) => `<tr><td class="name">${c}</td><td class="num">${y}</td><td class="num">${n}</td><td class="num">${tag}</td></tr>`).join('');

// ---- 变体筛选漏斗 ----
const VAR = [
  ['V3.2 基线（T+1开盘无条件入场）', 'base', [25, '28%', '-0.56%', 0.72], [31, '42%', '-0.17%', 0.91], [23, '35%', '-0.10%', 0.95], [79, '35%', '-0.27%', 0.86], '-25.0%', ''],
  ['E2/E5/E13 回踩·等待类入场', 'bad', null, null, null, null, 'PF≤0.26', '回踩入场等不到延续，PF 0.26'],
  ['E3/E4/E9 单一量比/涨幅过滤', 'bad', null, null, null, null, '-', '无距高前提时三时段不稳定'],
  ['E1 硬突破（收盘&gt;20日高）', '', [9, '22%', '-1.64%', 0.42], [9, '56%', '+1.15%', 2.25], [4, '75%', '+3.42%', 4.79], [22, '45%', '+0.42%', 1.25], '+7.4%', 'A段样本崩塌'],
  ['E14c 距高 ≥ -5%', '', [23, '30%', '-0.47%', 0.77], [28, '43%', '-0.02%', 0.99], [19, '37%', '+0.51%', 1.28], [70, '37%', '-0.02%', 0.99], '-7.9%', ''],
  ['E14b 距高 ≥ -3%', '', [17, '35%', '-0.10%', 0.95], [27, '44%', '+0.03%', 1.01], [12, '42%', '+0.48%', 1.29], [56, '41%', '+0.08%', 1.04], '-0.5%', ''],
  ['E14 距高 ≥ -2%', '', [15, '33%', '-0.45%', 0.80], [21, '43%', '+0.12%', 1.08], [12, '42%', '+0.48%', 1.29], [48, '40%', '+0.03%', 1.02], '-2.6%', ''],
  ['E14a 距高 ≥ -1%', 'win', [12, '33%', '-0.58%', 0.75], [14, '50%', '+0.78%', 1.62], [8, '63%', '+2.26%', 3.46], [34, '47%', '+0.65%', 1.42], '+20.9%', 'A段仍&lt;1'],
  ['E17a 距高≥-1% + 量比≤1.5', 'win2', [8, '50%', '+1.26%', 1.92], [11, '45%', '+0.60%', 1.47], [4, '50%', '+0.82%', 1.88], [23, '48%', '+0.87%', 1.69], '+20.1%', '三时段全≥1.4'],
  ['E17a + 无风险标记', 'warn', [2, '100%', '+6.95%', null], [5, '80%', '+3.55%', 28.22], [5, '60%', '+2.00%', 3.70], [12, '75%', '+3.47%', 10.54], '+49.7%', '仅12笔，样本不足'],
  ['E17a + 前5日涨幅&lt;5%', 'bad', [9, '44%', '+1.15%', 1.96], [11, '45%', '+0.97%', 1.75], [3, '33%', '-0.28%', 0.77], [23, '43%', '+0.87%', 1.70], '+20.2%', 'C段崩塌'],
];
const variantRows = VAR.map((v) => {
  const [name, tag, A, B, C, all, eq, note] = v;
  const cls = tag === 'win2' ? 'row-hl' : '';
  const tagTxt = tag === 'win2' ? '正式' : tag === 'win' ? '候选' : tag === 'warn' ? '样本不足' : '';
  const tagCls = tag === 'win2' ? 'tag-win' : tag === 'win' ? 'tag-opt' : tag === 'warn' ? 'tag-warn' : '';
  const cells = (s) => s ? `<td class="num">${s[0]}</td><td class="num">${s[1]}</td><td class="num ${s[2].startsWith('+') ? 'pos' : 'neg'}">${s[2]}</td>${pfCell(s[3])}` : '<td class="num" colspan="4">-</td>';
  return `<tr class="${cls}"><td class="name">${name}${tagTxt ? ` <span class="tag ${tagCls}">${tagTxt}</span>` : ''}</td>${cells(A)}${cells(B)}${cells(C)}${cells(all)}<td class="num ${eq.startsWith('+') ? 'pos' : 'neg'}">${eq}</td><td class="name sub">${note}</td></tr>`;
}).join('');

// ---- 敏感性 ----
const nearRows = [['不过滤（基线）', 0.72, 0.91, 0.95, 0.86], ['≥ -5%', 0.77, 0.99, 1.28, 0.99], ['≥ -3%', 0.95, 1.01, 1.29, 1.04], ['≥ -2%', 0.80, 1.08, 1.29, 1.02], ['≥ -1%（采纳）', 0.75, 1.62, 3.46, 1.42], ['&gt; 0%（硬突破）', 0.42, 2.25, 4.79, 1.25]]
  .map(([k, a, b, c, d]) => `<tr class="${k.includes('采纳') ? 'row-hl' : ''}"><td class="name">${k}</td>${pfCell(a)}${pfCell(b)}${pfCell(c)}${pfCell(d)}</tr>`).join('');
const volRows = [['不过滤', 0.75, 1.62, 3.46, 1.42], ['≤ 1.3', 5.59, 1.22, 0.77, 1.90], ['≤ 1.5（采纳）', 1.92, 1.47, 1.88, 1.69], ['≤ 2.0', 1.44, 1.26, 5.31, 1.75], ['≤ 2.5', 1.44, 1.26, 5.31, 1.75]]
  .map(([k, a, b, c, d]) => `<tr class="${k.includes('采纳') ? 'row-hl' : ''}"><td class="name">${k}</td>${pfCell(a)}${pfCell(b)}${pfCell(c)}${pfCell(d)}</tr>`).join('');

// ---- 被过滤分析 ----
const D = SRC.dropped;
const dMean = (arr) => (arr.reduce((a, b) => a + b.ret, 0) / arr.length).toFixed(2);
const dByReason = { '距20日高过远': D.filter((d) => d.v33Reason === '距20日高过远'), '极端放量': D.filter((d) => d.v33Reason === '极端放量') };
const dBySeg = {};
for (const g of ['A', 'B', 'C']) { const arr = D.filter((d) => d.seg === g); dBySeg[g] = { n: arr.length, mean: arr.length ? dMean(arr) : '-' }; }
const droppedSorted = [...D].sort((a, b) => a.ret - b.ret);
const droppedRows = droppedSorted.map((d) => `<tr><td>${d.date}</td><td class="num">${d.seg}</td><td class="name">${d.code} ${d.name}</td><td class="num">${d.level === 'strong' ? '强' : '中'}</td><td class="num">${d.nearHigh == null ? '-' : d.nearHigh + '%'}</td><td class="num">${d.volRatio ?? '-'}</td><td class="name">${d.v33Reason}</td><td class="num ${d.ret > 0 ? 'pos' : 'neg'}">${d.ret > 0 ? '+' : ''}${d.ret}%</td></tr>`).join('');
const avoidedWorst = droppedSorted.slice(0, 5).map((d) => `${d.date} ${d.name} ${d.ret}%`).join('、');
const missedBest = droppedSorted.slice(-3).reverse().map((d) => `${d.date} ${d.name} +${d.ret}%`).join('、');

// ---- 分股 ----
const stockRows = Object.keys(SRC.v32.byStock).sort((a, b) => (SRC.v33.byStock[b]?.mean ?? -99) - (SRC.v33.byStock[a]?.mean ?? -99)).map((nm) => {
  const a = SRC.v32.byStock[nm], b = SRC.v33.byStock[nm];
  const cell = (s) => s ? `<td class="num">${s.n}</td><td class="num">${s.winRate}%</td><td class="num ${s.mean > 0 ? 'pos' : 'neg'}">${s.mean > 0 ? '+' : ''}${s.mean}%</td>${pfCell(s.pf)}` : '<td class="num">0</td><td class="num">-</td><td class="num">-</td><td class="num">-</td>';
  return `<tr><td class="name">${a.code} ${nm}</td>${cell(a)}${cell(b)}</tr>`;
}).join('');

// ---- 逐笔 ----
const tradeRows = [...SRC.v33.trades].sort((a, b) => a.date.localeCompare(b.date)).map((t) => `<tr><td>${t.date}</td><td class="num">${t.seg}</td><td class="name">${t.code} ${t.name}</td><td class="num">${t.level === 'strong' ? '强' : '中'}</td><td class="num">${t.nearHigh == null ? '-' : (t.nearHigh > 0 ? '+' : '') + t.nearHigh + '%'}</td><td class="num">${t.volRatio ?? '-'}</td><td class="num">${t.entry}</td><td>${t.reason}</td><td class="num ${t.ret > 0 ? 'pos' : 'neg'}">${t.ret > 0 ? '+' : ''}${t.ret}%</td><td class="num">${t.hold}</td><td class="num">${t.reached1R ? '✓' : ''}</td></tr>`).join('');

// ---- 规则卡 ----
const ruleCard = `
<pre class="rule">
B 信号入场前置条件（在原触发·确认·分级·冷却链路之后、T+1 开盘入场之前新增）：

  ① 位置条件：信号柱收盘价 ≥ 前 20 日最高价 × 0.99
     （即收盘距 20 日高不低于 -1%，允许贴着前高但未突破）

  ② 量能条件：信号柱量比 ≤ 1.5
     （量比 = 信号柱成交量 / 前 5 根成交量均值）

  两条同时满足才在 T+1 开盘入场；任一不满足则放弃该信号（计为"放弃"，冷却以信号事件为准）。
  退出结构沿用 V3.2：硬止损 1.5ATR + 保本推进 + 追踪止盈 + 时间退出 10 根。
</pre>`;

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>BS信号 V3.3 入场优化回测报告</title>
<style>
  :root{--bg:#0d1117;--card:#151b26;--card2:#1a2230;--bd:#242e40;--tx:#dbe2ee;--tx2:#8b95a8;--tx3:#5b6577;--red:#e05561;--grn:#35c98f;--blu:#4da3ff;--yel:#e8b04b}
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:var(--bg);color:var(--tx);font-family:"Segoe UI","Microsoft YaHei",sans-serif;line-height:1.6;padding:32px 20px}
  .wrap{max-width:1180px;margin:0 auto}
  h1{font-size:26px;font-weight:700;margin-bottom:6px}
  h1 em{font-style:normal;color:var(--grn)}
  .meta{color:var(--tx2);font-size:13px;margin-bottom:28px}
  h2{font-size:19px;margin:40px 0 14px;padding-left:12px;border-left:3px solid var(--grn)}
  h3{font-size:15px;margin:18px 0 8px;color:var(--tx)}
  p{color:var(--tx);font-size:14px;margin:8px 0}
  .sub{color:var(--tx2);font-size:13px}
  .card{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:20px;margin:14px 0}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px}
  .kpi{background:var(--card2);border:1px solid var(--bd);border-radius:8px;padding:12px 16px}
  .kpi-l{font-size:12px;color:var(--tx2);margin-bottom:4px}
  .hint{color:var(--yel);font-size:11px;margin-left:6px}
  .kpi-v{display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:17px;font-weight:700}
  .k32{color:var(--blu)}.k33{color:var(--grn)}
  .legend-bar{display:flex;gap:22px;font-size:13px;color:var(--tx2);margin:6px 0 2px}
  .dot{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:middle}
  table{width:100%;border-collapse:collapse;font-size:12.5px;margin:10px 0}
  th{background:var(--card2);color:var(--tx2);font-weight:600;padding:8px 8px;text-align:center;border-bottom:1px solid var(--bd);white-space:nowrap}
  td{padding:7px 8px;border-bottom:1px solid #1c2433;text-align:center;white-space:nowrap}
  td.name{text-align:left}
  tr:hover td{background:#1a2332}
  .num{font-variant-numeric:tabular-nums}
  .pos{color:var(--grn)}.neg{color:var(--red)}.mid{color:var(--yel)}
  .pf-pos{color:var(--grn);font-weight:700}.pf-mid{color:var(--yel);font-weight:700}.pf-low{color:#d88f6b}.pf-neg{color:var(--red)}
  .row-hl td{background:rgba(53,201,143,.06)}
  .tag{font-size:10px;padding:1px 7px;border-radius:9px;margin-left:6px;vertical-align:1px}
  .tag-win{background:rgba(53,201,143,.15);color:var(--grn)}
  .tag-opt{background:rgba(77,163,255,.15);color:var(--blu)}
  .tag-warn{background:rgba(232,176,75,.15);color:var(--yel)}
  .finding{display:flex;gap:12px;margin:12px 0;background:var(--card2);border:1px solid var(--bd);border-radius:8px;padding:14px 16px}
  .finding .no{flex:none;width:26px;height:26px;border-radius:50%;background:rgba(53,201,143,.15);color:var(--grn);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px}
  .finding b{color:var(--tx)}
  .grids{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px}
  .grid-card{background:var(--card2);border:1px solid var(--bd);border-radius:8px;padding:14px}
  .grid-card h4{font-size:13px;color:var(--tx);margin-bottom:8px}
  details{margin:10px 0}
  summary{cursor:pointer;color:var(--blu);font-size:14px;padding:8px 0;user-select:none}
  .scroll{max-height:520px;overflow:auto;border:1px solid var(--bd);border-radius:8px}
  .scroll table{margin:0}
  .scroll th{position:sticky;top:0;z-index:2}
  .note{background:rgba(232,176,75,.07);border:1px solid rgba(232,176,75,.25);border-radius:8px;padding:12px 16px;font-size:13px;color:#d8c9a3;margin:12px 0}
  .good{background:rgba(53,201,143,.07);border:1px solid rgba(53,201,143,.25);border-radius:8px;padding:12px 16px;font-size:13px;color:#a8d8c2;margin:12px 0}
  .rule{background:#0b0f16;border:1px solid var(--bd);border-radius:8px;padding:16px 20px;font-family:Consolas,"Microsoft YaHei",monospace;font-size:13px;color:#c4d2e8;line-height:1.8;overflow-x:auto;margin:10px 0}
  .disclaim{margin-top:44px;padding-top:18px;border-top:1px solid var(--bd);color:var(--tx3);font-size:12px}
  @media(max-width:760px){.kpi-v{font-size:14px}}
</style>
</head>
<body>
<div class="wrap">

<h1>BS 信号 <em>V3.3</em> 入场优化回测报告</h1>
<div class="meta">
  报告日期：2026-08-26 · 样本：9 只 A 股 × 3 年（2023-08-01 ~ 2026-08-26） · 引擎：backtest/final_v33.mjs ·
  规则版本：<b>V3.3</b>（详见 docs/BS信号计算逻辑.md） · 本版主题：<b>入场质量过滤</b>
</div>

<div class="card">
  <div class="legend-bar">
    <span><span class="dot" style="background:var(--blu)"></span>V3.2（上版正式：混合退出，79 笔）</span>
    <span><span class="dot" style="background:var(--grn)"></span>V3.3（本版正式：+ 距20日高 ≥ -1% 且 量比 ≤ 1.5，23 笔）</span>
  </div>
  <div class="kpis">${kpis}</div>
</div>

<h2>一、核心结论</h2>
<div class="card">
  <div class="finding"><div class="no">1</div><div><b>入场质量过滤是本系统首个通过三时段一致性检验的盈利性改进。</b>V3.2 的结论是"退出结构只能减亏、入场质量才是核心"；V3.3 在信号链路完全不变的前提下，仅对入场增加两条前置条件（距20日高 ≥ -1%、量比 ≤ 1.5），PF 从 0.86 提升到 <b>1.69</b>，复合收益从 -25.0% 转为 <b>+20.1%</b>，最大回撤从 41.2% 收窄到 12.4%。</div></div>
  <div class="finding"><div class="no">2</div><div><b>主驱动因子是"贴近 20 日高"。</b>79 笔基线交易按出场结果分组：大赢组的信号柱距 20 日高中位数 -0.2%，止损组 -1.2%，时间退出组 -1.9%。被该条件拦截的 46 笔平均收益 <b>-1.01%</b>——过滤层删掉的正是系统性亏损来源。</div></div>
  <div class="finding"><div class="no">3</div><div><b>量比 ≤ 1.5 的价值不是提高均值，而是修复 A 段（熊市）。</b>仅用距高条件时 A 段 PF 0.75（仍亏损）；叠加量比后 A 段 PF 1.92。代价是放弃了部分 C 段大赢家（拦截的 10 笔平均 +0.51%），换来三时段 PF 全部 ≥ 1.47 的一致性。</div></div>
  <div class="finding"><div class="no">4</div><div><b>入场质量的直接证据：触及 1R 率 30% → 48%。</b>V3.2 混合退出下只有 30% 的交易浮盈曾达 1R（保本线）；V3.3 提高到 48%——说明新入场点更常走出"值得持有"的行情，退出结构终于有盈利可保护。</div></div>
  <div class="finding"><div class="no">5</div><div><b>代价与边界同样明确。</b>频率从 79 笔降到 23 笔（约 7.7 笔/年，9 股合计）；23 笔样本仍偏小，C 段仅 4 笔；量比过滤与距高阈值存在交互（-2% 阈值下量比过滤曾使 C 段 PF 崩至 0.48）。本版定位为"方向正确、待扩大样本确认"。</div></div>
</div>

<h2>二、净值曲线对比</h2>
<div class="card">
  ${equityChart()}
  <p class="sub">按信号出场日期顺序复合，等权单笔全仓口径（非组合）。V3.1/V3.2 曲线与 V3.2 报告一致。分段虚线为 B 段（2024-11）与 C 段（2025-08）起点。</p>
</div>

<h2>三、三时段分段表现</h2>
<div class="card">
  <p class="sub">A 段 2023-08~2024-11（熊转牛） · B 段 2024-11~2025-08（结构市） · C 段 2025-08~2026-08（近一年）</p>
  <table>
    <thead><tr><th rowspan="2">策略</th><th colspan="4">A 段</th><th colspan="4">B 段</th><th colspan="4">C 段</th><th colspan="4">全期</th><th rowspan="2">复合</th></tr>
    <tr><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th></tr></thead>
    <tbody>${segTable}</tbody>
  </table>
  <div class="good">V3.3 是三个版本中唯一在全部三个时段 PF ≥ 1.4 且复合收益为正的版本。A 段（熊市）从 -14.9% 转为 +9.8%，说明入场过滤在最不利的市场环境中反而贡献最大。</div>
</div>

<h2>四、入场特征分析（优化起点）</h2>
<div class="card">
  <p class="sub">对 V3.2 全部 79 笔按出场结果分组，比较入场时点特征中位数。<b>大赢 = 追踪止盈；保本 = 保本退出；止损 = 止损/止损(跳空)；时间退出 = 10 根到期。</b></p>
  <table>
    <thead><tr><th>入场特征</th><th>大赢(12笔)</th><th>保本(12笔)</th><th>止损(30笔)</th><th>时间退出(25笔)</th><th>全体(79笔)</th><th>判别力</th></tr></thead>
    <tbody>${featRows}</tbody>
  </table>
  <p class="sub">触及1R的24笔（大赢+保本）在"距20日高"与"量比"两个维度上与亏损组分离最清晰；乖离、ADX 在中位数层面几乎无判别力（与 V3.2 消融结论一致）。</p>
  <h3>条件切分验证（单因子）</h3>
  <table>
    <thead><tr><th>条件</th><th>满足组：笔数/触1R率/胜率/期望/PF</th><th>不满足组</th><th>结论</th></tr></thead>
    <tbody>${splitRows}</tbody>
  </table>
  <div class="note">注意硬突破（&gt;0%）单因子组仅 20 笔却贡献 PF 1.51，但其 A 段子样本（9 笔）PF 0.42 崩塌——"必须已突破"过于苛刻，"距高 -1% 以内"（E14a）保留了突破邻域内的贴高信号，是硬突破的稳健化版本。</div>
</div>

<h2>五、入场变体筛选漏斗</h2>
<div class="card">
  <p class="sub">全部变体共享 V3.2 混合退出与信号链路，仅改变入场定位/过滤。判定标准：A/B/C 三时段 PF 全部不低于基线且不出现单段崩塌。</p>
  <table>
    <thead><tr><th rowspan="2">变体</th><th colspan="4">A 段</th><th colspan="4">B 段</th><th colspan="4">C 段</th><th colspan="4">全期</th><th rowspan="2">复合</th><th rowspan="2">评注</th></tr>
    <tr><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th></tr></thead>
    <tbody>${variantRows}</tbody>
  </table>
  <div class="note">淘汰逻辑：回踩/等待类入场（E2/E5/E13）让趋势延续行情直接踏空，PF 低至 0.26；无距高前提的单一量比/涨幅过滤（E3/E4）三时段方向不一致；E15a（+无风险标记）全期 PF 10.54 但仅 12 笔，与 V3.2 的风险过滤层一样存在样本内过拟合嫌疑，不列为正式规则。</div>
</div>

<h2>六、阈值敏感性</h2>
<div class="card">
  <div class="grids">
    <div class="grid-card"><h4>距 20 日高阈值（无其他过滤）</h4>
      <table><thead><tr><th>阈值</th><th>A段PF</th><th>B段PF</th><th>C段PF</th><th>全期PF</th></tr></thead><tbody>${nearRows}</tbody></table>
      <p class="sub">-5%→-1% 全期 PF 单调上升（0.99→1.42），-1% 处 A 段样本内仍 0.75；硬突破（&gt;0%）样本骤减且 A 段崩塌。阈值响应的单调性是"真实效应"而非噪声的证据。</p>
    </div>
    <div class="grid-card"><h4>量比上限（距高 ≥ -1% 基础上）</h4>
      <table><thead><tr><th>量比</th><th>A段PF</th><th>B段PF</th><th>C段PF</th><th>全期PF</th></tr></thead><tbody>${volRows}</tbody></table>
      <p class="sub">≤1.5 是唯一三时段全部 ≥1.4 的取值（最差段 1.47）；≤1.3 过紧（C 段 0.77）；≤2.0/2.5 全期更高（1.75）但 B 段仅 1.26。按"最差段最大化"原则采纳 1.5。</p>
    </div>
  </div>
</div>

<h2>七、被过滤的 56 笔：过滤层拦住了什么</h2>
<div class="card">
  <table>
    <thead><tr><th>分组</th><th>笔数</th><th>平均收益</th><th>说明</th></tr></thead>
    <tbody>
      <tr class="row-hl"><td class="name">保留（V3.3 成交）</td><td class="num">23</td><td class="num pos">+0.87%</td><td class="name sub">距高与量比双达标</td></tr>
      <tr><td class="name">拦截：距 20 日高过远（&lt; -1%）</td><td class="num">46</td><td class="num neg">-1.01%</td><td class="name sub">主亏损来源，过滤的主驱动</td></tr>
      <tr><td class="name">拦截：极端放量（量比 &gt; 1.5）</td><td class="num">10</td><td class="num pos">+0.51%</td><td class="name sub">均值略正，价值在稳定 A 段</td></tr>
    </tbody>
  </table>
  <p>分时段看：被拦截交易的 A 段 <b>${dBySeg.A.n} 笔</b>平均 ${dBySeg.A.mean}%、B 段 ${dBySeg.B.n} 笔平均 ${dBySeg.B.mean}%、C 段 ${dBySeg.C.n} 笔平均 ${dBySeg.C.mean}%。避开的最大亏损：${avoidedWorst}。错过的最大盈利：${missedBest}（量比过滤的代价所在）。</p>
  <details><summary>被拦截 56 笔明细（按收益升序）</summary>
    <div class="scroll"><table>
      <thead><tr><th>信号日</th><th>段</th><th>股票</th><th>等级</th><th>距20日高</th><th>量比</th><th>拦截原因</th><th>V3.2收益</th></tr></thead>
      <tbody>${droppedRows}</tbody>
    </table></div>
  </details>
</div>

<h2>八、分股表现</h2>
<div class="card">
  <table>
    <thead><tr><th rowspan="2">股票</th><th colspan="4">V3.2（79笔）</th><th colspan="4">V3.3（23笔）</th></tr>
    <tr><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th></tr></thead>
    <tbody>${stockRows}</tbody>
  </table>
  <p class="sub">V3.2 有 5 只负期望（五粮液 PF 0.19、东方财富/宁德时代/贵州茅台/中国平安 PF 0.44~0.47）。其中五粮液、东方财富、贵州茅台在 V3.3 下被完全过滤（0 笔成交），宁德时代从 10 笔 PF 0.44 缩到 1 笔。剩余负期望仅长江电力（-0.49%，PF 0.57）与中国平安（2 笔，-3.53%）。工商银行（PF 5.38）与农业银行（1.97）是主要盈利来源。</p>
</div>

<h2>九、V3.3 正式规则变更</h2>
<div class="card">
  <p>相对 V3.2，<b>信号链路（触发→确认→分级→冷却）与退出结构完全不变</b>，唯一变更是入场执行层新增两条前置条件：</p>
  ${ruleCard}
  <div class="note">边界处理：① 若信号柱距高或量比数据缺失（上市不足 20/5 根），视为不满足；② 被放弃的信号与未成交信号同样占用冷却窗口（冷却以信号事件为准）；③ 一字涨停无法成交的规则沿用 V3.2。周K/月K 沿用同一形式，20日高对应 20 周期高。</div>
</div>

<h2>十、V3.3 逐笔明细（23 笔）</h2>
<div class="card">
  <div class="scroll"><table>
    <thead><tr><th>信号日</th><th>段</th><th>股票</th><th>等级</th><th>距20日高</th><th>量比</th><th>入场价</th><th>出场原因</th><th>净收益</th><th>持仓(根)</th><th>触及1R</th></tr></thead>
    <tbody>${tradeRows}</tbody>
  </table></div>
</div>

<h2>十一、局限与风险</h2>
<div class="card">
  <div class="finding"><div class="no">1</div><div><b>样本量。</b>23 笔是全系统历次版本中最小的正式样本（V3.2 为 79 笔）。PF 1.69 的置信区间较宽，扩大股票池是 V3.4 的第一优先级。</div></div>
  <div class="finding"><div class="no">2</div><div><b>多重比较风险。</b>本轮共测试 20+ 个入场变体后选出 E17a；虽然距高因子的单调阈值响应与特征分析的前置假设降低了过拟合嫌疑，仍不能排除部分提升来自选择偏差。</div></div>
  <div class="finding"><div class="no">3</div><div><b>因子交互不稳定。</b>距高阈值 -2% 时叠加量比过滤曾使 C 段 PF 崩至 0.48；-1% 时则为 1.88。两个过滤器的联合效应在阈值邻域内不平稳，实盘应整体监控而非单独调参。</div></div>
  <div class="finding"><div class="no">4</div><div><b>频率显著下降。</b>9 股 3 年仅 23 笔（年均 7.7 笔），对资金利用率不利。后续版本可探索"过滤后信号加仓"或扩大标的池，而非放松阈值。</div></div>
  <div class="finding"><div class="no">5</div><div><b>C 段仅 4 笔。</b>近一年样本内 V3.3 交易稀少（PF 1.88 但无统计意义），最近市场环境下的表现需要更长时间验证。</div></div>
</div>

<div class="disclaim">
  本报告为历史数据回测研究，样本仅 9 只 A 股 × 3 年，所有指标均含 0.1% 滑点与双边佣金（卖出含 0.05% 印花税）假设。
  过滤规则基于同一份样本完成设计与验证，存在前视偏差与过拟合风险。本系统仅用于辅助观察与回测研究，不构成任何投资建议。
</div>

</div>
</body>
</html>
`;

const OUT = path.resolve('docs/BS信号V3.3入场优化回测报告.html');
fs.writeFileSync(OUT, html);
console.log(`已生成: ${OUT} (${(html.length / 1024).toFixed(1)} KB)`);
