/**
 * V3.1 回测报告生成器：读取 backtest/output/summary_v31.json，
 * 输出 docs/BS信号回测报告.html（自包含深色终端风，无外部依赖）
 * 运行：node backtest/make_report.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const j = JSON.parse(fs.readFileSync(path.resolve('backtest/output/summary_v31.json'), 'utf8'));
const stocks = j.stocks;

// ---------- 工具 ----------
const pct = (v, d = 1) => v == null ? '—' : (v * 100).toFixed(d) + '%';
const num = (v, d = 2) => v == null ? '—' : v.toFixed(d);
const cls = (v) => v == null ? '' : v > 0 ? 'up' : v < 0 ? 'down' : '';
const lvlName = { strong: '强', mid: '中', weak: '弱' };

// ---------- 聚合计算 ----------
const tot = { B: { strong: 0, mid: 0, weak: 0 }, S: { strong: 0, mid: 0, weak: 0 } };
let droppedTotal = 0;
stocks.forEach((s) => {
  ['B', 'S'].forEach((sd) => ['strong', 'mid', 'weak'].forEach((lv) => { tot[sd][lv] += s.signalCounts[sd][lv]; }));
  droppedTotal += s.droppedCount;
});

const allTrades = stocks.flatMap((s) => s.trades.map((t) => ({ ...t, code: s.code, name: s.name })));
const rets = allTrades.map((t) => t.netReturn);
const wins = rets.filter((r) => r > 0), losses = rets.filter((r) => r <= 0);
const grossWin = wins.reduce((a, b) => a + b, 0);
const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));
const pf = grossLoss > 0 ? grossWin / grossLoss : null;
const avgHold = allTrades.reduce((a, t) => a + t.holdBars, 0) / allTrades.length;
const exitReasons = {};
allTrades.forEach((t) => {
  const k = t.reason.includes('跳空') ? t.reason.replace('(跳空)', '·跳空') : t.reason;
  exitReasons[k] = (exitReasons[k] || 0) + 1;
});

// 强/中拆分
const byLevel = {};
for (const lv of ['strong', 'mid']) {
  const lt = allTrades.filter((t) => t.level === lv);
  const lr = lt.map((t) => t.netReturn);
  byLevel[lv] = {
    n: lt.length,
    winRate: lr.length ? lr.filter((r) => r > 0).length / lr.length : null,
    mean: lr.length ? lr.reduce((a, b) => a + b, 0) / lr.length : null,
  };
}

// S 观察（强/中）
const sObs = stocks.flatMap((s) => s.fired
  .filter((f) => f.side === 'S' && f.fwd5 != null)
  .map((f) => ({ code: s.code, name: s.name, ...f })));
const sAgg = {
  n: sObs.length,
  fwd20Neg: sObs.filter((s) => s.fwd20 < 0).length,
  avgFwd5: sObs.reduce((a, s) => a + s.fwd5, 0) / sObs.length,
  avgFwd20: sObs.reduce((a, s) => a + s.fwd20, 0) / sObs.length,
  avgDD: sObs.reduce((a, s) => a + s.maxDD20, 0) / sObs.length,
  avgGain: sObs.reduce((a, s) => a + s.maxGain20, 0) / sObs.length,
};
// 强 S 与中 S 分开看
const sByLvl = {};
for (const lv of ['strong', 'mid']) {
  const arr = sObs.filter((s) => s.level === lv);
  sByLvl[lv] = {
    n: arr.length,
    avgFwd20: arr.length ? arr.reduce((a, s) => a + s.fwd20, 0) / arr.length : null,
    neg20: arr.filter((s) => s.fwd20 < 0).length,
  };
}

// 策略与基准的等权平均
const avgOf = (fn) => stocks.reduce((a, s) => a + fn(s), 0) / stocks.length;
const cmpRows = stocks.map((s) => ({
  code: s.code, name: s.name,
  v31: s.equity.total, buyHold: s.buyHold, macdOnly: s.macdOnly.ret,
  noDedup: s.ablations.noDedup.ret, ma60: s.ablations.ma60.ret,
  trades: s.trades.length, mdd: s.equity.mdd,
}));
const cmpAvg = {
  v31: avgOf((s) => s.equity.total), buyHold: avgOf((s) => s.buyHold),
  macdOnly: avgOf((s) => s.macdOnly.ret), noDedup: avgOf((s) => s.ablations.noDedup.ret),
  ma60: avgOf((s) => s.ablations.ma60.ret),
};

// 费用滑点影响
const grossMean = allTrades.reduce((a, t) => a + t.grossReturn, 0) / allTrades.length;
const netMean = rets.reduce((a, b) => a + b, 0) / rets.length;

// 未成交的强/中 B
const unfilled = stocks.flatMap((s) => s.fired
  .filter((f) => f.side === 'B' && f.level !== 'weak' && f.tradeStatus && f.tradeStatus !== '成交')
  .map((f) => ({ code: s.code, name: s.name, date: f.date, level: f.level, status: f.tradeStatus })));

// 最大连续亏损
let maxCL = 0, cl = 0;
[...allTrades].sort((a, b) => a.exitDate.localeCompare(b.exitDate)).forEach((t) => {
  if (t.netReturn <= 0) { cl++; maxCL = Math.max(maxCL, cl); } else cl = 0;
});

// ---------- HTML 渲染 ----------
const stockRow = (s) => {
  const c = s.signalCounts;
  return `<tr>
    <td class="lft">${s.code} ${s.name}</td>
    <td>${c.B.strong}</td><td>${c.B.mid}</td><td class="dim">${c.B.weak}</td>
    <td>${c.S.strong}</td><td>${c.S.mid}</td><td class="dim">${c.S.weak}</td>
    <td>${s.droppedCount}</td><td>${s.trades.length}</td>
  </tr>`;
};

const cmpRow = (r) => `<tr>
  <td class="lft">${r.code} ${r.name}</td>
  <td>${r.trades}</td>
  <td class="${cls(r.v31)} num">${pct(r.v31)}</td>
  <td class="${cls(r.ma60)} num">${pct(r.ma60)}</td>
  <td class="${cls(r.noDedup)} num">${pct(r.noDedup)}</td>
  <td class="${cls(r.macdOnly)} num">${pct(r.macdOnly)}</td>
  <td class="${cls(r.buyHold)} num">${pct(r.buyHold)}</td>
  <td class="${cls(r.mdd)} num">${pct(r.mdd)}</td>
</tr>`;

const tradeRow = (t) => `<tr>
  <td class="lft">${t.code} ${t.name}</td>
  <td>${t.date}</td><td>${lvlName[t.level]}</td><td>${t.confirm}</td>
  <td>${t.entryDate}</td><td class="num">${t.entryPrice}</td>
  <td class="num">${t.stop} / ${t.tp}</td>
  <td>${t.exitDate}</td><td class="num">${t.exitPrice}</td><td>${t.reason}</td>
  <td class="${cls(t.netReturn)} num">${pct(t.netReturn, 2)}</td>
  <td>${t.holdBars}</td>
  <td class="${cls(t.mfe)} num">${pct(t.mfe)}</td>
  <td class="${cls(t.mae)} num">${pct(t.mae)}</td>
</tr>`;

const sRow = (s) => `<tr>
  <td class="lft">${s.code} ${s.name}</td><td>${s.date}</td><td>${lvlName[s.level]}</td>
  <td>${s.confirm}</td><td>${s.zeroSide}</td>
  <td class="${cls(s.fwd5)} num">${pct(s.fwd5)}</td>
  <td class="${cls(s.fwd10)} num">${pct(s.fwd10)}</td>
  <td class="${cls(s.fwd20)} num">${pct(s.fwd20)}</td>
  <td class="${cls(s.maxDD20)} num">${pct(s.maxDD20)}</td>
  <td class="${cls(s.maxGain20)} num">${pct(s.maxGain20)}</td>
  <td>${s.barsToNextB ?? '—'}</td>
</tr>`;

const sigRow = (s) => `<tr>
  <td class="lft">${s.symbol}</td><td>${s.date}</td><td class="${s.side === 'B' ? 'up' : 'down'}">${s.side}</td>
  <td>${lvlName[s.level]}</td><td>${s.confirm}（趋${s.trendCat}/摆${s.oscCat}/量${s.volCat}）</td>
  <td>${s.zeroSide}</td><td>${s.ma60Slope}</td><td>${s.trendState}</td>
  <td>${s.counterTrend ? '是' : '否'}</td>
  <td class="num">${num(s.adx, 1)}</td><td class="num">${s.atrRatio?.toFixed(4) ?? '—'}</td>
  <td>${s.tier ?? ''}</td><td>${s.tradeStatus ?? '生效'}</td>
  <td class="dim lft">${(s.oscEvents || []).join('；') || '—'}</td>
</tr>`;

const strongMidSigs = stocks.flatMap((s) => s.fired).filter((f) => f.level !== 'weak');

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>B/S 信号 V3.1 回测报告 · 9 股一年样本</title>
<style>
:root{
  --bg:#0b0e14;--panel:#141925;--panel2:#1a2130;--border:#232b3d;--border-soft:#1c2436;
  --up:#f6465d;--up-soft:rgba(246,70,93,.12);--down:#0ecb81;--down-soft:rgba(14,203,129,.12);
  --accent:#4c8dff;--accent-soft:rgba(76,141,255,.14);--warn:#ffb020;--warn-soft:rgba(255,176,32,.12);
  --text:#e6eaf2;--dim:#8b93a7;--faint:#5a6478;
  --radius:10px;--font-num:"SF Mono","JetBrains Mono",Menlo,Consolas,monospace;
}
*{margin:0;padding:0;box-sizing:border-box}
body{background:var(--bg);color:var(--text);font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.6;padding:28px 32px;max-width:1480px;margin:0 auto}
h1{font-size:22px;font-weight:600;margin-bottom:4px}
h2{font-size:17px;font-weight:600;margin:34px 0 14px;padding-left:10px;border-left:3px solid var(--accent)}
h3{font-size:14px;font-weight:600;color:var(--dim);margin:18px 0 8px}
.sub{color:var(--dim);font-size:12.5px;margin-bottom:20px}
.num{font-family:var(--font-num);font-variant-numeric:tabular-nums}
.up{color:var(--up)}.down{color:var(--down)}.dim{color:var(--dim)}
.panel{background:var(--panel);border:1px solid var(--border-soft);border-radius:var(--radius);padding:16px 18px;margin-bottom:14px}
table{width:100%;border-collapse:collapse;font-size:12.5px}
th{color:var(--dim);font-weight:500;text-align:right;padding:7px 8px;border-bottom:1px solid var(--border);white-space:nowrap}
td{padding:6px 8px;text-align:right;border-bottom:1px solid var(--border-soft);white-space:nowrap;font-family:var(--font-num);font-variant-numeric:tabular-nums}
td.lft,th.lft{text-align:left;font-family:inherit}
tr:hover td{background:var(--panel2)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-bottom:14px}
.card{background:var(--panel);border:1px solid var(--border-soft);border-radius:var(--radius);padding:14px 16px}
.card .k{font-size:12px;color:var(--dim)}
.card .v{font-size:24px;font-weight:600;margin-top:4px;font-family:var(--font-num)}
.card .v small{font-size:12px;color:var(--dim);font-weight:400}
.badge{display:inline-block;font-size:11px;padding:2px 8px;border-radius:4px;margin-left:6px;vertical-align:2px}
.b-up{background:var(--up-soft);color:var(--up)}.b-down{background:var(--down-soft);color:var(--down)}
.b-warn{background:var(--warn-soft);color:var(--warn)}.b-ac{background:var(--accent-soft);color:var(--accent)}
.note{background:var(--panel2);border-left:3px solid var(--warn);border-radius:6px;padding:12px 14px;font-size:12.5px;color:var(--dim);margin:12px 0}
.note b{color:var(--warn)}
.good{border-left-color:var(--down)}
.ac{border-left-color:var(--accent)}
ul{padding-left:20px}li{margin:5px 0}
.tag{display:inline-flex;align-items:center;font-size:11px;line-height:1;padding:3px 8px;border-radius:4px;background:var(--accent-soft);color:var(--accent);margin-right:6px}
.bar-wrap{display:flex;align-items:center;gap:8px}
.bar-bg{flex:1;height:8px;background:var(--panel2);border-radius:4px;position:relative;overflow:hidden}
.bar-pos{position:absolute;left:50%;top:0;height:100%;background:var(--up);border-radius:0 4px 4px 0}
.bar-neg{position:absolute;right:50%;top:0;height:100%;background:var(--down);border-radius:4px 0 0 4px}
.footer{color:var(--faint);font-size:11.5px;margin-top:36px;padding-top:14px;border-top:1px solid var(--border-soft)}
.flex2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
@media(max-width:1000px){.flex2{grid-template-columns:1fr}}
</style>
</head>
<body>

<h1>B/S 信号 V3.1 回测报告 <span class="badge b-ac">9 股 × 1 年样本</span></h1>
<div class="sub">生成时间 ${j.generatedAt.slice(0, 10)} · 数据区间 2025-08-26 ~ 2026-08-26（前复权日K） · 规则版本 V3.1（工程基线参数） · 引擎 backtest/bs_backtest_v31.mjs</div>

<h2>〇、核心结论（先看这里）</h2>
<div class="note"><b>总体判定：V3.1 基线在本样本上未通过自身验收标准。</b>合并 ${rets.length} 笔交易，胜率 ${(wins.length / rets.length * 100).toFixed(1)}%，单笔期望 ${pct(netMean, 2)}，Profit Factor ${num(pf, 2)}（&lt;1，不满足验收第 2、3 条）。样本仅 9 股 × 1 年（约 12 策略笔/股·年），统计意义有限，结论只代表"当前参数在该样本的表现"，不代表规则无效。</div>
<div class="cards">
  <div class="card"><div class="k">生效信号总数</div><div class="v">${tot.B.strong + tot.B.mid + tot.B.weak + tot.S.strong + tot.S.mid + tot.S.weak}<small> 个（含弱）</small></div><div class="k">另有 ${droppedTotal} 个候选被冷却丢弃</div></div>
  <div class="card"><div class="k">默认展示（强+中）</div><div class="v">${tot.B.strong + tot.B.mid + tot.S.strong + tot.S.mid}<small> 个</small></div><div class="k">B 强${tot.B.strong}/中${tot.B.mid} · S 强${tot.S.strong}/中${tot.S.mid}</div></div>
  <div class="card"><div class="k">B 交易（强+中）</div><div class="v">${rets.length}<small> 笔</small></div><div class="k">胜率 ${(wins.length / rets.length * 100).toFixed(1)}% · 期望 ${pct(netMean, 2)}/笔</div></div>
  <div class="card"><div class="k">等权年收益（9股）</div><div class="v ${cls(cmpAvg.v31)}">${pct(cmpAvg.v31)}<small> vs 持有 ${pct(cmpAvg.buyHold)}</small></div><div class="k">MACD 裸策略 ${pct(cmpAvg.macdOnly)}</div></div>
</div>
<ul>
  <li><b>信号分级存在质量梯度：</b>强 B ${byLevel.strong.n} 笔胜率 ${byLevel.strong.winRate == null ? '—' : (byLevel.strong.winRate * 100).toFixed(0)}%、期望 ${pct(byLevel.strong.mean, 2)}；中 B ${byLevel.mid.n} 笔胜率 ${byLevel.mid.winRate == null ? '—' : (byLevel.mid.winRate * 100).toFixed(0)}%、期望 ${pct(byLevel.mid.mean, 2)} —— 强 &gt; 中，符合 V3.1 验收第 6 条的方向，但强样本仅 ${byLevel.strong.n} 笔。</li>
  <li><b>回撤防御有效、趋势捕获不足：</b>在五粮液（${pct(stocks.find(s=>s.code==='000858').equity.total)} vs 持有 ${pct(stocks.find(s=>s.code==='000858').buyHold)}）、东方财富（${pct(stocks.find(s=>s.code==='300059').equity.total)} vs ${pct(stocks.find(s=>s.code==='300059').buyHold)}）等深跌股上大幅少亏；但在宁德时代（${pct(stocks.find(s=>s.code==='300750').equity.total)} vs 持有 ${pct(stocks.find(s=>s.code==='300750').buyHold)}）的单边上涨年，2 ATR 固定止盈把 +35% 的趋势截成多段小利润。</li>
  <li><b>S 信号有预警价值：</b>${sAgg.n} 个强/中 S 中，${sAgg.fwd20Neg} 个其后 20 日收跌；平均规避回撤 ${pct(sAgg.avgDD)}，但平均卖飞成本 ${pct(sAgg.avgGain)} —— 适合作为持仓者的风险提示而非清仓指令。</li>
  <li><b>参数未达最优：</b>止损/止盈比 1.5:2 在高波动股（宁德两笔止损 ${pct(-0.061, 1)}/${pct(-0.064, 1)}）与低波动股共用同一 ATR 倍数，印证 V3.1 第二十五章"波动率适配"的研究必要性。</li>
</ul>

<h2>一、回测口径与基线参数</h2>
<div class="panel">
  <div class="flex2">
    <div>
      <h3>信号规则（V3.1）</h3>
      <ul style="font-size:12.5px;color:var(--dim)">
        <li>主触发：MACD(12/26/9) 金叉/死叉，前 33 根暖机</li>
        <li>三类别确认（各 1 分，满 3 分）：趋势（Close vs MA60 / MA60 五根斜率）、超买超卖（KDJ K&lt;20 金叉 / K&gt;80 死叉、RSI 25/75 穿越，6 根窗口 + 用后即焚）、量能（量 &gt; 前 5 根均量）</li>
        <li>分级：强=零上金叉(零下死叉)+趋势确认+确认分≥2+顺势+ADX≥20；中=确认分=1 或 零下金叉+分≥2 或 逆势+分=3；其余弱（隐藏）</li>
        <li>冷却：同向 8 根/反向 3 根，按 ATR 比三分位分层调整为 6/8/10 与 2/3/4；强信号可豁免同向冷却</li>
      </ul>
    </div>
    <div>
      <h3>交易执行（无未来函数）</h3>
      <ul style="font-size:12.5px;color:var(--dim)">
        <li>T 日收盘确认信号，T+1 开盘成交；一字涨停无法买入记"未成交"</li>
        <li>止损 1.5 ATR / 止盈 2 ATR / 10 根时间退出；同根双触发按止损优先（保守）</li>
        <li>一字跌停日不假设卖出，继续持有至可成交</li>
        <li>成本：佣金万 2.5 双边 + 印花税万 5 卖出 + 过户费万 0.1 双边 + 滑点千 1 双边（合计约 0.30%/往返）</li>
        <li>单仓位不重叠；仅强/中 B 入场交易；S 为观察统计（§17.2 口径）</li>
      </ul>
    </div>
  </div>
  <div class="note ac" style="margin-bottom:0">暖机说明：MA60 及其 5 根斜率需要 64 根历史，样本约 243 根/股，有效评估区间为 2025-11 下旬起约 ${'9 股平均'} ${Math.round(stocks.reduce((a, s) => a + (s.nBars - 64), 0) / stocks.length)} 根/股。波动分层阈值为跨股三分位（低 ≤${j.tiers.t1.toFixed(4)} ≤ 中 ≤${j.tiers.t2.toFixed(4)} &lt; 高）。</div>
</div>

<h2>二、信号总览（是否有符合条件的 B/S 点）</h2>
<div class="panel">
<table>
  <thead><tr><th class="lft">股票</th><th>B强</th><th>B中</th><th>B弱</th><th>S强</th><th>S中</th><th>S弱</th><th>冷却丢弃</th><th>成交笔数</th></tr></thead>
  <tbody>${stocks.map(stockRow).join('')}</tbody>
  <tfoot><tr style="border-top:2px solid var(--border)"><td class="lft"><b>合计</b></td><td><b>${tot.B.strong}</b></td><td><b>${tot.B.mid}</b></td><td>${tot.B.weak}</td><td><b>${tot.S.strong}</b></td><td><b>${tot.S.mid}</b></td><td>${tot.S.weak}</td><td>${droppedTotal}</td><td><b>${rets.length}</b></td></tr></tfoot>
</table>
<div class="note" style="margin-top:12px"><b>样本特征：</b>强信号稀缺（B 强 ${tot.B.strong} 个 / S 强 ${tot.S.strong} 个）；农业银行全年 7 个 B 候选全部为弱级（MACD 金叉均出现在 MA60 下方且确认分不足 3），导致零交易——这既是"宁缺毋滥"的设计体现，也暴露了低波动横盘股在当前规则下无信号可用的问题。${unfilled.length ? `另有 ${unfilled.length} 个强/中 B 未成交：${unfilled.map((u) => `${u.code} ${u.date}（${u.status}）`).join('、')}。` : ''}</div>
</div>

<h2>三、B 交易绩效</h2>
<div class="cards">
  <div class="card"><div class="k">交易笔数</div><div class="v">${rets.length}</div><div class="k">约 ${(rets.length / stocks.length).toFixed(1)} 笔/股·年</div></div>
  <div class="card"><div class="k">胜率</div><div class="v">${(wins.length / rets.length * 100).toFixed(1)}<small>%</small></div><div class="k">${wins.length} 胜 / ${losses.length} 负</div></div>
  <div class="card"><div class="k">单笔期望（净）</div><div class="v ${cls(netMean)}">${pct(netMean, 2)}</div><div class="k">毛收益均值 ${pct(grossMean, 2)}（成本拖累 ${pct(grossMean - netMean, 2)}）</div></div>
  <div class="card"><div class="k">盈亏比 / PF</div><div class="v">${num(wins.length ? grossWin / wins.length / (losses.length ? grossLoss / losses.length : 1) : null, 2)} / ${num(pf, 2)}</div><div class="k">平均盈利 ${pct(grossWin / Math.max(wins.length, 1), 2)} · 平均亏损 ${pct(-grossLoss / Math.max(losses.length, 1), 2)}</div></div>
  <div class="card"><div class="k">平均持仓</div><div class="v">${avgHold.toFixed(1)}<small> 根K</small></div><div class="k">最大连续亏损 ${maxCL} 笔</div></div>
  <div class="card"><div class="k">退出原因分布</div><div class="v" style="font-size:16px">${Object.entries(exitReasons).map(([k, v]) => `${k} ${v}`).join(' · ')}</div><div class="k">止损占比 ${(exitReasons['止损'] / rets.length * 100).toFixed(0)}%（含跳空止损）</div></div>
</div>

<h3>分级质量对照（V3.1 验收第 6 条）</h3>
<div class="panel">
<table>
  <thead><tr><th class="lft">等级</th><th>笔数</th><th>胜率</th><th>单笔期望（净）</th><th>解读</th></tr></thead>
  <tbody>
    <tr><td class="lft">强 B</td><td>${byLevel.strong.n}</td><td>${byLevel.strong.winRate == null ? '—' : (byLevel.strong.winRate * 100).toFixed(0) + '%'}</td><td class="${cls(byLevel.strong.mean)} num">${pct(byLevel.strong.mean, 2)}</td><td class="lft dim">零上金叉+双重确认，样本内为正贡献</td></tr>
    <tr><td class="lft">中 B</td><td>${byLevel.mid.n}</td><td>${byLevel.mid.winRate == null ? '—' : (byLevel.mid.winRate * 100).toFixed(0) + '%'}</td><td class="${cls(byLevel.mid.mean)} num">${pct(byLevel.mid.mean, 2)}</td><td class="lft dim">期望为负，是整体 PF&lt;1 的主要拖累</td></tr>
    <tr><td class="lft">弱 B</td><td>—</td><td>—</td><td>—</td><td class="lft dim">默认隐藏不交易（${tot.B.weak} 个）</td></tr>
  </tbody>
</table>
</div>

<h3>全部 ${rets.length} 笔交易明细</h3>
<div class="panel" style="overflow-x:auto">
<table>
  <thead><tr><th class="lft">股票</th><th>信号日</th><th>等级</th><th>确认分</th><th>入场日</th><th>入场价</th><th>止损 / 止盈</th><th>出场日</th><th>出场价</th><th>原因</th><th>净收益</th><th>持仓</th><th>MFE</th><th>MAE</th></tr></thead>
  <tbody>${allTrades.map(tradeRow).join('')}</tbody>
</table>
</div>

<h2>四、S 信号观察（不模拟卖出，按 §17.2 口径）</h2>
<div class="cards">
  <div class="card"><div class="k">强/中 S 数量</div><div class="v">${sAgg.n}</div><div class="k">其中 20 日后收跌 ${sAgg.fwd20Neg} 个（${(sAgg.fwd20Neg / sAgg.n * 100).toFixed(0)}%）</div></div>
  <div class="card"><div class="k">平均 20 日后续涨跌</div><div class="v ${cls(sAgg.avgFwd20)}">${pct(sAgg.avgFwd20)}</div><div class="k">5 日 ${pct(sAgg.avgFwd5)} · 10 日 ${pct(sAgg.avgFwd20)}</div></div>
  <div class="card"><div class="k">平均规避回撤</div><div class="v down">${pct(sAgg.avgDD)}</div><div class="k">信号后 20 日内最大回撤</div></div>
  <div class="card"><div class="k">平均卖飞成本</div><div class="v up">${pct(sAgg.avgGain)}</div><div class="k">信号后 20 日内最大涨幅</div></div>
</div>
<div class="note">分级对照：强 S ${sByLvl.strong.n} 个（20 日收跌 ${sByLvl.strong.neg20} 个，均值 ${pct(sByLvl.strong.avgFwd20)}）vs 中 S ${sByLvl.mid.n} 个（收跌 ${sByLvl.mid.neg20} 个，均值 ${pct(sByLvl.mid.avgFwd20)}）。典型案例：五粮液 2026-04-20 中 S 后 20 日 -16.2%（规避回撤 17%）；反例：宁德时代 2026-02-27 强 S 后 20 日 +22.2%（卖飞成本 24%）——单边趋势中的 S 信号代价显著。</div>
<div class="panel" style="overflow-x:auto">
<table>
  <thead><tr><th class="lft">股票</th><th>信号日</th><th>等级</th><th>确认分</th><th>零轴</th><th>后5日</th><th>后10日</th><th>后20日</th><th>规避回撤</th><th>卖飞成本</th><th>距下一B</th></tr></thead>
  <tbody>${sObs.map(sRow).join('')}</tbody>
</table>
</div>

<h2>五、策略对照与消融实验</h2>
<div class="panel" style="overflow-x:auto">
<table>
  <thead><tr><th class="lft">股票</th><th>笔数</th><th>V3.1 完整</th><th>仅MACD+MA60</th><th>不去重(实验3)</th><th>MACD 裸策略</th><th>买入持有</th><th>V3.1 最大回撤</th></tr></thead>
  <tbody>${cmpRows.map(cmpRow).join('')}</tbody>
  <tfoot><tr style="border-top:2px solid var(--border)"><td class="lft"><b>等权平均</b></td><td><b>${rets.length}</b></td><td class="${cls(cmpAvg.v31)} num"><b>${pct(cmpAvg.v31)}</b></td><td class="${cls(cmpAvg.ma60)} num"><b>${pct(cmpAvg.ma60)}</b></td><td class="${cls(cmpAvg.noDedup)} num"><b>${pct(cmpAvg.noDedup)}</b></td><td class="${cls(cmpAvg.macdOnly)} num"><b>${pct(cmpAvg.macdOnly)}</b></td><td class="${cls(cmpAvg.buyHold)} num"><b>${pct(cmpAvg.buyHold)}</b></td><td></td></tr></tfoot>
</table>
<div class="note" style="margin-top:12px"><b>读法：</b>本样本整体偏弱市（9 股等权持有 ${pct(cmpAvg.buyHold)}），所有规则化变体均跑赢买入持有，属于"少亏"而非"赚钱"。消融方向上：三类别去重（V3.1）与不去重差异极小（${pct(cmpAvg.v31)} vs ${pct(cmpAvg.noDedup)}），KDJ/RSI 去重与否在 ${rets.length} 笔样本下无法分辨；仅趋势确认（MACD+MA60）最差，说明摆动/量能确认有边际贡献。但样本量不足以支撑任何"最优"结论（V3.1 §1.3 原则）。</div>
</div>

<h2>六、生效信号明细（强 + 中，共 ${strongMidSigs.length} 个）</h2>
<div class="panel" style="overflow-x:auto;max-height:520px;overflow-y:auto">
<table>
  <thead><tr><th class="lft">代码</th><th>日期</th><th>向</th><th>等级</th><th>确认分</th><th>零轴</th><th>MA60</th><th>价格位置</th><th>逆势</th><th>ADX</th><th>ATR比</th><th>波动层</th><th>状态</th><th class="lft">摆动事件</th></tr></thead>
  <tbody>${strongMidSigs.map(sigRow).join('')}</tbody>
</table>
</div>
<div class="sub">弱信号 ${tot.B.weak + tot.S.weak} 个与被冷却丢弃的 ${droppedTotal} 个候选见 backtest/output/signals_v31.csv（全字段）。</div>

<h2>七、对照 V3.1 验收标准的逐条自检</h2>
<div class="panel">
<table>
  <thead><tr><th class="lft">验收标准（§24）</th><th class="lft">本样本结果</th><th>判定</th></tr></thead>
  <tbody>
    <tr><td class="lft">1. 样本外保持正向期望</td><td class="lft dim">未做样本外划分（样本太小），样本内期望 ${pct(netMean, 2)}</td><td><span class="badge b-warn">待验</span></td></tr>
    <tr><td class="lft">2. Profit Factor &gt; 1</td><td class="lft dim">PF = ${num(pf, 2)}</td><td><span class="badge b-up">未达</span></td></tr>
    <tr><td class="lft">3. 扣费扣滑点后为正</td><td class="lft dim">净期望 ${pct(netMean, 2)}（毛 ${pct(grossMean, 2)}）</td><td><span class="badge b-up">未达</span></td></tr>
    <tr><td class="lft">4. 最大回撤可接受</td><td class="lft dim">每股交易回撤最深 ${pct(Math.min(...stocks.map((s) => s.equity.mdd)))}（工行/长电为正）</td><td><span class="badge b-down">通过</span></td></tr>
    <tr><td class="lft">5. 不依赖单股/单时段</td><td class="lft dim">9 股中 5 股为正贡献，未集中于单一标的</td><td><span class="badge b-down">部分通过</span></td></tr>
    <tr><td class="lft">6. 强中弱质量差异稳定</td><td class="lft dim">强 B 期望 ${pct(byLevel.strong.mean, 2)} &gt; 中 B ${pct(byLevel.mid.mean, 2)}，方向正确但强样本仅 ${byLevel.strong.n} 笔</td><td><span class="badge b-warn">方向对·样本不足</span></td></tr>
    <tr><td class="lft">7. 参数轻微变化不崩溃</td><td class="lft dim">消融三变体收益区间 ${pct(Math.min(cmpAvg.v31, cmpAvg.ma60, cmpAvg.noDedup))} ~ ${pct(Math.max(cmpAvg.v31, cmpAvg.ma60, cmpAvg.noDedup))}，未崩溃</td><td><span class="badge b-down">初步通过</span></td></tr>
    <tr><td class="lft">8. 训练/样本外无断层</td><td class="lft dim">未执行</td><td><span class="badge b-warn">待验</span></td></tr>
  </tbody>
</table>
</div>

<h2>八、后续研究方向（按 V3.1 §25 优先级 + 本次发现）</h2>
<div class="panel">
<ul>
  <li><b>止损模型（第一优先级）：</b>止损占退出原因 ${(exitReasons['止损'] / rets.length * 100).toFixed(0)}%，1.5 ATR 在高波动股上过紧（宁德两笔 -6.1%/-6.4%）。应按 V3.1 §12 跑 1.0~3.0 ATR 参数组，并按 ATR 比分层。</li>
  <li><b>止盈结构：</b>2 ATR 固定止盈截断趋势（宁德 +35% 年度只吃到 +5.7%/+6.6% 两段）。优先测试移动止盈与 MACD 反向退出的混合方案（§13.3/13.5）。</li>
  <li><b>低波动横盘股：</b>农行型标的（全年 B 全弱）需要独立规则或明确排除——建议在产品层按 ATR 比预分层，横盘层降低强信号门槛或不出信号。</li>
  <li><b>S 信号定位：</b>强/中 S 的规避回撤均值 ${pct(sAgg.avgDD)} 大于卖飞成本 ${pct(sAgg.avgGain)} 的幅度有限，建议 S 只做持仓风险提示，不进入自动交易闭环。</li>
  <li><b>扩样验证：</b>当前 9 股 1 年仅 ${rets.length} 笔，任何参数结论都需要 50+ 股、5 年以上、含样本外划分的扩展回测（V3.1 §24 原则）。</li>
</ul>
</div>

<div class="footer">
  数据文件：用户上传 9 只个股前复权日K CSV · 引擎：backtest/bs_backtest_v31.mjs（Node 18+，无依赖） · 明细导出：backtest/output/signals_v31.csv（${tot.B.strong + tot.B.mid + tot.B.weak + tot.S.strong + tot.S.mid + tot.S.weak} 信号全字段）、backtest/output/trades_v31.csv（${rets.length} 笔交易）、backtest/output/summary_v31.json<br>
  本报告为历史数据规则化研究，不构成投资建议；历史回测结果不代表未来表现。
</div>

</body>
</html>`;

fs.writeFileSync(path.resolve('docs/BS信号回测报告.html'), html, 'utf8');
console.log('报告已生成: docs/BS信号回测报告.html');
console.log(`汇总: 信号${tot.B.strong + tot.B.mid + tot.B.weak + tot.S.strong + tot.S.mid + tot.S.weak}个(强${tot.B.strong + tot.S.strong}/中${tot.B.mid + tot.S.mid}/弱${tot.B.weak + tot.S.weak}) 交易${rets.length}笔 胜率${(wins.length / rets.length * 100).toFixed(1)}% PF${num(pf, 2)}`);
