/**
 * 卖出协议观察窗事件顺延研究（BS信号计算逻辑.md 第 15 条③收口，2026-09-04）
 * 假设：T=2 主力回流观察窗内撞非农/FOMC 反应日时，事件日的资金流被系统性冲击扰动（全池同向、
 *       不代表机构对本股的真实判断），回流判定应顺延（跳过事件反应日、事件后再观察 2 个交易日）。
 * 数据：backtest/fundflow_cache.json（49 股 × 121 交易日资金流 + 160 日 K 线，2026-03-12 ~ 09-03，
 *       东财资金流接口历史约 120 日上限——即 3P 节"sweep 逐笔数据"）。
 * 事件日历（官方日历硬编码，北京时区反应日规则）：
 *   FOMC（Chicago Fed 2026 日历）：3/17-18、4/28-29、6/16-17、7/28-29 → 决议北京时间周四凌晨公布 →
 *     A 股反应日 = 当周四：03-19、04-30、06-18、07-30
 *   非农 NFP（BLS 日历，2026 年实际发布日非固定第一个周五）：03-06、04-03、05-08、06-05、07-02、08-07
 *     → 北京时间当晚 20:30 公布（A 股已收盘）→ 反应日 = 下一 A 股交易日：04-07（清明后）、05-11、
 *     06-08、07-03、08-10（03-06 在数据覆盖前不计）
 * 腿 1（机制检验，49 股 × 121 日 ≈ 5900 股票日）：事件反应日 vs 非事件日的
 *   a) |主力净占比| 分布与 >5% 回流触发率  b) 次日符号反转率（一日游噪声）
 *   c) mainPct → 次日个股收益的信息含量  d) 池级同向性（事件噪声的最直接特征）
 * 腿 2（逐笔 sweep，B 部分同款日线三源 S 信号 + 生产 T=2 窗）：
 *   现行协议：T 收盘卖 1/3；T+1..T+2 观察，任一日 mainPct>5% → 回流保仓至 T+5 计价；无 → T+2 收盘清 2/3
 *   顺延协议：窗含事件反应日时，观察窗顺延为最后一个事件反应日之后的连续 2 个交易日（事件日不计入），
 *             清仓时点相应顺延至窗末收盘；回流保仓仍统一 T+5 计价（可比性）
 * 预登记裁定规则：
 *   ① 机制腿无差异（事件日池级同向性与 |mainPct| 与非事件日相当、方向不一致）→ 顺延前提不成立 → 证伪
 *   ② 机制腿有差异 且 撞事件笔数 ≥8 且 顺延协议逐笔收益改善为正 且 翻转笔中顺延更准 → 才考虑落地
 *   ③ 撞事件笔数 <8 → 逐笔腿仅方向参考，以机制腿为主裁定
 * 变体 R1（2026-09-04 用户决策采纳）：事件日顺延 1 天——3R 证伪的是全跳过式顺延（跳过事件反应日、
 *   事件后重观 2 日）；采纳的温和规则为：T=2 观察窗内撞事件反应日时，观察窗延长 1 个交易日
 *   （T+1..T+3），事件日仍计入回流判定，无回流清仓顺延至 T+3 收盘（T+3 数据缺失时退化为现行口径）。
 * 用法：node --import ./scripts/register-ts.mjs backtest/research_event_defer.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { macdSeries, kdjSeries, rsiSeries } = await import(pathToFileURL(path.resolve('app/src/core/indicators.ts')).href);

const CACHE = JSON.parse(fs.readFileSync(path.resolve('backtest/fundflow_cache.json'), 'utf-8'));

// ---------- 事件日历（来源见头部注释） ----------
const FOMC_DECISION_BJ = ['2026-03-19', '2026-04-30', '2026-06-18', '2026-07-30']; // 决议公布日（北京时间凌晨）= A 股反应日
const NFP_RELEASE = ['2026-03-06', '2026-04-03', '2026-05-08', '2026-06-05', '2026-07-02', '2026-08-07']; // 美东发布日 = 北京时间当日 20:30（A 股收盘后）

// ---------- A 股交易日历（49 股 K 线日期并集去重） ----------
const calSet = new Set();
for (const s of CACHE.stocks) for (const it of s.items) calSet.add(it.date);
const CAL = [...calSet].sort();
const calIdx = new Map(CAL.map((d, i) => [d, i]));
const nextTradeDay = (d, k = 1) => { // 日历上 > d 的第 k 个交易日
  let i = calIdx.get(d); if (i == null) { i = CAL.findIndex((x) => x > d) - 1; if (i < -1) return null; }
  return CAL[i + k] ?? null;
};

// 事件反应日集合（非农 = 发布日之后的第一个 A 股交易日；FOMC = 决议日当天）
const EVENT_DAYS = new Map(); // date -> 'FOMC' | 'NFP'
for (const d of FOMC_DECISION_BJ) if (calIdx.has(d)) EVENT_DAYS.set(d, 'FOMC');
for (const d of NFP_RELEASE) { const r = nextTradeDay(d); if (r && r > '2026-03-12' && r <= '2026-09-03') EVENT_DAYS.set(r, 'NFP'); }
console.log('===== 事件反应日（A 股交易日口径，数据覆盖期内） =====');
for (const [d, t] of [...EVENT_DAYS].sort()) console.log(`  ${d} ${t}`);

// ---------- 股票数据视图 ----------
const stocks = CACHE.stocks.map((s) => {
  const closeByIdx = s.items.map((i) => i.close);
  const dateIdx = new Map(s.items.map((i, x) => [i.date, x]));
  return { name: s.name, items: s.items, ff: s.ff, closeByIdx, dateIdx };
});
const FF_FIRST = '2026-03-12';

// ================= 腿 1：机制检验 =================
console.log('\n===== 腿 1：事件反应日 vs 非事件日的资金流特征（49 股池） =====');
const obs = { ev: [], non: [] };       // {mainPct, nextMainPct, retNext, date, name}
for (const s of stocks) {
  const it = s.items;
  for (let i = 1; i < it.length - 1; i++) {
    const d = it[i].date;
    const f = s.ff[d], fn = s.ff[it[i + 1].date];
    if (!f) continue;
    obs[EVENT_DAYS.has(d) ? 'ev' : 'non'].push({
      mainPct: f.mainPct,
      nextMainPct: fn?.mainPct ?? null,
      retNext: it[i + 1].close / it[i].close - 1,
      date: d, name: s.name,
    });
  }
}
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const q = (a, p) => { const v = [...a].sort((x, y) => x - y); return v[Math.min(v.length - 1, Math.floor(p * v.length))]; };
const pearson = (xs, ys) => {
  const v = xs.map((x, i) => [x, ys[i]]).filter(([a, b]) => a != null && b != null);
  if (v.length < 8) return null;
  const mx = mean(v.map((p) => p[0])), my = mean(v.map((p) => p[1]));
  const sxy = v.reduce((s, [a, b]) => s + (a - mx) * (b - my), 0);
  const sx = Math.sqrt(v.reduce((s, [a]) => s + (a - mx) ** 2, 0)), sy = Math.sqrt(v.reduce((s, [, b]) => s + (b - my) ** 2, 0));
  return sxy / (sx * sy);
};
const feat = (list) => ({
  n: list.length,
  absMean: mean(list.map((o) => Math.abs(o.mainPct))),
  p90abs: q(list.map((o) => Math.abs(o.mainPct)), 0.9),
  reflowRate: list.filter((o) => o.mainPct > 5).length / list.length,
  outflowRate: list.filter((o) => o.mainPct < -5).length / list.length,
  flipRate: (() => { const v = list.filter((o) => o.nextMainPct != null && Math.abs(o.mainPct) > 2); return v.length ? v.filter((o) => o.mainPct * o.nextMainPct < 0).length / v.length : null; })(),
  infoCorr: pearson(list.map((o) => o.mainPct), list.map((o) => o.retNext)),
});
const fEv = feat(obs.ev), fNon = feat(obs.non);
const pct = (x) => x == null ? '—' : (x * 100).toFixed(1) + '%';
const num = (x) => x == null ? '—' : x.toFixed(3);
console.log(`特征 | 事件日 | 非事件日`);
console.log(`样本(股票日) | ${fEv.n} | ${fNon.n}`);
console.log(`|mainPct| 均值 | ${num(fEv.absMean)}pp | ${num(fNon.absMean)}pp（相对差 ${pct((fEv.absMean - fNon.absMean) / fNon.absMean)}）`);
console.log(`|mainPct| P90 | ${num(fEv.p90abs)}pp | ${num(fNon.p90abs)}pp`);
console.log(`回流触发率(>5%) | ${pct(fEv.reflowRate)} | ${pct(fNon.reflowRate)}（相对差 ${pct((fEv.reflowRate - fNon.reflowRate) / fNon.reflowRate)}）`);
console.log(`大额流出率(<-5%) | ${pct(fEv.outflowRate)} | ${pct(fNon.outflowRate)}`);
console.log(`次日符号反转率(|mainPct|>2 且 次日反号) | ${pct(fEv.flipRate)} | ${pct(fNon.flipRate)}`);
console.log(`mainPct→次日收益 信息相关 | ${num(fEv.infoCorr)} | ${num(fNon.infoCorr)}`);
// d) 池级同向性：当日 49 股 mainPct 的同号占比与均值相关性（系统性冲击 → 高同向）
const dayAgg = new Map(); // date -> {sum, n, pos}
for (const s of stocks) {
  for (const [d, f] of Object.entries(s.ff)) {
    if (!calIdx.has(d)) continue;
    if (!dayAgg.has(d)) dayAgg.set(d, { sum: 0, n: 0, pos: 0 });
    const a = dayAgg.get(d); a.sum += f.mainPct; a.n++; if (f.mainPct > 0) a.pos++;
  }
}
const sameDir = (dates) => {
  const v = dates.map((d) => dayAgg.get(d)).filter((a) => a && a.n >= 40);
  return { days: v.length, sameDirRate: mean(v.map((a) => Math.max(a.pos, a.n - a.pos) / a.n)), absDayMean: mean(v.map((a) => Math.abs(a.sum / a.n))) };
};
const evDates = [...EVENT_DAYS.keys()].sort();
const nonDates = CAL.filter((d) => d >= FF_FIRST && !EVENT_DAYS.has(d));
const sdEv = sameDir(evDates), sdNon = sameDir(nonDates);
console.log(`\n池级同向性（同号占比，>40 股日）: 事件日 ${pct(sdEv.sameDirRate)}（${sdEv.days}天） vs 非事件日 ${pct(sdNon.sameDirRate)}（${sdNon.days}天）`);
console.log(`池级 |日均值 mainPct|: 事件日 ${num(sdEv.absDayMean)}pp vs 非事件日 ${num(sdNon.absDayMean)}pp`);
// 事件日逐日明细（看是否存在个别事件日的池级冲击）
console.log('事件反应日逐日明细:');
for (const d of evDates) {
  const a = dayAgg.get(d);
  if (!a) continue;
  console.log(`  ${d} ${EVENT_DAYS.get(d)}: 池均值 ${num(a.sum / a.n)}pp 同向占比 ${pct(Math.max(a.pos, a.n - a.pos) / a.n)} n=${a.n}`);
}

// ================= 腿 2：逐笔 sweep（现行 vs 顺延） =================
console.log('\n===== 腿 2：S 信号逐笔 sweep——现行 T=2 窗 vs 事件顺延窗 =====');
// 顺延窗：跳过观察窗内的事件反应日，取最后一个事件反应日之后的连续 2 个交易日（循环防御最多 3 轮）
function deferredWindow(sigIdx) {
  let w = [CAL[sigIdx + 1], CAL[sigIdx + 2]];
  for (let r = 0; r < 3 && w.some((d) => EVENT_DAYS.has(d)); r++) {
    const lastEv = w.filter((d) => EVENT_DAYS.has(d)).at(-1);
    const i = calIdx.get(lastEv);
    w = [CAL[i + 1], CAL[i + 2]];
    if (!w[1]) return null;
  }
  return w;
}
const rows = [];
for (const s of stocks) {
  const it = s.items;
  if (it.length < 60) continue;
  const closes = it.map((i) => i.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(it);
  const rsi = rsiSeries(closes);
  for (let i = 34; i < it.length - 5; i++) {
    const srcs = [];
    if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) srcs.push('MACD');
    if (k[i] < d[i] && k[i - 1] >= d[i - 1] && k[i - 1] > 65) srcs.push('KDJ');
    const pv = rsi[i - 1], cv = rsi[i];
    if (pv != null && cv != null && cv < 70 && pv >= 70) srcs.push('RSI');
    if (!srcs.length) continue;
    const sigDate = it[i].date;
    const gi = calIdx.get(sigDate);
    if (gi == null || gi + 5 >= CAL.length) continue;
    const w1 = [CAL[gi + 1], CAL[gi + 2]];
    if (!w1[1]) continue;
    // 数据覆盖：现行窗与顺延窗的资金流、T+5 K 线
    const ffOf = (d) => s.ff[d] ?? null;
    if (!w1.every((d) => ffOf(d))) continue;
    const hit = w1.filter((d) => EVENT_DAYS.has(d));
    const w2 = hit.length ? deferredWindow(gi) : w1;
    if (!w2 || !w2.every((d) => ffOf(d))) continue;
    const closeOf = (d) => { const j = s.dateIdx.get(d); return j == null ? null : s.closeByIdx[j]; };
    const cSig = it[i].close, c5 = closeOf(CAL[gi + 5]);
    if (c5 == null) continue;
    const fwd5 = c5 / cSig - 1;
    const reflux1 = w1.some((d) => ffOf(d).mainPct > 5);
    const reflux2 = w2.some((d) => ffOf(d).mainPct > 5);
    const cExit1 = closeOf(w1[1]), cExit2 = closeOf(w2[1]);
    if (cExit1 == null || cExit2 == null) continue;
    const proto1 = (2 / 3) * (reflux1 ? fwd5 : cExit1 / cSig - 1);
    const proto2 = (2 / 3) * (reflux2 ? fwd5 : cExit2 / cSig - 1);
    // R1 变体（事件日顺延 1 天）：撞事件时观察窗延长至 T+3；T+3 数据缺失则退化为现行口径
    let w3 = w1, reflux3 = reflux1, cExit3 = cExit1;
    if (hit.length && CAL[gi + 3] && ffOf(CAL[gi + 3]) && closeOf(CAL[gi + 3]) != null) {
      w3 = [CAL[gi + 1], CAL[gi + 2], CAL[gi + 3]];
      reflux3 = w3.some((d) => ffOf(d).mainPct > 5);
      cExit3 = closeOf(CAL[gi + 3]);
    }
    const proto3 = (2 / 3) * (reflux3 ? fwd5 : cExit3 / cSig - 1);
    rows.push({ name: s.name, date: sigDate, srcs, hitEv: hit.length ? hit.map((d) => `${d}:${EVENT_DAYS.get(d)}`).join('+') : null, w1, w2, w3: w3.length === 3 ? w3 : null, reflux1, reflux2, reflux3, proto1, proto2, proto3, fwd5, flip: reflux1 !== reflux2 });
  }
}
console.log(`有效 S 信号 ${rows.length} 笔（含事件标注与现行/顺延双窗资金流）`);
const hitRows = rows.filter((r) => r.hitEv), missRows = rows.filter((r) => !r.hitEv);
console.log(`撞事件 ${hitRows.length} 笔 / 未撞 ${missRows.length} 笔`);
const statP = (list, key) => {
  const v = list.map((r) => r[key]);
  if (!v.length) return null;
  return { n: v.length, mean: mean(v), win: v.filter((x) => x > 0).length / v.length };
};
const fmtP = (st) => st ? `${st.n}笔 均${(st.mean * 100).toFixed(2)}% 正收益${Math.round(st.win * 100)}%` : '0笔';
console.log(`\n现行协议收益: 撞事件 ${fmtP(statP(hitRows, 'proto1'))} | 未撞 ${fmtP(statP(missRows, 'proto1'))} | 全部 ${fmtP(statP(rows, 'proto1'))}`);
console.log(`顺延协议收益: 撞事件 ${fmtP(statP(hitRows, 'proto2'))} | 未撞 ${fmtP(statP(missRows, 'proto2'))} | 全部 ${fmtP(statP(rows, 'proto2'))}`);
console.log(`顺延 − 现行 逐笔差: 撞事件 ${fmtP(statP(hitRows.map((r) => ({ proto2: r.proto2 - r.proto1 })), 'proto2'))} | 全部 ${fmtP(statP(rows.map((r) => ({ proto2: r.proto2 - r.proto1 })), 'proto2'))}`);
// 回流判定翻转与"事后谁更准"（真值：回流=true 应对应 fwd5>0，即保仓正确；false 应对应 fwd5≤0，即清仓正确）
const flips = hitRows.filter((r) => r.flip);
const correct1 = (r) => (r.reflux1 ? r.fwd5 > 0 : r.fwd5 <= 0);
const correct2 = (r) => (r.reflux2 ? r.fwd5 > 0 : r.fwd5 <= 0);
console.log(`\n回流判定翻转 ${flips.length} 笔（现行≠顺延）:`);
for (const r of flips) {
  console.log(`  ${r.name} ${r.date} [${r.srcs.join('/')}] 事件=${r.hitEv}: 现行回流=${r.reflux1}(${(r.proto1 * 100).toFixed(2)}% ${correct1(r) ? '判定对' : '判定错'}) 顺延回流=${r.reflux2}(${(r.proto2 * 100).toFixed(2)}% ${correct2(r) ? '判定对' : '判定错'}) fwd5=${(r.fwd5 * 100).toFixed(2)}%`);
}
if (flips.length) {
  const f1 = mean(flips.map((r) => r.proto1)), f2 = mean(flips.map((r) => r.proto2));
  console.log(`翻转笔均值: 现行 ${(f1 * 100).toFixed(2)}% vs 顺延 ${(f2 * 100).toFixed(2)}%`);
  console.log(`翻转笔判定正确率: 现行 ${Math.round(flips.filter(correct1).length / flips.length * 100)}% vs 顺延 ${Math.round(flips.filter(correct2).length / flips.length * 100)}%`);
  const dropProt = flips.filter((r) => r.reflux1 && !r.reflux2);
  const addProt = flips.filter((r) => !r.reflux1 && r.reflux2);
  console.log(`方向: 顺延撤销熔断(现行回流→顺延无) ${dropProt.length} 笔 | 顺延新增熔断(现行无→顺延回流) ${addProt.length} 笔`);
}
// 判定效应 vs 时点效应分解（撞事件 81 笔）
const hitNoRef = hitRows.filter((r) => !r.reflux1 && !r.reflux2);
const hitRefBoth = hitRows.filter((r) => r.reflux1 && r.reflux2);
console.log(`\n撞事件笔分解: 双判无回流 ${hitNoRef.length} 笔（纯时点效应：清仓从 T+2 移到顺延窗末）| 双判回流 ${hitRefBoth.length} 笔（计价相同，差=0）| 翻转 ${flips.length} 笔`);
if (hitNoRef.length) {
  const t1 = mean(hitNoRef.map((r) => r.proto1)), t2 = mean(hitNoRef.map((r) => r.proto2));
  const winRate = hitNoRef.filter((r) => r.proto2 > r.proto1).length / hitNoRef.length;
  console.log(`双判无回流笔（纯时点效应）: 现行 T+2 清仓 均${(t1 * 100).toFixed(2)}% vs 顺延窗末清仓 均${(t2 * 100).toFixed(2)}%，顺延更优占比 ${Math.round(winRate * 100)}%`);
}
// 回流判定的整体质量（撞事件笔）：各判定口径下回流组的 fwd5（回流=保仓，fwd5 应为正）
const r1 = hitRows.filter((x) => x.reflux1), r2 = hitRows.filter((x) => x.reflux2);
console.log(`回流判定质量（撞事件 81 笔）: 现行判回流 ${r1.length} 笔（fwd5 均${r1.length ? (mean(r1.map((x) => x.fwd5)) * 100).toFixed(2) : '—'}%）| 顺延判回流 ${r2.length} 笔（fwd5 均${r2.length ? (mean(r2.map((x) => x.fwd5)) * 100).toFixed(2) : '—'}%）`);
const n1 = hitRows.filter((x) => !x.reflux1), n2 = hitRows.filter((x) => !x.reflux2);
console.log(`无回流判定（清仓）组 fwd5: 现行 ${n1.length} 笔 均${n1.length ? (mean(n1.map((x) => x.fwd5)) * 100).toFixed(2) : '—'}% | 顺延 ${n2.length} 笔 均${n2.length ? (mean(n2.map((x) => x.fwd5)) * 100).toFixed(2) : '—'}%（应 ≤0 才对）`);
// 事件日资金流直接触发回流的占比（顺延实际影响的口径）
const evReflux = hitRows.filter((r) => r.reflux1);
console.log(`\n撞事件且现行判回流 ${evReflux.length} 笔（顺延对其重判）:`);
for (const r of evReflux) console.log(`  ${r.name} ${r.date}: 窗${r.w1.join('/')} 事件${r.hitEv} → 顺延窗${r.w2.join('/')} 回流=${r.reflux2} 差${((r.proto2 - r.proto1) * 100).toFixed(2)}pp`);

// ================= R1 变体：事件日顺延 1 天（2026-09-04 用户决策采纳） =================
console.log('\n===== R1 变体：事件日顺延 1 天（观察窗撞事件时延长至 T+3，事件日仍计入判定） =====');
const r1Ext = hitRows.filter((r) => r.w3); // 实际延长窗的撞事件笔（T+3 数据可用）
console.log(`R1 协议收益: 撞事件 ${fmtP(statP(hitRows, 'proto3'))}（其中实际延长窗 ${r1Ext.length} 笔，余退化现行）| 全部 ${fmtP(statP(rows, 'proto3'))}`);
console.log(`R1 − 现行 逐笔差: 撞事件 ${fmtP(statP(hitRows.map((r) => ({ d: r.proto3 - r.proto1 })), 'd'))}`);
const correct3 = (r) => (r.reflux3 ? r.fwd5 > 0 : r.fwd5 <= 0);
const flipsR1 = r1Ext.filter((r) => r.reflux3 !== r.reflux1);
console.log(`\n回流判定翻转 ${flipsR1.length} 笔（R1 窗含 T+3，只可能新增回流判定）:`);
for (const r of flipsR1) console.log(`  ${r.name} ${r.date} 事件=${r.hitEv}: 现行回流=${r.reflux1}(${(r.proto1 * 100).toFixed(2)}% ${correct1(r) ? '判定对' : '判定错'}) R1回流=${r.reflux3}(${(r.proto3 * 100).toFixed(2)}% ${correct3(r) ? '判定对' : '判定错'}) fwd5=${(r.fwd5 * 100).toFixed(2)}%`);
if (flipsR1.length) {
  console.log(`翻转笔: R1 判定对 ${flipsR1.filter(correct3).length}/${flipsR1.length}（现行 ${flipsR1.filter(correct1).length}/${flipsR1.length}）｜均值 现行 ${(mean(flipsR1.map((r) => r.proto1)) * 100).toFixed(2)}% vs R1 ${(mean(flipsR1.map((r) => r.proto3)) * 100).toFixed(2)}%`);
}
const timingR1 = r1Ext.filter((r) => !r.reflux1 && !r.reflux3);
if (timingR1.length) {
  const t1 = mean(timingR1.map((r) => r.proto1)), t3 = mean(timingR1.map((r) => r.proto3));
  console.log(`纯时点效应（双判无回流 ${timingR1.length} 笔）: 现行 T+2 清仓 均${(t1 * 100).toFixed(2)}% vs R1 T+3 清仓 均${(t3 * 100).toFixed(2)}%，R1 更优占比 ${Math.round(timingR1.filter((r) => r.proto3 > r.proto1).length / timingR1.length * 100)}%`);
}
const worstR1 = [...r1Ext].sort((a, b) => (a.proto3 - a.proto1) - (b.proto3 - b.proto1)).slice(0, 5);
console.log('R1 相对现行最差的 5 笔（风险案例定位）:');
for (const r of worstR1) console.log(`  ${r.name} ${r.date}: 现行 ${(r.proto1 * 100).toFixed(2)}% → R1 ${(r.proto3 * 100).toFixed(2)}%（差 ${((r.proto3 - r.proto1) * 100).toFixed(2)}pp）`);

// ================= 导出 =================
const out = {
  events: Object.fromEntries([...EVENT_DAYS].sort()),
  mechanism: { ev: fEv, non: fNon, poolSameDir: { ev: sdEv, non: sdNon }, evDaysDetail: evDates.map((d) => ({ date: d, type: EVENT_DAYS.get(d), dayMean: dayAgg.get(d)?.sum / dayAgg.get(d)?.n, n: dayAgg.get(d)?.n })) },
  sweep: {
    total: rows.length, hit: hitRows.length,
    proto1: { hit: statP(hitRows, 'proto1'), miss: statP(missRows, 'proto1'), all: statP(rows, 'proto1') },
    proto2: { hit: statP(hitRows, 'proto2'), miss: statP(missRows, 'proto2'), all: statP(rows, 'proto2') },
    diff: { hit: statP(hitRows.map((r) => ({ d: r.proto2 - r.proto1 })), 'd'), all: statP(rows.map((r) => ({ d: r.proto2 - r.proto1 })), 'd') },
    flips: flips.map((r) => ({ name: r.name, date: r.date, srcs: r.srcs, hitEv: r.hitEv, reflux1: r.reflux1, reflux2: r.reflux2, correct1: correct1(r), correct2: correct2(r), proto1: r.proto1, proto2: r.proto2, fwd5: r.fwd5 })),
    flipStats: { n: flips.length, correct1: flips.length ? flips.filter(correct1).length / flips.length : null, correct2: flips.length ? flips.filter(correct2).length / flips.length : null, meanProto1: flips.length ? mean(flips.map((r) => r.proto1)) : null, meanProto2: flips.length ? mean(flips.map((r) => r.proto2)) : null },
    timingEffect: { n: hitNoRef.length, meanProto1: hitNoRef.length ? mean(hitNoRef.map((r) => r.proto1)) : null, meanProto2: hitNoRef.length ? mean(hitNoRef.map((r) => r.proto2)) : null, deferBetterRate: hitNoRef.length ? hitNoRef.filter((r) => r.proto2 > r.proto1).length / hitNoRef.length : null },
    reflowQuality: { cur: { n: r1.length, fwd5: r1.length ? mean(r1.map((x) => x.fwd5)) : null }, def: { n: r2.length, fwd5: r2.length ? mean(r2.map((x) => x.fwd5)) : null }, noReflowCur: { n: n1.length, fwd5: n1.length ? mean(n1.map((x) => x.fwd5)) : null }, noReflowDef: { n: n2.length, fwd5: n2.length ? mean(n2.map((x) => x.fwd5)) : null } },
    r1: {
      rule: '事件日顺延 1 天：T=2 观察窗撞事件反应日时延长至 T+3，事件日仍计入回流判定，无回流清仓顺延至 T+3 收盘',
      hit: statP(hitRows, 'proto3'), all: statP(rows, 'proto3'),
      diff: statP(hitRows.map((r) => ({ d: r.proto3 - r.proto1 })), 'd'),
      extended: r1Ext.length,
      flips: { n: flipsR1.length, correctR1: flipsR1.length ? flipsR1.filter(correct3).length / flipsR1.length : null, correctCur: flipsR1.length ? flipsR1.filter(correct1).length / flipsR1.length : null, meanProto1: flipsR1.length ? mean(flipsR1.map((r) => r.proto1)) : null, meanProto3: flipsR1.length ? mean(flipsR1.map((r) => r.proto3)) : null },
      timing: { n: timingR1.length, meanProto1: timingR1.length ? mean(timingR1.map((r) => r.proto1)) : null, meanProto3: timingR1.length ? mean(timingR1.map((r) => r.proto3)) : null },
      worst: worstR1.map((r) => ({ name: r.name, date: r.date, proto1: r.proto1, proto3: r.proto3, diff: r.proto3 - r.proto1 })),
    },
    rows: rows.map((r) => ({ name: r.name, date: r.date, srcs: r.srcs, hitEv: r.hitEv, reflux1: r.reflux1, reflux2: r.reflux2, reflux3: r.reflux3, proto1: r.proto1, proto2: r.proto2, proto3: r.proto3, fwd5: r.fwd5 })),
  },
};
fs.writeFileSync(path.resolve('backtest/output_v33/research_event_defer.json'), JSON.stringify(out, null, 2));
console.log('\n已导出: backtest/output_v33/research_event_defer.json');
