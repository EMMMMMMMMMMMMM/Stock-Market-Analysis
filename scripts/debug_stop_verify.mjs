/** 临时调试：逐周追踪 verifyWeekly 状态机与引擎对拍分歧（用完即删） */
import fs from 'node:fs';
import path from 'node:path';
import { engineWeeklySignals, stopWatchStep, STOP_EXIT_REASONS } from '../app/src/core/indicators.ts';

const DATA_DIR = path.resolve(import.meta.dirname, '..', 'backtest/data15');
const file = process.argv[2];
const focus = process.argv[3] ?? null; // 关注周（YYYY-MM-DD），空则自动取首个分歧周

function readCsv(f) {
  const raw = fs.readFileSync(path.join(DATA_DIR, f), 'utf8').replace(/^\uFEFF/, '');
  return raw.trim().split(/\r?\n/).slice(1).map((l) => {
    const p = l.split(',');
    return { date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5] };
  });
}
function toWeekly(bars) {
  const out = [];
  let cur = null, prevDow = null;
  for (const b of bars) {
    const dow = new Date(b.date + 'T00:00:00').getDay();
    if (prevDow == null || dow < prevDow) { if (cur) out.push(cur); cur = { ...b }; }
    else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; }
    prevDow = dow;
  }
  if (cur) out.push(cur);
  return out;
}

const week = toWeekly(readCsv(file)).slice(-320);
const eng = engineWeeklySignals(week);
const stopTrades = eng.trades.filter((t) => STOP_EXIT_REASONS.includes(t.exitReason));
console.log('== 引擎止损类交易 ==');
for (const t of stopTrades) console.log(`  entry ${t.entryDate} @${t.entryPrice} → exit ${t.exitDate} @${t.exitPrice} (${t.exitReason})`);

// 与 verifyWeekly 同构的逐周模拟，但记录每步明细
let state = null;
const trace = [];
const ctxOver = { todayOpen: null };
for (let w = 0; w < week.length; w++) {
  const wd = week[w];
  const hist = week.slice(0, w);
  const barA = { ...wd, high: wd.open, low: wd.open, close: wd.open, volume: 0 };
  const engA = engineWeeklySignals([...hist, barA]);
  const stepA = stopWatchStep(state, { open: engA.openTrade, trades: engA.trades, price: wd.open, today: wd.date, todayOpen: wd.open });
  const rec = { week: wd.date, o: wd.open, h: wd.high, l: wd.low, c: wd.close,
    engA: engA.openTrade ? { e: engA.openTrade.entryDate, s: engA.openTrade.stop } : null, stepA: { st: stepA.state, a: stepA.action } };
  state = stepA.state;
  let stopLoop = false;
  if (stepA.action.kind === 'gap') { trace.push({ ...rec, gap: true }); stopLoop = true; }
  if (!stopLoop && state) {
    const barB = { ...wd, high: Math.max(wd.open, wd.low), low: Math.min(wd.open, wd.low), close: wd.low };
    const engB = engineWeeklySignals([...hist, barB]);
    const stepB = stopWatchStep(state, { open: engB.openTrade, trades: engB.trades, price: wd.low, today: wd.date, ...ctxOver });
    rec.engB = engB.openTrade ? { e: engB.openTrade.entryDate, s: engB.openTrade.stop } : null;
    rec.stepB = { st: stepB.state, a: stepB.action };
    state = stepB.state;
    if (stepB.action.kind === 'hit') { rec.hitB = true; stopLoop = true; }
  }
  if (!stopLoop && state) {
    const engC = engineWeeklySignals([...hist, wd]);
    const stepC = stopWatchStep(state, { open: engC.openTrade, trades: engC.trades, price: wd.close, today: wd.date, ...ctxOver });
    rec.engC = engC.openTrade ? { e: engC.openTrade.entryDate, s: engC.openTrade.stop } : null;
    rec.stepC = { st: stepC.state, a: stepC.action };
    state = stepC.state;
    if (stepC.action.kind === 'hit') rec.hitC = true;
  }
  trace.push(rec);
}

// 定位关注窗口：给定 focus 周或首个引擎止损交易的 exitDate 前后 3 周
const anchor = focus ?? stopTrades[0]?.exitDate ?? null;
if (anchor) {
  const idx = trace.findIndex((r) => r.week === anchor);
  const lo = Math.max(0, idx - 3), hi = Math.min(trace.length, idx + 4);
  console.log(`\n== 逐周追踪 ${anchor} 前后 ==`);
  for (const r of trace.slice(lo, hi)) {
    console.log(`W ${r.week} O:${r.o} H:${r.h} L:${r.l} C:${r.c}`);
    console.log(`   ①engA.open=${r.engA ? `${r.engA.e}@${r.engA.s}` : 'null'} → ${JSON.stringify(r.stepA.a)} state=${JSON.stringify(r.stepA.st)}`);
    if (r.stepB) console.log(`   ②engB.open=${r.engB ? `${r.engB.e}@${r.engB.s}` : 'null'} → ${JSON.stringify(r.stepB.a)}${r.hitB ? '  ← HIT' : ''}`);
    if (r.stepC) console.log(`   ③engC.open=${r.engC ? `${r.engC.e}@${r.engC.s}` : 'null'} → ${JSON.stringify(r.stepC.a)}${r.hitC ? '  ← HIT' : ''}`);
    if (r.gap) console.log('   ← GAP(跳过②③)');
  }
}
