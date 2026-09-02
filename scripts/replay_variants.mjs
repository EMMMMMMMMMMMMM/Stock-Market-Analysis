/**
 * 分时 BS 信号参数敏感性探索（3O ④ 续：阈值极端化 + 共振过滤，验证"纯观察层"结论是否可定稿）：
 *   在 replay_minutes.mjs 同一数据层上跑参数变体，统一与全点基线、默认参数对照——
 *   变体信号逻辑与 intradaySignals 同构（MACD/KDJ/RSI 三源 + 33 分钟暖机 + 15 分钟同向冷却 +
 *   同分钟多空齐现中性），仅阈值/过滤不同，保证与首版结论可比。
 * 变体：
 *   A 默认（对照基线复刻）   B KDJ 阈值 35→25（真超卖）
 *   C KDJ 阈值 35→20        D RSI 30→20（极端超卖）
 *   E 共振 ≥2 源             F 排除 KDJ-only（触发源含 MACD 或 RSI）
 *   G KDJ 25 + RSI 20 双极端  H E + 早盘限定（<10:30）
 * 运行：node scripts/replay_variants.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const { macdSeries, kdjSeries, rsiSeries } = await import('../app/src/core/indicators.ts');

const DATA_DIR = path.resolve(import.meta.dirname, '..', 'data', 'minutes');
const FEE = 0.0015;

/* ---------- 参数化信号引擎（与 intradaySignals 逐条同构，仅阈值/过滤可变） ---------- */
function paramSignals(items, opt) {
  const { kdjTh = 35, rsiTh = 30, minSources = 1, excludeKdjOnly = false, morningOnly = false } = opt;
  if (items.length < 15) return [];
  const closes = items.map((i) => i.price);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(items.map((i) => ({ date: i.time, open: i.price, close: i.price, high: i.price, low: i.price, volume: i.volume })));
  const rsi = rsiSeries(closes);
  const COOLDOWN = 15;
  let lastB = -Infinity, lastS = -Infinity;
  const pts = [];
  for (let i = 1; i < items.length; i++) {
    const b = [], s = [];
    if (i >= 33) {
      if (dif[i] > dea[i] && dif[i - 1] <= dea[i - 1]) b.push('MACD');
      if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) s.push('MACD');
    }
    if (k[i] > d[i] && k[i - 1] <= d[i - 1] && k[i - 1] < kdjTh) b.push('KDJ');
    if (k[i] < d[i] && k[i - 1] >= d[i - 1] && k[i - 1] > 100 - kdjTh) s.push('KDJ');
    const prev = rsi[i - 1], cur = rsi[i];
    if (prev != null && cur != null) {
      if (cur > rsiTh && prev <= rsiTh) b.push('RSI');
      if (cur < 100 - rsiTh && prev >= 100 - rsiTh) s.push('RSI');
    }
    if (b.length > 0 && s.length > 0) continue; // 多空同现中性（与原实现一致）
    if (b.length > 0) {
      if (b.length < minSources) continue;
      if (excludeKdjOnly && b.every((x) => x === 'KDJ')) continue;
      if (morningOnly && items[i].time >= '10:30') continue; // 早盘限定：仅统计 <10:30 分钟
      if (i - lastB < COOLDOWN) continue;
      lastB = i;
      pts.push({ i, time: items[i].time, type: 'B', price: items[i].price, sources: b });
    } else if (s.length > 0) {
      if (s.length < minSources) continue;
      if (excludeKdjOnly && s.every((x) => x === 'KDJ')) continue;
      if (morningOnly && items[i].time >= '10:30') continue; // 早盘限定：仅统计 <10:30 分钟
      if (i - lastS < COOLDOWN) continue;
      lastS = i;
      pts.push({ i, time: items[i].time, type: 'S', price: items[i].price, sources: s });
    }
  }
  return pts;
}

/* ---------- 数据层（与 replay_minutes 相同） ---------- */
const byCode = new Map();
for (const code of fs.readdirSync(DATA_DIR)) {
  const dir = path.join(DATA_DIR, code);
  if (!fs.statSync(dir).isDirectory()) continue;
  const days = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  byCode.set(code, days.map((f) => {
    const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    return { ...d, granularity: d.granularity ?? 1 };
  }));
}

const VARIANTS = [
  { key: 'A 默认（对照）', opt: {} },
  { key: 'B KDJ 35→25', opt: { kdjTh: 25 } },
  { key: 'C KDJ 35→20', opt: { kdjTh: 20 } },
  { key: 'D RSI 30→20', opt: { rsiTh: 20 } },
  { key: 'E 共振≥2源', opt: { minSources: 2 } },
  { key: 'F 排除KDJ-only', opt: { excludeKdjOnly: true } },
  { key: 'G KDJ25+RSI20', opt: { kdjTh: 25, rsiTh: 20 } },
  { key: 'H 共振≥2+早盘', opt: { minSources: 2, morningOnly: true } },
];

const WINS = [
  { key: '+30min', minutes: 30 },
  { key: '当日收盘', minutes: null },
];

const pct = (x) => (x * 100).toFixed(3) + '%';
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);

/* ---------- 逐变体回放 ---------- */
const lines = [];
lines.push(`===== 分时 BS 参数敏感性（${[...byCode.values()].flat().length} 股日 · 摩擦双边 ${pct(FEE)}）=====`);
lines.push('');

// 基线（全点同窗）
const baseByWin = new Map();
for (const [, days] of byCode) {
  for (let di = 0; di < days.length; di++) {
    const d = days[di];
    if (!Array.isArray(d.items) || d.items.length < 15) continue;
    const nextDay = days[di + 1] ?? null;
    const nextOpen = nextDay && nextDay.items.length ? nextDay.items[0].price : null;
    for (const w of WINS) {
      const n = w.minutes ? Math.round(w.minutes / d.granularity) : null;
      const b = baseByWin.get(w.key) ?? { sum: 0, cnt: 0 };
      for (let i = 0; i < d.items.length; i++) {
        const future = w.minutes ? d.items[i + n]?.price : (w.key === '当日收盘' ? d.items[d.items.length - 1].price : nextOpen);
        if (future == null) continue;
        b.sum += (future - d.items[i].price) / d.items[i].price;
        b.cnt++;
      }
      baseByWin.set(w.key, b);
    }
  }
}
const baseOf = (wk) => baseByWin.has(wk) ? baseByWin.get(wk).sum / baseByWin.get(wk).cnt : NaN;
lines.push(`全点基线：+30min ${pct(baseOf('+30min'))} · 当日收盘 ${pct(baseOf('当日收盘'))}`);
lines.push('');

lines.push('── B 信号（重点）──');
lines.push('变体               +30min: n/净/胜率        当日收盘: n/净/胜率');
for (const v of VARIANTS) {
  const rets = { '+30min': [], '当日收盘': [] };
  for (const [, days] of byCode) {
    for (let di = 0; di < days.length; di++) {
      const d = days[di];
      if (!Array.isArray(d.items) || d.items.length < 15) continue;
      const idxOf = new Map(d.items.map((it, i) => [it.time, i]));
      for (const sig of paramSignals(d.items, v.opt)) {
        if (sig.type !== 'B') continue;
        const i = idxOf.get(sig.time);
        if (i == null) continue;
        for (const w of WINS) {
          const n = w.minutes ? Math.round(w.minutes / d.granularity) : null;
          const future = w.minutes ? d.items[i + n]?.price : d.items[d.items.length - 1].price;
          if (future == null) continue;
          rets[w.key].push((future - sig.price) / sig.price);
        }
      }
    }
  }
  const cell = (wk) => {
    const a = rets[wk];
    if (!a.length) return '  --/--/--';
    return `${String(a.length).padStart(3)}/${pct(mean(a) - FEE).padStart(8)}/${((a.filter((x) => x > 0).length / a.length) * 100).toFixed(0).padStart(2)}%`;
  };
  lines.push(`${v.key.padEnd(18)} ${cell('+30min')}      ${cell('当日收盘')}`);
}
lines.push('');

lines.push('── S 信号（对照，贡献=避开跌幅）──');
lines.push('变体               +30min: n/净/胜率        当日收盘: n/净/胜率');
for (const v of VARIANTS) {
  const rets = { '+30min': [], '当日收盘': [] };
  for (const [, days] of byCode) {
    for (let di = 0; di < days.length; di++) {
      const d = days[di];
      if (!Array.isArray(d.items) || d.items.length < 15) continue;
      const idxOf = new Map(d.items.map((it, i) => [it.time, i]));
      for (const sig of paramSignals(d.items, v.opt)) {
        if (sig.type !== 'S') continue;
        const i = idxOf.get(sig.time);
        if (i == null) continue;
        for (const w of WINS) {
          const n = w.minutes ? Math.round(w.minutes / d.granularity) : null;
          const future = w.minutes ? d.items[i + n]?.price : d.items[d.items.length - 1].price;
          if (future == null) continue;
          rets[w.key].push((sig.price - future) / sig.price);
        }
      }
    }
  }
  const cell = (wk) => {
    const a = rets[wk];
    if (!a.length) return '  --/--/--';
    return `${String(a.length).padStart(3)}/${pct(mean(a) - FEE).padStart(8)}/${((a.filter((x) => x > 0).length / a.length) * 100).toFixed(0).padStart(2)}%`;
  };
  lines.push(`${v.key.padEnd(18)} ${cell('+30min')}      ${cell('当日收盘')}`);
}

console.log(lines.join('\n'));
