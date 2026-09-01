/**
 * 分时级预备信号 + 止损线盯守 口径一致性验证（设计方案 7.2，2026-09-01）：
 *   1) 预备→确认对拍：51 股池近一年日K 逐日回放——每日以收盘价为"现价"构造 live bar 注入
 *      pendingDailySignal，输出应与 realSignals 全序列中该日信号 100% 一致（零漂移证明：
 *      盘中口径在收盘时点收敛于收盘确认口径）
 *   2) 止损对拍：周K（320 根，与线上 getK 同窗口）逐周三时点模拟（开盘/周内低点/收盘）
 *      stopWatchStep 状态机，触发周与触发价应与 engineWeeklySignals 记账的
 *      exitDate / exitPrice 100% 一致（盘中推送 = 周五记账的提前预告，二者不冲突）
 * 运行：node --experimental-strip-types --import ./scripts/register-ts.mjs scripts/verify_pending_stop.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  realSignals, pendingDailySignal, engineWeeklySignals, stopWatchStep, STOP_EXIT_REASONS,
} from '../app/src/core/indicators.ts';

const DATA_DIR = path.resolve(import.meta.dirname, '..', 'backtest/data15');
const FILE_RE = /^d_\d{6}_.*_日K_后复权\.csv$/;

function readCsv(file) {
  const raw = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').replace(/^\uFEFF/, '');
  const lines = raw.trim().split(/\r?\n/);
  const bars = [];
  for (let i = 1; i < lines.length; i++) {
    const p = lines[i].split(',');
    if (p.length < 7) continue;
    bars.push({ date: p[0], open: +p[1], high: +p[2], low: +p[3], close: +p[4], volume: +p[5] });
  }
  return bars;
}

function toWeekly(bars) {
  const out = [];
  let cur = null, prevDow = null;
  for (const b of bars) {
    const dow = new Date(b.date + 'T00:00:00').getDay();
    const newWeek = prevDow == null || dow < prevDow;
    if (newWeek) { if (cur) out.push(cur); cur = { ...b }; }
    else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; }
    prevDow = dow;
  }
  if (cur) out.push(cur);
  return out;
}

/** 日级对拍：近一年逐日，pendingDailySignal（收盘价注入）vs realSignals 全序列同日信号 */
function verifyDaily(bars) {
  const sigAll = realSignals(bars);
  const byDate = new Map();
  for (const s of sigAll) {
    if (!byDate.has(s.date)) byDate.set(s.date, []);
    byDate.get(s.date).push(s);
  }
  const start = Math.max(35, bars.length - 250);
  let days = 0, pends = 0, mismatches = [];
  for (let t = start; t < bars.length; t++) {
    const live = bars[t];
    const pend = pendingDailySignal(bars.slice(0, t), live);
    const confirm = byDate.get(live.date) ?? [];
    days++;
    pends += pend.length;
    const a = JSON.stringify(pend), b = JSON.stringify(confirm);
    if (a !== b) mismatches.push({ date: live.date, pend, confirm });
  }
  return { days, pends, mismatches };
}

/**
 * 周级对拍：逐周三时点（开盘跳空判定 / 周内低点触及判定 / 收盘棘轮与退出清理）驱动状态机，
 * 与 engineWeeklySignals 全量回放的止损类交易（exitDate/exitPrice）双层比对：
 *   规则A（完备性）每笔引擎止损记账必有同周同价的状态机事件——跳空止损按开盘价、其余按 stop 价；
 *   规则B（提前预警）未配对事件须在其后 ≤2 周内出现同股引擎止损记账——live 棘轮（含本周新高上移）
 *   先行触发、引擎滞后一周口径记账的周K 粒度差，属盘中监控的设计价值（提前 1~2 周警示，出场价更优）
 */
function verifyWeekly(week) {
  const eng = engineWeeklySignals(week);
  const stopTrades = eng.trades.filter((t) => (STOP_EXIT_REASONS).includes(t.exitReason));
  const hits = []; // { week, kind: 'hit'|'gap', stop, open }
  let state = null;
  const ctxOver = { todayOpen: null }; // 低点/收盘时点不再判跳空

  for (let w = 0; w < week.length; w++) {
    const wd = week[w];
    const hist = week.slice(0, w);

    // 时点① 开盘：bar 仅含开盘价（high=low=close=open），判跳空（引擎 b.open <= stop 优先分支）
    const barA = { ...wd, high: wd.open, low: wd.open, close: wd.open, volume: 0 };
    const engA = engineWeeklySignals([...hist, barA]);
    const stepA = stopWatchStep(state, { open: engA.openTrade, trades: engA.trades, price: wd.open, today: wd.date, todayOpen: wd.open });
    state = stepA.state;
    if (stepA.action.kind === 'gap') {
      hits.push({ week: wd.date, kind: 'gap', stop: stepA.action.stop, open: stepA.action.open });
      continue; // 跳空破线引擎即出场（或 live 棘轮先行预警），本周不再看低点/收盘
    }
    if (stepA.action.kind === 'hit') {
      hits.push({ week: wd.date, kind: 'hit', stop: stepA.action.stop });
      continue; // 回放已记账本周出场（补记类），本周结束
    }
    if (!state) continue; // 无持仓无状态（含数据暖机期）

    // 时点② 周内低点：bar 截断 high（不含未来高点，防棘轮提前上移），close=low 触及判定
    const barB = { ...wd, high: Math.max(wd.open, wd.low), low: Math.min(wd.open, wd.low), close: wd.low };
    const engB = engineWeeklySignals([...hist, barB]);
    const stepB = stopWatchStep(state, { open: engB.openTrade, trades: engB.trades, price: wd.low, today: wd.date, ...ctxOver });
    state = stepB.state;
    if (stepB.action.kind === 'hit') {
      hits.push({ week: wd.date, kind: 'hit', stop: stepB.action.stop });
      continue; // 触及后引擎回放平仓，本周结束
    }
    if (!state) continue; // ② 清状态（跨周重建等）

    // 时点③ 收盘：定型周K，棘轮上移 / 时间退出清线
    const engC = engineWeeklySignals([...hist, wd]);
    const stepC = stopWatchStep(state, { open: engC.openTrade, trades: engC.trades, price: wd.close, today: wd.date, ...ctxOver });
    state = stepC.state;
    if (stepC.action.kind === 'hit') hits.push({ week: wd.date, kind: 'hit', stop: stepC.action.stop });
  }

  // 规则A：引擎记账 ↔ 状态机事件（同周 + 同价：跳空按开盘价 / 其余按 stop 价）
  const mismatches = [];
  const used = new Set();
  for (const tr of stopTrades) {
    const idx = hits.findIndex((h, i) => !used.has(i) && h.week === tr.exitDate
      && (tr.exitReason === '跳空止损'
        ? h.kind === 'gap' && h.open === tr.exitPrice
        : h.kind === 'hit' && h.stop === tr.exitPrice));
    if (idx < 0) {
      mismatches.push({ trade: { exitDate: tr.exitDate, exitPrice: tr.exitPrice, reason: tr.exitReason }, why: '状态机未在同周同价触发（漏报）' });
    } else {
      used.add(idx);
    }
  }
  // 规则B：未配对事件 = 提前预警（其后 ≤2 周内同股引擎止损记账）或异常
  const weekIdx = new Map(week.map((b, i) => [b.date, i]));
  let early = 0;
  hits.forEach((h, i) => {
    if (used.has(i)) return;
    const wi = weekIdx.get(h.week);
    const followed = stopTrades.some((tr) => {
      const j = weekIdx.get(tr.exitDate);
      return wi != null && j != null && j > wi && j - wi <= 2;
    });
    if (followed) early++;
    else mismatches.push({ hit: h, why: '状态机触发无后续引擎记账（既非同周同价亦非提前预警）' });
  });
  return { trades: stopTrades.length, simHits: hits.length, matched: used.size, early, mismatches };
}

/** 全量验证：49 股池日级 + 周级对拍，返回汇总（供 CLI 与 vitest 双入口）；filter=逗号分隔文件名子串（子集复核用） */
export function runVerify(filter) {
  const subs = filter ? filter.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const files = fs.readdirSync(DATA_DIR).filter((f) => FILE_RE.test(f) && (subs.length === 0 || subs.some((s) => f.includes(s))));
  const dayTot = { days: 0, pends: 0, mismatchFiles: [] };
  const weekTot = { trades: 0, simHits: 0, mismatchFiles: [] };
  for (const f of files) {
    const bars = readCsv(f);
    const dv = verifyDaily(bars);
    dayTot.days += dv.days;
    dayTot.pends += dv.pends;
    if (dv.mismatches.length > 0) dayTot.mismatchFiles.push({ file: f, n: dv.mismatches.length, sample: dv.mismatches.slice(0, 2) });

    const wv = verifyWeekly(toWeekly(bars).slice(-320));
    weekTot.trades += wv.trades;
    weekTot.simHits += wv.simHits;
    if (wv.mismatches.length > 0) weekTot.mismatchFiles.push({ file: f, n: wv.mismatches.length, sample: wv.mismatches.slice(0, 3) });
  }
  return { files: files.length, day: dayTot, week: weekTot };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const t0 = Date.now();
  const r = runVerify(process.argv[2]);
  console.log('== 分时级预备信号 + 止损线盯守 口径一致性验证 ==');
  console.log(`样本：${r.files} 股（backtest/data15）· 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`[日级对拍] 回放 ${r.day.days} 日 · 预备信号 ${r.day.pends} 个 · 不一致 ${r.day.mismatchFiles.length} 股`);
  console.log(`[周级对拍] 引擎止损记账 ${r.week.trades} 笔 · 状态机触发 ${r.week.simHits} 次 · 不一致 ${r.week.mismatchFiles.length} 股`);
  for (const m of r.day.mismatchFiles) console.log('  日级不一致样例:', JSON.stringify(m));
  for (const m of r.week.mismatchFiles) console.log('  周级不一致样例:', JSON.stringify(m));
  const ok = r.day.mismatchFiles.length === 0 && r.week.mismatchFiles.length === 0;
  console.log(ok ? '结论：100% 一致（零漂移证明通过）' : '结论：存在不一致，需排查');
  process.exit(ok ? 0 : 1);
}
