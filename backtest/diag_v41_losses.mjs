/**
 * V4.1 354 笔亏损单诊断切片（失败单「诊疗」用）
 * 复用 V4.2 引擎信号层与单笔模拟（零逻辑改动），逐笔口径与 run_baseline 模式 A 逐位同构；
 * 在此基础上补充诊断字段：MAE/MFE（日内口径）、持仓周数、风险单位占比、T 层明细
 * 输出：backtest/output_portfolio/trades_v41_detail.json + 控制台聚合切片表
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadStocks, computeTiers, applyCooldown, stat, OOS_END } from './portfolio/signals.mjs';
import { simulateWeekly, tOverlay, RULE, SIZING, T_ON } from './portfolio/simulate.mjs';

/* ---------------- 逐笔重建（对齐 runPerStock）+ 诊断增强 ---------------- */

const stocks = loadStocks();
const tiers = computeTiers(stocks);
const trades = [];

for (const s of stocks) {
  const fired = applyCooldown(s.cands.map((c) => ({ ...c })), tiers);
  let lastExitI = -Infinity;
  for (const sig of fired) {
    if (sig.side !== 'B' || sig.level === 'weak' || !sig.zeroAbove) continue;
    if (sig.i <= lastExitI) continue;
    if (sig.i + 1 >= s.bars.length) continue;
    const e = s.bars[sig.i + 1];
    const tr = simulateWeekly(s.bars, sig, sig.i + 1, e.open, 2.5, 20);
    if (tr.status !== '成交') continue;
    lastExitI = tr.exitIdx;

    const entryIdx = sig.i + 1;
    const entryRaw = e.open;
    const R = 2.5 * sig.atr;
    const tier = RULE(sig);
    const tReturns = tOverlay({ s, tr, sig });
    const tPnl = T_ON[tier] && tReturns.length ? tReturns.reduce((a, b) => a + b, 0) : 0;
    const comboReturn = tr.netReturn * SIZING[tier] + tPnl;

    // MAE/MFE：入场日 ~ 退出周首日的日K窗口内极值（诊断用，不入回测口径）
    const di = s.dateIdx.get(e.date);
    const dj = s.dateIdx.get(s.bars[tr.exitIdx].date);
    let mfe = 0, mae = 0;
    if (di != null && dj != null && dj >= di) {
      for (let d = di; d <= dj; d++) {
        mfe = Math.max(mfe, s.daily[d].high / entryRaw - 1);
        mae = Math.min(mae, s.daily[d].low / entryRaw - 1);
      }
    }

    trades.push({
      code: s.code, name: s.name, tier,
      atrRatio: +(sig.atrRatio ?? 0).toFixed(4),
      sigDate: sig.date, execDate: e.date, exitDate: s.bars[tr.exitIdx].date,
      entry: +entryRaw.toFixed(3),
      weeks: tr.exitIdx - entryIdx + 1,
      exitReason: tr.reason,
      netReturn: +tr.netReturn.toFixed(6),   // 主仓净收益（含成本滑点）
      comboReturn: +comboReturn.toFixed(6),  // 官方逐笔口径（仓位加权 + T 层）
      touched1R: tr.touched1R,
      mfe: +mfe.toFixed(4), mae: +mae.toFixed(4),
      rPct: +(R / entryRaw).toFixed(4),      // 风险单位占入场价比
      tOn: T_ON[tier],                       // 该级是否叠加 T 层（C 级 false）
      tRounds: tReturns.length, tPnl: +tPnl.toFixed(6),
      seg: sig.date >= OOS_END ? 'IS' : 'OOS',
      year: sig.date.slice(0, 4),
    });
  }
}
trades.sort((a, b) => (a.sigDate < b.sigDate ? -1 : 1));

if (trades.length !== 354) {
  console.error(`笔数 ${trades.length} ≠ 354，口径异常终止`);
  process.exit(1);
}

/* ---------------- 聚合工具 ---------------- */

const p2 = (x) => (x * 100).toFixed(2) + '%';
const pfmt = (st) => st ? `${st.n}笔 胜率${(st.wr * 100).toFixed(0)}% 期望${(st.mean * 100).toFixed(2)}% PF${st.pf == null ? '∞' : st.pf.toFixed(2)}` : '0笔';
const groupBy = (list, keyFn) => {
  const m = new Map();
  for (const t of list) {
    const k = keyFn(t);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(t);
  }
  return m;
};
const printSlices = (title, list, keyFn, order) => {
  console.log(`\n【${title}】`);
  const g = groupBy(list, keyFn);
  const keys = [...g.keys()].sort((a, b) => (order ? order.indexOf(a) - order.indexOf(b) : a.localeCompare(b, 'zh')));
  for (const k of keys) {
    const arr = g.get(k);
    const st = stat(arr.map((t) => t.netReturn));
    const worst = Math.min(...arr.map((t) => t.netReturn));
    console.log(`  ${String(k).padEnd(6)} ${String(arr.length).padStart(3)}笔 | 主仓 ${pfmt(st)} | 最差 ${p2(worst)}`);
  }
};

/* ---------------- 总览 ---------------- */

const allCombo = stat(trades.map((t) => t.comboReturn));
const allMain = stat(trades.map((t) => t.netReturn));
const isList = trades.filter((t) => t.seg === 'IS');
const oosList = trades.filter((t) => t.seg === 'OOS');
console.log('===== V4.1 354 笔 · 亏损单诊断切片 =====\n');
console.log('【总览】');
console.log(`全期 combo：${pfmt(allCombo)}（官方口径）`);
console.log(`全期 主仓：${pfmt(allMain)}`);
console.log(`IS  combo：${pfmt(stat(isList.map((t) => t.comboReturn)))}（${isList.length}笔）`);
console.log(`OOS combo：${pfmt(stat(oosList.map((t) => t.comboReturn)))}（${oosList.length}笔）`);

const mainLosers = trades.filter((t) => t.netReturn <= 0);
const comboLosers = trades.filter((t) => t.comboReturn <= 0);
const mainWinners = trades.filter((t) => t.netReturn > 0);
console.log(`\n主仓亏损单 ${mainLosers.length} 笔（合计 ${(mainLosers.reduce((a, t) => a + t.netReturn, 0) * 100).toFixed(1)}pp）；combo 亏损单 ${comboLosers.length} 笔`);

/* ---------------- 亏损单切片 ---------------- */

printSlices('亏损单 × 退出原因', mainLosers, (t) => t.exitReason, ['止损', '跳空止损', '保本退出', '时间退出', '追踪止盈']);
printSlices('亏损单 × 分级', mainLosers, (t) => t.tier, ['A', 'B', 'C']);
printSlices('亏损单 × 信号年份', mainLosers, (t) => t.year);
printSlices('亏损单 × 亏损幅度', mainLosers, (t) => t.netReturn <= -0.15 ? '≤-15%' : t.netReturn <= -0.10 ? '-15~-10%' : t.netReturn <= -0.05 ? '-10~-5%' : '-5~0%', ['≤-15%', '-15~-10%', '-10~-5%', '-5~0%']);

console.log('\n【亏损单 × 曾触及 1R（浮盈转亏）】');
for (const [label, arr] of [['触及1R后回落', mainLosers.filter((t) => t.touched1R)], ['从未到1R', mainLosers.filter((t) => !t.touched1R)]]) {
  console.log(`  ${label.padEnd(10)} ${String(arr.length).padStart(3)}笔 | 主仓 ${pfmt(stat(arr.map((t) => t.netReturn)))} | 平均MFE ${p2(arr.reduce((a, t) => a + t.mfe, 0) / arr.length)}`);
}

console.log('\n【亏损单 × 持仓周数】');
for (const [label, arr] of [['≤4周', mainLosers.filter((t) => t.weeks <= 4)], ['5~10周', mainLosers.filter((t) => t.weeks > 4 && t.weeks <= 10)], ['11~19周', mainLosers.filter((t) => t.weeks > 10 && t.weeks < 20)], ['20周(时间退出)', mainLosers.filter((t) => t.weeks >= 20)]]) {
  console.log(`  ${label.padEnd(14)} ${String(arr.length).padStart(3)}笔 | 主仓 ${pfmt(stat(arr.map((t) => t.netReturn)))}`);
}

console.log('\n【时间退出亏损单专项（拿满20周仍亏）】');
const teLosers = mainLosers.filter((t) => t.exitReason === '时间退出');
const teAll = trades.filter((t) => t.exitReason === '时间退出');
console.log(`  时间退出共 ${teAll.length} 笔，其中亏损 ${teLosers.length} 笔（胜率 ${(100 * (teAll.length - teLosers.length) / teAll.length).toFixed(0)}%）`);
console.log(`  亏损笔 MFE 分布：≥+10% 的 ${teLosers.filter((t) => t.mfe >= 0.10).length} 笔、+5~10% 的 ${teLosers.filter((t) => t.mfe >= 0.05 && t.mfe < 0.10).length} 笔、<+5% 的 ${teLosers.filter((t) => t.mfe < 0.05).length} 笔（浮盈回吐结构）`);

console.log('\n【止损类亏损单专项（止损+跳空）】');
const slLosers = mainLosers.filter((t) => t.exitReason === '止损' || t.exitReason === '跳空止损');
// 穿透度 = |净亏| − 风险单位占比（正值=亏超 1R，含成本滑点 ~0.35% 的摩擦底噪）
const excess = (t) => Math.abs(t.netReturn) - t.rPct;
const slGap = slLosers.filter((t) => t.exitReason === '跳空止损');
console.log(`  共 ${slLosers.length} 笔（止损 ${slLosers.length - slGap.length} + 跳空 ${slGap.length}）`);
const sortedEx = [...slLosers].sort((a, b) => excess(a) - excess(b));
const medEx = excess(sortedEx[Math.floor(slLosers.length / 2)]);
console.log(`  穿透度（|净亏|−1R 占比）：中位 ${p2(medEx)}，>2% 的 ${slLosers.filter((t) => excess(t) > 0.02).length} 笔，>5% 的 ${slLosers.filter((t) => excess(t) > 0.05).length} 笔`);
console.log(`  入场后 ≤2 周即止损的 ${slLosers.filter((t) => t.weeks <= 2).length} 笔、3~4 周 ${slLosers.filter((t) => t.weeks > 2 && t.weeks <= 4).length} 笔、>4 周 ${slLosers.filter((t) => t.weeks > 4).length} 笔`);

console.log('\n【分级全貌（含盈利单对照）】');
for (const tier of ['A', 'B', 'C']) {
  const arr = trades.filter((t) => t.tier === tier);
  const st = stat(arr.map((t) => t.comboReturn));
  const los = arr.filter((t) => t.netReturn <= 0);
  console.log(`  ${tier} 级 ${String(arr.length).padStart(3)}笔 combo ${pfmt(st)} | 亏损 ${los.length} 笔均 ${p2(los.reduce((a, t) => a + t.netReturn, 0) / Math.max(1, los.length))} | 平均止损距离 ${p2(arr.reduce((a, t) => a + t.rPct, 0) / arr.length)}`);
}

console.log('\n【亏损单 × IS/OOS】');
for (const [label, arr] of [['IS（2021-08 后）', mainLosers.filter((t) => t.seg === 'IS')], ['OOS', mainLosers.filter((t) => t.seg === 'OOS')]]) {
  console.log(`  ${label.padEnd(16)} ${String(arr.length).padStart(3)}笔 | 主仓 ${pfmt(stat(arr.map((t) => t.netReturn)))}`);
}

console.log('\n【单股集中度 · 亏损单前 10】');
const g = groupBy(mainLosers, (t) => `${t.code} ${t.name}`);
[...g.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 10).forEach(([k, arr]) => {
  console.log(`  ${k.padEnd(14)} ${arr.length}笔 合计 ${(arr.reduce((a, t) => a + t.netReturn, 0) * 100).toFixed(1)}pp`);
});

console.log('\n【最差 25 笔（主仓口径）】');
console.log('  股票         级  信号日       持周 退出原因   主仓      combo    MFE     MAE     1R  T轮');
trades.slice().sort((a, b) => a.netReturn - b.netReturn).slice(0, 25).forEach((t) => {
  console.log(`  ${t.code} ${t.name.padEnd(6)} ${t.tier}  ${t.sigDate} ${String(t.weeks).padStart(3)}  ${t.exitReason.padEnd(5)} ${p2(t.netReturn).padStart(8)} ${p2(t.comboReturn).padStart(8)} ${p2(t.mfe).padStart(7)} ${p2(t.mae).padStart(7)} ${t.touched1R ? '✓' : '×'}  ${t.tRounds}`);
});

/* ---------------- 落盘 ---------------- */

const out = {
  meta: {
    script: 'diag_v41_losses.mjs', generatedAt: new Date().toISOString(),
    口径: 'V4.1 研究口径逐笔 354 笔（与 run_baseline 模式 A 逐位同构）；netReturn=主仓净收益、comboReturn=仓位加权+T层、mfe/mae=入场日至退出周首日的日K极值（诊断字段，非回测口径）',
    data: 'backtest/data15tr（49 股 + 指数，2010-01 ~ 2026-08，总回报复权 CSV）',
  },
  trades,
};
const outDir = path.resolve('backtest/output_portfolio');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'trades_v41_detail.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 1), 'utf8');
console.log(`\n【落盘】${outPath}（${Math.round(fs.statSync(outPath).size / 1024)} KB，${trades.length} 笔）`);

/* ---------------- HTML 明细（可排序 / 可筛选，诊疗浏览用） ---------------- */

const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const pctCell = (v) => `<td class="num ${v > 0 ? 'up' : v < 0 ? 'dn' : ''}">${(v * 100).toFixed(2)}</td>`;
const rows = trades.map((t) => ({
  code: t.code, name: t.name, tier: t.tier, seg: t.seg,
  sigDate: t.sigDate, exitDate: t.exitDate, weeks: t.weeks, exitReason: t.exitReason,
  entry: t.entry, netReturn: t.netReturn, comboReturn: t.comboReturn,
  mfe: t.mfe, mae: t.mae, rPct: t.rPct, touched1R: t.touched1R ? 1 : 0,
  tOn: t.tOn ? 1 : 0, tRounds: t.tRounds, tPnl: t.tPnl, year: +t.year,
}));
const rowHtml = rows.map((r, i) => `<tr data-loss="${r.netReturn <= 0 ? 1 : 0}" data-tier="${r.tier}" data-reason="${r.exitReason}" data-seg="${r.seg}">
<td class="num">${i + 1}</td><td class="num">${r.code}</td><td>${esc(r.name)}</td><td class="cen">${r.tier}</td><td class="cen">${r.seg}</td>
<td class="num">${r.sigDate}</td><td class="num">${r.exitDate}</td><td class="num cen">${r.weeks}</td><td>${r.exitReason}</td><td class="num">${r.entry.toFixed(2)}</td>
${pctCell(r.netReturn)}${pctCell(r.comboReturn)}${pctCell(r.mfe)}${pctCell(r.mae)}${pctCell(r.rPct)}
<td class="cen">${r.touched1R ? '✓' : '×'}</td><td class="cen">${r.tOn ? '开' : '—'}</td><td class="num cen">${r.tRounds}</td>${pctCell(r.tPnl)}
</tr>`).join('\n');

const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>V4.1 354 笔明细 · 亏损单诊疗</title>
<style>
:root{--bg:#141414;--fg:#d9d9d9;--dim:#8c8c8c;--line:#2e2e2e;--up:#e05d5d;--dn:#4ea1e0;--hl:#3a2c14}
body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 -apple-system,"PingFang SC","Microsoft YaHei",monospace;padding:20px}
h1{font-size:17px;margin:0 0 4px}.sub{color:var(--dim);font-size:12px;margin-bottom:14px}
.cards{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px}
.card{background:#1f1f1f;border:1px solid var(--line);border-radius:8px;padding:10px 14px;min-width:150px}
.card .k{color:var(--dim);font-size:11px}.card .v{font-size:19px;font-weight:600;margin-top:2px}
.filters{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}
.chip{background:#1f1f1f;border:1px solid var(--line);color:var(--fg);border-radius:14px;padding:3px 12px;cursor:pointer;font-size:12px}
.chip.on{background:#3b2f14;border-color:#8a6d1f;color:#ffcf70}
table{border-collapse:collapse;width:100%;font-size:12px}
th{position:sticky;top:0;background:#1f1f1f;color:var(--dim);font-weight:400;text-align:right;padding:6px 8px;cursor:pointer;white-space:nowrap;border-bottom:1px solid var(--line)}
th.asc::after{content:' ↑'}th.desc::after{content:' ↓'}
td{padding:4px 8px;border-bottom:1px solid #232323;white-space:nowrap}
td.num{text-align:right;font-variant-numeric:tabular-nums}td.cen{text-align:center}
tr[data-loss="1"] td{background:rgba(224,93,93,.05)}
.up{color:var(--up)}.dn{color:var(--dn)}
.legend{color:var(--dim);font-size:11px;margin-top:14px;line-height:1.8}
</style></head><body>
<h1>V4.1 354 笔逐笔明细 · 亏损单诊疗切片</h1>
<div class="sub">研究口径（周K 零上金叉 · 次周开盘入场 · 2.5ATR/20周退出 · A/B 级叠 T 层）｜ 生成于 ${new Date().toISOString().slice(0, 10)} ｜ 数据源 backtest/data15tr</div>
<div class="cards">
<div class="card"><div class="k">全期 combo（官方口径）</div><div class="v">354 笔 · 55% · +7.36% · PF 2.57</div></div>
<div class="card"><div class="k">全期 主仓</div><div class="v">46% · +5.19% · PF 1.92</div></div>
<div class="card"><div class="k">IS（2021-08 后）</div><div class="v">89 笔 · 48% · +4.27%</div></div>
<div class="card"><div class="k">OOS</div><div class="v">265 笔 · 57% · +8.40%</div></div>
<div class="card"><div class="k">主仓亏损单</div><div class="v">192 笔 · 合计 -2006.7pp</div></div>
</div>
<div class="filters">
<button class="chip on" data-f="all">全部 354</button>
<button class="chip" data-f="loss">主仓亏损 192</button>
<button class="chip" data-f="comboLoss">combo 亏损 160</button>
<button class="chip" data-f="tierC">C 级 117</button>
<button class="chip" data-f="stop">止损类 103</button>
<button class="chip" data-f="timeLoss">时间退出亏损 43</button>
</div>
<div style="overflow:auto;max-height:78vh;border:1px solid var(--line);border-radius:8px">
<table id="tbl"><thead><tr>
<th>#</th><th>代码</th><th>名称</th><th>级</th><th>段</th><th>信号日</th><th>退出日</th><th>周</th><th>退出原因</th><th>入场价</th>
<th>主仓%</th><th>combo%</th><th>MFE%</th><th>MAE%</th><th>1R距%</th><th>触1R</th><th>T层</th><th>T轮</th><th>T盈亏%</th>
</tr></thead><tbody>
${rowHtml}
</tbody></table></div>
<div class="legend">
字段说明：主仓% = 主仓净收益（含滑点与佣金税）｜combo% = 仓位加权（A 1.0 / B 0.7 / C 0.4）+ T 层盈亏，官方逐笔口径｜MFE/MAE = 入场日至退出周首日的日K最大浮盈/最大浮亏（诊断字段，非回测口径）｜1R距% = 2.5×ATR ÷ 入场价（初始止损距离）｜触1R = 持仓期曾触及 +1R｜T层 = 该级是否叠加做T（C 级关闭）｜段 = IS（2021-08 后）/ OOS。<br>
筛选：点按钮过滤；点表头排序（再点反向）；亏损行淡红底色。退出原因五行语义：止损=价格触及初始/保本/追踪线；跳空止损=开盘已低于止损线按开盘价出；保本退出=触及 1R 后回落的保本线卖出；追踪止盈=触及 2R 后追踪线锁定利润卖出；时间退出=20 周到期按收盘卖出。
</div>
<script>
const rows=[...document.querySelectorAll('#tbl tbody tr')];
const combos=rows.map(r=>parseFloat(r.cells[11].textContent));
document.querySelectorAll('.chip').forEach(b=>b.onclick=()=>{
document.querySelectorAll('.chip').forEach(x=>x.classList.remove('on'));b.classList.add('on');
const f=b.dataset.f;let n=0;
rows.forEach((r,i)=>{let ok=true;
if(f==='loss')ok=r.dataset.loss==='1';
else if(f==='comboLoss')ok=combos[i]<=0;
else if(f==='tierC')ok=r.dataset.tier==='C';
else if(f==='stop')ok=['止损','跳空止损'].includes(r.dataset.reason);
else if(f==='timeLoss')ok=r.dataset.reason==='时间退出'&&r.dataset.loss==='1';
r.style.display=ok?'':'none';if(ok)n++;});
document.querySelector('.sub').dataset.count=n;});
let si=-1,sd=1;
const NUM=[0,1,7,9,10,11,12,13,14,17,18];
document.querySelectorAll('#tbl th').forEach((th,i)=>th.onclick=()=>{
const old=si;si=i;sd=old===i?-sd:1;
document.querySelectorAll('#tbl th').forEach(x=>x.classList.remove('asc','desc'));
th.classList.add(sd>0?'asc':'desc');
const vis=rows.filter(r=>r.style.display!=='none');
const key=r=>{const t=r.cells[i].textContent;return NUM.includes(i)?+t:t;};
vis.sort((a,b)=>{const x=key(a),y=key(b);return(typeof x==='number'&&typeof y==='number')?(x-y)*sd:String(x).localeCompare(String(y),'zh')*sd;})
.forEach(r=>r.parentNode.appendChild(r));});
</script></body></html>`;
const htmlPath = path.join(outDir, 'trades_v41_detail.html');
fs.writeFileSync(htmlPath, html, 'utf8');
console.log(`【落盘】${htmlPath}（${Math.round(fs.statSync(htmlPath).size / 1024)} KB）`);
