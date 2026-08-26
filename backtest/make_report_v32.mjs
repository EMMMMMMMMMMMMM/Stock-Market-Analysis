/**
 * V3.2 对比回测报告生成器：读取 output_v32 数据 → docs/BS信号V3.2对比回测报告.html
 * 用法：node backtest/make_report_v32.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = JSON.parse(fs.readFileSync(path.resolve('backtest/output_v32/final_compare.json'), 'utf8'));
const CURVES = JSON.parse(fs.readFileSync(path.resolve('backtest/output_v32/curves.json'), 'utf8'));

const fmtPct = (v, d = 1) => (v == null ? '-' : (v * 100).toFixed(d) + '%');
const fmtPf = (v) => (v == null ? '∞' : v.toFixed(2));
const wr = (s) => (s == null ? '-' : (s.winRate * 100).toFixed(0) + '%');

// ---- 净值曲线 SVG ----
function equityChart() {
  const W = 1080, H = 380, PL = 56, PR = 20, PT = 24, PB = 40;
  const allPts = Object.values(CURVES).flat();
  const dates = [...new Set(allPts.map((p) => p.d))].sort();
  const dIdx = new Map(dates.map((d, i) => [d, i]));
  const minE = 40, maxE = 125;
  const x = (d) => PL + ((dIdx.get(d) ?? 0) / (dates.length - 1)) * (W - PL - PR);
  const y = (e) => PT + (1 - (e - minE) / (maxE - minE)) * (H - PT - PB);
  const colors = { v31: '#e05561', v32: '#4da3ff', v32f: '#35c98f' };
  const lines = Object.entries(CURVES).map(([k, pts]) => {
    const p = pts.map((pt) => `${x(pt.d).toFixed(1)},${y(pt.e).toFixed(1)}`).join(' ');
    return `<polyline points="${p}" fill="none" stroke="${colors[k]}" stroke-width="2.2" stroke-linejoin="round"/>`;
  }).join('');
  const gridY = [40, 60, 80, 100, 120].map((e) =>
    `<line x1="${PL}" y1="${y(e)}" x2="${W - PR}" y2="${y(e)}" stroke="#232a3a" stroke-width="1"/><text x="${PL - 8}" y="${y(e) + 4}" fill="#5b6577" font-size="11" text-anchor="end">${e}</text>`
  ).join('');
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const i = Math.round(f * (dates.length - 1));
    const d = dates[i];
    return `<text x="${x(d)}" y="${H - PB + 18}" fill="#5b6577" font-size="11" text-anchor="middle">${d?.slice(0, 7)}</text>`;
  }).join('');
  const splitB = '2024-11-30', splitC = '2025-08-25';
  const splits = [splitB, splitC].map((d) => {
    const px = dates.findIndex((x2) => x2 > d);
    if (px < 0) return '';
    const cx = x(dates[px]);
    return `<line x1="${cx}" y1="${PT}" x2="${cx}" y2="${H - PB}" stroke="#3a4356" stroke-dasharray="4 4" stroke-width="1"/><text x="${cx}" y="${PT + 14}" fill="#7a86a0" font-size="10" text-anchor="middle">B段起</text>`;
  }).join('');
  const legend = [['v31', 'V3.1 基线（固定止盈）', '-55.1%'], ['v32', 'V3.2 混合退出', '-25.0%'], ['v32f', 'V3.2+可选过滤', '-5.0%']]
    .map(([k, label, ret], i) => `<g transform="translate(${PL + 14 + i * 230},${PT + 4})"><rect width="26" height="4" y="-4" rx="2" fill="${colors[k]}"/><text x="34" y="1" fill="#aab4c8" font-size="12">${label} <tspan fill="#7a86a0">${ret}</tspan></text></g>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto" xmlns="http://www.w3.org/2000/svg">
    <rect x="${PL}" y="${PT}" width="${W - PL - PR}" height="${H - PT - PB}" fill="none"/>
    ${gridY}${splits}${ticks}${lines}
    <text x="${PL}" y="${PT - 8}" fill="#5b6577" font-size="11">净值（起点=100，按信号日期顺序复合）</text>
    ${legend}
  </svg>`;
}

// ---- 退出原因分布 ----
const exitDist = (() => {
  const reasons = ['止损', '止损(跳空)', '时间退出', '止盈', '止盈(跳空)', '保本退出', '保护性退出(跳空)', '追踪止盈'];
  const cnt = { v31: {}, v32: {} };
  for (const t of SRC.v31.flatMap((s) => s.trades)) cnt.v31[t.reason] = (cnt.v31[t.reason] || 0) + 1;
  for (const t of SRC.v32.flatMap((s) => s.trades)) cnt.v32[t.reason] = (cnt.v32[t.reason] || 0) + 1;
  const rows = reasons.filter((r) => cnt.v31[r] || cnt.v32[r]).map((r) => ({ r, a: cnt.v31[r] || 0, b: cnt.v32[r] || 0 }));
  const maxN = Math.max(...rows.flatMap((x) => [x.a, x.b]));
  return { rows, maxN };
})();

function exitChart() {
  const rows = exitDist.rows;
  const W = 1080, RH = 34, PL = 130, PB = 26, PT = 8;
  const H = PT + rows.length * RH + PB;
  const bw = 280;
  const colors = { v31: '#e05561', v32: '#4da3ff' };
  const bars = rows.map((x, i) => {
    const yy = PT + i * RH;
    const wa = x.a / exitDist.maxN * bw, wb = x.b / exitDist.maxN * bw;
    return `<text x="${PL - 10}" y="${yy + 17}" fill="#aab4c8" font-size="12" text-anchor="end">${x.r}</text>
      <rect x="${PL}" y="${yy + 5}" width="${wa}" height="9" rx="2" fill="${colors.v31}"/><text x="${PL + wa + 6}" y="${yy + 14}" fill="#e05561" font-size="11">${x.a || ''}</text>
      <rect x="${PL + bw + 130}" y="${yy + 5}" width="${wb}" height="9" rx="2" fill="${colors.v32}"/><text x="${PL + bw + 130 + wb + 6}" y="${yy + 14}" fill="#4da3ff" font-size="11">${x.b || ''}</text>`;
  }).join('');
  return `<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto" xmlns="http://www.w3.org/2000/svg">
    <text x="${PL}" y="${PT + 2}" fill="#e05561" font-size="12">V3.1（79笔）</text><text x="${PL + bw + 130}" y="${PT + 2}" fill="#4da3ff" font-size="12">V3.2（79笔）</text>
    ${bars}</svg>`;
}

// ---- 消融变体表 ----
const VARIANTS = [
  { name: 'V3.1 基线（固定止盈2ATR）', A: ['25', '36%', '-1.57%', 0.41], B: ['31', '45%', '-0.64%', 0.65], C: ['23', '39%', '-0.66%', 0.69], all: ['79', '41%', '-0.94%', 0.57, '-55.1%'], tag: 'base' },
  { name: 'V3.2a 仅退出结构（正式）', A: ['25', '28%', '-0.56%', 0.72], B: ['31', '42%', '-0.17%', 0.91], C: ['23', '35%', '-0.10%', 0.95], all: ['79', '35%', '-0.27%', 0.86, '-25.0%'], tag: 'win' },
  { name: 'V3.2b 退出+MACD反向退出', A: ['26', '19%', '-1.24%', 0.42], B: ['31', '39%', '-0.09%', 0.95], C: ['23', '35%', '+0.34%', 1.20], all: ['80', '31%', '-0.34%', 0.81, '-28.4%'], tag: '' },
  { name: 'V3.2c 退出+时间退出15根', A: ['24', '29%', '-0.83%', 0.63], B: ['31', '35%', '-0.52%', 0.72], C: ['23', '35%', '+0.05%', 1.02], all: ['78', '33%', '-0.45%', 0.79, '-34.4%'], tag: '' },
  { name: 'V3.2d 退出+ADX/乖离过滤（可选）', A: ['10', '40%', '+1.04%', 1.84], B: ['18', '50%', '+0.25%', 1.14], C: ['18', '28%', '-0.88%', 0.62], all: ['46', '39%', '-0.02%', 0.99, '-5.0%'], tag: 'opt' },
  { name: 'V3.2e 退出+止损2.0ATR', A: ['25', '28%', '-1.09%', 0.57], B: ['30', '47%', '+0.03%', 1.01], C: ['23', '35%', '-0.56%', 0.78], all: ['78', '37%', '-0.51%', 0.78, '-38.5%'], tag: '' },
  { name: 'V3.2f 全家桶', A: ['10', '30%', '+0.17%', 1.12], B: ['18', '44%', '+0.00%', 1.00], C: ['18', '28%', '-0.53%', 0.73], all: ['46', '35%', '-0.17%', 0.91, '-11.0%'], tag: '' },
  { name: 'V3.2g 零下金叉不交易', A: ['21', '33%', '-0.11%', 0.94], B: ['24', '42%', '+0.07%', 1.04], C: ['7', '29%', '-0.74%', 0.69], all: ['52', '37%', '-0.11%', 0.94, '-9.7%'], tag: '' },
  { name: 'V3.2h 零上+过滤', A: ['7', '57%', '+2.82%', 7.40], B: ['11', '55%', '+1.04%', 1.72], C: ['4', '0%', '-3.05%', 0.00], all: ['22', '45%', '+0.86%', 1.61, '+18.5%'], tag: 'warn' },
  { name: 'V3.2i 确认分≥2过滤', A: ['16', '6%', '-2.66%', 0.08], B: ['21', '43%', '-0.43%', 0.80], C: ['19', '42%', '+0.48%', 1.24], all: ['56', '32%', '-0.76%', 0.67, '-38.0%'], tag: 'bad' },
  { name: 'V3.2j 零上+确认分2', A: ['12', '8%', '-2.58%', 0.11], B: ['14', '43%', '-0.14%', 0.93], C: ['3', '67%', '+2.11%', 2.19], all: ['29', '31%', '-0.92%', 0.61, '-25.4%'], tag: 'bad' },
];

function pfCell(v, cls = '') {
  const c = v >= 1.0 ? 'pos' : v >= 0.8 ? 'mid' : 'neg';
  return `<td class="num pf-${c}">${v.toFixed(2)}</td>`;
}
function segCells(seg) {
  return `<td class="num">${seg[0]}</td><td class="num">${seg[1]}</td><td class="num">${seg[2]}</td>${pfCell(seg[3])}`;
}

const variantsHtml = VARIANTS.map((v) => {
  const tagCls = v.tag === 'win' ? 'tag-win' : v.tag === 'opt' ? 'tag-opt' : v.tag === 'bad' ? 'tag-bad' : v.tag === 'warn' ? 'tag-warn' : '';
  const tagTxt = v.tag === 'win' ? '正式' : v.tag === 'opt' ? '可选' : v.tag === 'bad' ? '否决' : v.tag === 'warn' ? '样本不足' : '';
  return `<tr class="${v.tag === 'win' ? 'row-hl' : ''}"><td class="name">${v.name}${tagTxt ? ` <span class="tag ${tagCls}">${tagTxt}</span>` : ''}</td>${segCells(v.A)}${segCells(v.B)}${segCells(v.C)}${segCells(v.all)}<td class="num">${v.all[4]}</td></tr>`;
}).join('');

// ---- 分股表 ----
const stocks = SRC.v32.map((s, i) => {
  const s31 = SRC.v31[i], s32f = SRC.v32f[i];
  const cell = (st, eq) => st == null ? '<td class="num">-</td><td class="num">-</td><td class="num">-</td>' :
    `<td class="num">${st.n}</td><td class="num">${(st.winRate * 100).toFixed(0)}%</td><td class="num ${(st.mean > 0 ? 'pos' : 'neg')}">${(st.mean * 100).toFixed(2)}%</td>`;
  return `<tr><td class="name">${s.code} ${s.name}</td>${cell(s31.tradeStats)}${cell(s.tradeStats)}${cell(s32f.tradeStats)}<td class="num ${(s.buyHold > 0 ? 'pos' : 'neg')}">${fmtPct(s.buyHold)}</td></tr>`;
}).join('');

// ---- 风险标记 ----
const flagRows = [
  ['趋势末端（ADX≥25）', 20, '30%', '-0.39%', 0.80],
  ['乖离超涨（≥10%）', 3, '0%', '-4.59%', 0.00],
  ['趋势末端+乖离超涨', 11, '36%', '-0.50%', 0.76],
  ['无标记', 45, '40%', '+0.12%', 1.07],
].map(([n, cnt, w2, m, pf]) =>
  `<tr class="${pf >= 1 ? 'row-hl' : ''}"><td class="name">${n}</td><td class="num">${cnt}</td><td class="num">${w2}</td><td class="num ${(m.startsWith('+') ? 'pos' : 'neg')}">${m}</td>${pfCell(pf)}</tr>`
).join('');

// ---- 参数敏感性 ----
const gridRows = {
  adxMax: [['20', 1.34, 0.64], ['25', 1.08, 0.52], ['30', 1.01, 0.75], ['不过滤', 0.82, 0.80]],
  biasMax: [['8%', 1.07, 0.65], ['10%', 1.09, 0.65], ['15%', 1.07, 0.70], ['不过滤', 1.00, 0.70]],
  stopHigh: [['1.5 ATR', 1.10, 0.76], ['2.0 ATR', 1.01, 0.66], ['2.5 ATR', 1.05, 0.64], ['3.0 ATR', 1.09, 0.65]],
  timeExit: [['10 根', 1.28, 0.70], ['15 根', 0.85, 0.66]],
};
const gridHtml = Object.entries(gridRows).map(([dim, rows]) => {
  const label = { adxMax: 'ADX 过滤上限', biasMax: '乖离过滤上限', stopHigh: '止损距离', timeExit: '时间退出' }[dim];
  return `<div class="grid-card"><h4>${label}</h4><table><thead><tr><th>取值</th><th>训练段 PF (A+B)</th><th>验证段 PF (C)</th></tr></thead><tbody>${rows.map(([v, a, b]) =>
    `<tr><td class="num">${v}</td>${pfCell(a)}${pfCell(b)}</tr>`).join('')}</tbody></table></div>`;
}).join('');

// ---- 分级质量 ----
const levelRows = [
  ['强 B（零上金叉+ADX≥20+确认≥2）', 27, '33%', '-0.64%', 0.70],
  ['中 B', 52, '37%', '-0.08%', 0.96],
].map(([n, cnt, w2, m, pf]) =>
  `<tr><td class="name">${n}</td><td class="num">${cnt}</td><td class="num">${w2}</td><td class="num ${(m.startsWith('+') ? 'pos' : 'neg')}">${m}</td>${pfCell(pf)}</tr>`
).join('');

// ---- 交易明细（V3.2） ----
const tradeRows = SRC.v32.flatMap((s) => s.trades).sort((a, b) => a.entryDate.localeCompare(b.entryDate)).map((t) => {
  const cls = t.netReturn > 0 ? 'pos' : 'neg';
  return `<tr><td>${t.date}</td><td class="name">${t.code} ${t.name ?? ''}</td><td>${t.level === 'strong' ? '强' : '中'}</td><td class="num">${t.confirm}</td><td class="num">${t.zeroSide ?? ''}</td><td class="num">${t.adx != null ? t.adx.toFixed(0) : '-'}</td><td class="num">${t.bias != null ? (t.bias * 100).toFixed(0) + '%' : '-'}</td><td class="num">${t.entryPrice}</td><td class="num">${t.stopInit}</td><td>${t.exitDate}</td><td class="num">${t.exitPrice}</td><td>${t.reason}</td><td class="num ${cls}">${(t.netReturn * 100).toFixed(2)}%</td><td class="num">${t.holdBars}</td><td class="num">${(t.mfe * 100).toFixed(1)}%</td><td class="num">${(t.mae * 100).toFixed(1)}%</td><td class="num">${t.seg ?? ''}</td></tr>`;
}).join('');

// ---- KPI 汇总 ----
const P = SRC.pooled;
const kpi = (label, v31, v32, v32f, hint) => `<div class="kpi"><div class="kpi-l">${label}${hint ? `<span class="hint">${hint}</span>` : ''}</div><div class="kpi-v"><span class="k31">${v31}</span><span class="k32">${v32}</span><span class="k32f">${v32f}</span></div></div>`;
const kpis = [
  kpi('交易笔数', P.v31.all.n, P.v32.all.n, P.v32f.all.n),
  kpi('胜率', wr(P.v31.all), wr(P.v32.all), wr(P.v32f.all)),
  kpi('单笔期望', (P.v31.all.mean * 100).toFixed(2) + '%', (P.v32.all.mean * 100).toFixed(2) + '%', (P.v32f.all.mean * 100).toFixed(2) + '%'),
  kpi('盈亏比', P.v31.all.payoff.toFixed(2), P.v32.all.payoff.toFixed(2), P.v32f.all.payoff.toFixed(2)),
  kpi('Profit Factor', fmtPf(P.v31.all.pf), fmtPf(P.v32.all.pf), fmtPf(P.v32f.all.pf), '验收线>1'),
  kpi('平均盈利', '+' + (P.v31.all.avgWin * 100).toFixed(2) + '%', '+' + (P.v32.all.avgWin * 100).toFixed(2) + '%', '+' + (P.v32f.all.avgWin * 100).toFixed(2) + '%'),
  kpi('平均亏损', (P.v31.all.avgLoss * 100).toFixed(2) + '%', (P.v32.all.avgLoss * 100).toFixed(2) + '%', (P.v32f.all.avgLoss * 100).toFixed(2) + '%'),
  kpi('最大连亏', P.v31.all.maxConsecLoss + ' 笔', P.v32.all.maxConsecLoss + ' 笔', P.v32f.all.maxConsecLoss + ' 笔'),
  kpi('复合收益', (P.v31.eq.total * 100).toFixed(1) + '%', (P.v32.eq.total * 100).toFixed(1) + '%', (P.v32f.eq.total * 100).toFixed(1) + '%'),
  kpi('最大回撤', (P.v31.eq.mdd * 100).toFixed(1) + '%', (P.v32.eq.mdd * 100).toFixed(1) + '%', (P.v32f.eq.mdd * 100).toFixed(1) + '%'),
].join('');

// 分段汇总
const segRow = (label, k) => `<tr><td class="name">${label}</td>${segCells([P[k].A.n, wr(P[k].A), (P[k].A.mean * 100).toFixed(2) + '%', P[k].A.pf])}${segCells([P[k].B.n, wr(P[k].B), (P[k].B.mean * 100).toFixed(2) + '%', P[k].B.pf])}${segCells([P[k].C.n, wr(P[k].C), (P[k].C.mean * 100).toFixed(2) + '%', P[k].C.pf])}${segCells([P[k].all.n, wr(P[k].all), (P[k].all.mean * 100).toFixed(2) + '%', P[k].all.pf])}<td class="num">${(P[k].eq.total * 100).toFixed(1)}%</td></tr>`;
const segTable = segRow('V3.1 基线', 'v31') + segRow('V3.2 混合退出', 'v32') + segRow('V3.2+可选过滤', 'v32f');

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>BS信号 V3.2 对比回测报告</title>
<style>
  :root{--bg:#0d1117;--card:#151b26;--card2:#1a2230;--bd:#242e40;--tx:#dbe2ee;--tx2:#8b95a8;--tx3:#5b6577;--red:#e05561;--grn:#35c98f;--blu:#4da3ff;--yel:#e8b04b}
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:var(--bg);color:var(--tx);font-family:"Segoe UI","Microsoft YaHei",sans-serif;line-height:1.6;padding:32px 20px}
  .wrap{max-width:1180px;margin:0 auto}
  h1{font-size:26px;font-weight:700;margin-bottom:6px}
  h1 em{font-style:normal;color:var(--blu)}
  .meta{color:var(--tx2);font-size:13px;margin-bottom:28px}
  h2{font-size:19px;margin:40px 0 14px;padding-left:12px;border-left:3px solid var(--blu)}
  h3{font-size:15px;margin:18px 0 8px;color:var(--tx)}
  p{color:var(--tx);font-size:14px;margin:8px 0}
  .sub{color:var(--tx2);font-size:13px}
  .card{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:20px;margin:14px 0}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:10px}
  .kpi{background:var(--card2);border:1px solid var(--bd);border-radius:8px;padding:12px 16px}
  .kpi-l{font-size:12px;color:var(--tx2);margin-bottom:4px}
  .hint{color:var(--yel);font-size:11px;margin-left:6px}
  .kpi-v{display:grid;grid-template-columns:1fr 1fr 1fr;gap:6px;font-size:17px;font-weight:700}
  .k31{color:var(--red)}.k32{color:var(--blu)}.k32f{color:var(--grn)}
  .legend-bar{display:flex;gap:22px;font-size:13px;color:var(--tx2);margin:6px 0 2px}
  .dot{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:middle}
  table{width:100%;border-collapse:collapse;font-size:12.5px;margin:10px 0}
  th{background:var(--card2);color:var(--tx2);font-weight:600;padding:8px 8px;text-align:center;border-bottom:1px solid var(--bd);white-space:nowrap}
  td{padding:7px 8px;border-bottom:1px solid #1c2433;text-align:center;white-space:nowrap}
  td.name{text-align:left}
  tr:hover td{background:#1a2332}
  .num{font-variant-numeric:tabular-nums}
  .pos{color:var(--grn)}.neg{color:var(--red)}
  .pf-pos{color:var(--grn);font-weight:700}.pf-mid{color:var(--yel)}.pf-neg{color:var(--red)}
  .row-hl td{background:rgba(53,201,143,.06)}
  .tag{font-size:10px;padding:1px 7px;border-radius:9px;margin-left:6px;vertical-align:1px}
  .tag-win{background:rgba(53,201,143,.15);color:var(--grn)}
  .tag-opt{background:rgba(77,163,255,.15);color:var(--blu)}
  .tag-bad{background:rgba(224,85,97,.15);color:var(--red)}
  .tag-warn{background:rgba(232,176,75,.15);color:var(--yel)}
  .grids{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
  .grid-card{background:var(--card2);border:1px solid var(--bd);border-radius:8px;padding:14px}
  .grid-card h4{font-size:13px;color:var(--tx);margin-bottom:8px}
  .finding{display:flex;gap:12px;margin:12px 0;background:var(--card2);border:1px solid var(--bd);border-radius:8px;padding:14px 16px}
  .finding .no{flex:none;width:26px;height:26px;border-radius:50%;background:rgba(77,163,255,.15);color:var(--blu);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px}
  .finding b{color:var(--tx)}
  details{margin:10px 0}
  summary{cursor:pointer;color:var(--blu);font-size:14px;padding:8px 0;user-select:none}
  .scroll{max-height:560px;overflow:auto;border:1px solid var(--bd);border-radius:8px}
  .scroll table{margin:0}
  .scroll th{position:sticky;top:0;z-index:2}
  .note{background:rgba(232,176,75,.07);border:1px solid rgba(232,176,75,.25);border-radius:8px;padding:12px 16px;font-size:13px;color:#d8c9a3;margin:12px 0}
  .disclaim{margin-top:44px;padding-top:18px;border-top:1px solid var(--bd);color:var(--tx3);font-size:12px}
  @media(max-width:760px){.kpi-v{font-size:14px}}
</style>
</head>
<body>
<div class="wrap">

<h1>BS 信号 <em>V3.2</em> 对比回测报告</h1>
<div class="meta">
  报告日期：2026-08-26 · 样本：9 只 A 股 × 3 年（2023-08-01 ~ 2026-08-26，各 745 根日K） · B 方向交易 79 笔 ·
  规则版本：<b>V3.2</b>（详见 docs/BS信号计算逻辑.md） · 引擎：backtest/final_v32.mjs
</div>

<div class="card">
  <div class="legend-bar">
    <span><span class="dot" style="background:var(--red)"></span>V3.1 基线（固定止盈 2ATR + 硬止损 1.5ATR）</span>
    <span><span class="dot" style="background:var(--blu)"></span>V3.2 正式（混合退出：硬止损 + 保本推进 + 追踪止盈 + 时间退出）</span>
    <span><span class="dot" style="background:var(--grn)"></span>V3.2 + 可选过滤（ADX&lt;25 且 乖离&lt;10%）</span>
  </div>
  <div class="kpis">${kpis}</div>
</div>

<h2>一、核心结论</h2>
<div class="card">
  <div class="finding"><div class="no">1</div><div><b>退出结构是本轮唯一被证实的改进，三个时段方向全部一致。</b>信号链路（触发、确认、分级、冷却）保持 V3.1 原样。混合退出把 PF 从 0.57 提升到 0.86，复合亏损从 -55.1% 收窄到 -25.0%，代价是胜率从 41% 降到 35%。</div></div>
  <div class="finding"><div class="no">2</div><div><b>胜率与盈亏比在本信号源下呈反向关系，"提高胜率"不能靠退出端实现。</b>保本推进把 9 笔浮盈交易转为保本/微亏出场（平均 -0.65%）；追踪止盈用 12 笔大盈利（平均 +4.75%）替代 30 笔小止盈（平均 +3.22%）。盈亏比 0.83 → 1.57。</div></div>
  <div class="finding"><div class="no">3</div><div><b>风险过滤层（ADX/乖离）只在样本内有效，样本外失效，故仅列为可选档。</b>A/B 段过滤后 PF 1.84/1.14，但 C 段（近一年）掉到 0.62——网格搜索显示"不过滤"的验证段 PF（0.80）反而高于任何过滤强度。典型的样本内过拟合特征。</div></div>
  <div class="finding"><div class="no">4</div><div><b>强 B 质量倒挂中 B（PF 0.70 vs 0.96）。</b>强 B 要求 ADX≥20 的零上金叉，实际追入了更多趋势中后段；这是 V3.3 分级重构的直接动机。</div></div>
  <div class="finding"><div class="no">5</div><div><b>没有任何档位达到 PF&gt;1 的验收线。</b>全期最优的 V3.2+可选过滤 PF 0.99、复合 -5.0%，只是把亏损压到接近盈亏平衡。时间退出占比 32%（25/79）是最大的改进空间。</div></div>
</div>

<h2>二、净值曲线对比</h2>
<div class="card">
  ${equityChart()}
  <p class="sub">按信号出场日期顺序复合，等权单笔全仓口径（非组合）。分段线为 B 段（2024-11）与 C 段（2025-08）起点。</p>
</div>

<h2>三、三时段分段表现</h2>
<div class="card">
  <p class="sub">A 段 2023-08~2024-11（熊转牛） · B 段 2024-11~2025-08（结构市） · C 段 2025-08~2026-08（近一年，即 V3.1 报告的评估段）</p>
  <table>
    <thead><tr><th rowspan="2">策略</th><th colspan="4">A 段</th><th colspan="4">B 段</th><th colspan="4">C 段</th><th colspan="4">全期</th><th rowspan="2">复合</th></tr>
    <tr><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th></tr></thead>
    <tbody>${segTable}</tbody>
  </table>
  <div class="note">三档策略在 C 段全部为负期望（-0.88% ~ -0.10%）。V3.1 报告中"仅一年样本"的结论方向是对的：近一年对 MACD 金叉追入型策略整体不利。</div>
</div>

<h2>四、消融实验：哪些补充算法真的有效</h2>
<div class="card">
  <p class="sub">在 V3.2 混合退出基础上逐项叠加候选改进，观察 A/B/C 三时段 PF 是否同向改善。</p>
  <table>
    <thead><tr><th rowspan="2">变体</th><th colspan="4">A 段</th><th colspan="4">B 段</th><th colspan="4">C 段</th><th colspan="4">全期</th><th rowspan="2">复合</th></tr>
    <tr><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th></tr></thead>
    <tbody>${variantsHtml}</tbody>
  </table>
  <div class="note">判定标准：A/B/C 三时段 PF 全部不低于基线才算"稳健正贡献"。仅 V3.2a（退出结构本身）通过；MACD 反向退出在 A 段崩溃；零上过滤+确认分组合（V3.2h）全期 PF 1.61 但 C 段仅 4 笔全亏，样本不足不采纳。</div>
</div>

<h2>五、风险标记层验证</h2>
<div class="card">
  <p class="sub">V3.2 全部 79 笔按信号风险标记分组（趋势末端 = ADX≥25；乖离超涨 = 收盘价偏离 MA60 ≥10%）。</p>
  <table>
    <thead><tr><th>分组</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th></tr></thead>
    <tbody>${flagRows}</tbody>
  </table>
  <p>无标记交易是唯一正期望分组（PF 1.07）。过滤层的作用是"少亏"而非"多赚"——但它在 C 段同样失效，见第六节参数敏感性。</p>
</div>

<h2>六、参数敏感性（训练段 vs 验证段）</h2>
<div class="card">
  <p class="sub">网格搜索，训练段 = A+B（2023-08~2025-08），验证段 = C（2025-08~2026-08）。每个维度展示该维度下所有参数组合的平均 PF。</p>
  <div class="grids">${gridHtml}</div>
  <div class="note">ADX 过滤呈现明显过拟合信号：训练段越严越好（1.34→0.82），验证段恰好相反（0.64→0.80）。止损距离 1.5 ATR 是训练/验证差距最小的稳健点。乖离过滤与时间退出在两段差异不大。</div>
</div>

<h2>七、退出原因分布</h2>
<div class="card">
  ${exitChart()}
  <p class="sub">V3.1→V3.2 的本质变化：30 笔固定止盈（平均 +3.22%）被重新分配为 12 笔追踪止盈（平均 +4.75%）+ 9 笔保本退出（平均 -0.65%）+ 更多的时间退出（17→25）。</p>
</div>

<h2>八、分级质量：强 B 倒挂现象</h2>
<div class="card">
  <table>
    <thead><tr><th>等级</th><th>笔数</th><th>胜率</th><th>期望</th><th>PF</th></tr></thead>
    <tbody>${levelRows}</tbody>
  </table>
  <p class="sub">强 B 的定义（零上金叉 + ADX≥20 + 确认分≥2）实际上筛选出了趋势中后段的追入点。V3.3 应把强信号重新定义为"趋势早段 + 低乖离"。</p>
</div>

<h2>九、分股票表现</h2>
<div class="card">
  <table>
    <thead><tr><th rowspan="2">股票</th><th colspan="3">V3.1</th><th colspan="3">V3.2</th><th colspan="3">V3.2+过滤</th><th rowspan="2">买入持有</th></tr>
    <tr><th>笔数</th><th>胜率</th><th>期望</th><th>笔数</th><th>胜率</th><th>期望</th><th>笔数</th><th>胜率</th><th>期望</th></tr></thead>
    <tbody>${stocks}</tbody>
  </table>
  <p class="sub">V3.2 让 4 只股票转正（招商银行 +2.4%、长江电力 +4.1%、农业银行 +19.8%、工商银行 +9.2%），全部为低波动银行/公用事业类；高波动的宁德时代/东方财富仍是主要亏损源。信号系统对个股波动特性的依赖仍未解决。</p>
</div>

<h2>十、V3.2 全部 79 笔交易明细</h2>
<div class="card">
  <details open>
    <summary>展开/收起交易明细（V3.2 混合退出档）</summary>
    <div class="scroll">
      <table>
        <thead><tr><th>信号日</th><th>股票</th><th>等级</th><th>确认</th><th>零轴</th><th>ADX</th><th>乖离</th><th>入场价</th><th>初始止损</th><th>出场日</th><th>出场价</th><th>退出原因</th><th>净收益</th><th>持仓</th><th>MFE</th><th>MAE</th><th>时段</th></tr></thead>
        <tbody>${tradeRows}</tbody>
      </table>
    </div>
  </details>
</div>

<h2>十一、V3.3 研究方向</h2>
<div class="card">
  <div class="finding"><div class="no">1</div><div><b>入场质量（第一优先级）。</b>32% 的交易以时间退出收场，说明大量信号在 10 根内既不止损也不走趋势。方向：入场前要求 MACD 柱状体连续放大或突破近期高点作为二次确认，替代 T+1 开盘直接追入。</div></div>
  <div class="finding"><div class="no">2</div><div><b>分级标准重构。</b>强 B 倒挂中 B 证明现行强信号定义在追趋势中后段。建议强信号改为"趋势早段（MA60 上行刚开始）+ 低乖离（<5%）"。</div></div>
  <div class="finding"><div class="no">3</div><div><b>过滤层市场状态适配。</b>ADX/乖离过滤在趋势市（A/B 段）有效、结构市（C 段）失效，固定阈值不可持续，需引入市场状态切换机制。</div></div>
</div>

<div class="disclaim">
  本报告为规则化研究产物，基于历史量价数据回测，未达到 PF&gt;1 的正期望验收线，不构成任何投资建议。历史表现不代表未来收益。
  回测口径：T+1 开盘成交、滑点 1‰（双边）、佣金万 2.5 + 过户费万 0.1 + 印花税万 5（卖出）、一字板不可成交、同K线止损优先。
</div>

</div>
</body>
</html>`;

const outPath = path.resolve('docs/BS信号V3.2对比回测报告.html');
fs.writeFileSync(outPath, html, 'utf8');
console.log('报告已生成:', outPath, (html.length / 1024).toFixed(0) + 'KB');
