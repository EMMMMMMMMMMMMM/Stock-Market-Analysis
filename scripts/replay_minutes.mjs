/**
 * 分时 BS 信号回放分析（3O ④ 首版：31 天回补样本）：
 *   读 data/minutes 下全部文件 → intradaySignals 逐日回放 → 信号点条件收益 vs 全点基线 → 净贡献表。
 *   - 收益窗：+15min / +30min / 当日收盘 / 次日开盘（klt5 粒度下按根数换算，混杂 1 分钟当日文件自动识别 granularity）
 *   - B 收益=(未来价-P)/P；S 收益=(P-未来价)/P（S 的贡献=避开跌幅）；双边摩擦默认 0.15% 可配
 *   - 分组：信号类型（B/S）×触发源（MACD/KDJ/RSI）×时段（早盘/盘中/尾盘）
 *   - 基线：同日全部分钟点的同窗平均收益（信号条件是否优于随机点）
 *   - 尾盘信号的当日窗/次日窗按实际可得数据计算，窗口不足自动降样本并标注 n
 * 运行：node scripts/replay_minutes.mjs [--fee 0.0015] [--json out.json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const { intradaySignals } = await import('../app/src/core/indicators.ts');

const args = process.argv.slice(2);
const feeIdx = args.indexOf('--fee');
const FEE = feeIdx >= 0 ? +args[feeIdx + 1] : 0.0015; // 双边摩擦（佣金+印花税+滑点估计）
const jsonIdx = args.indexOf('--json');
const JSON_OUT = jsonIdx >= 0 ? args[jsonIdx + 1] : null;

const DATA_DIR = path.resolve(import.meta.dirname, '..', 'data', 'minutes');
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

/* ---------- 逐日回放 ---------- */
const WINDOWS = [
  { key: '+15min', minutes: 15 },
  { key: '+30min', minutes: 30 },
  { key: '当日收盘', minutes: null },
  { key: '次日开盘', minutes: null },
];

const records = []; // 每条：{ code, date, time, type, sources, period, win, retPct }
const stats = { days: 0, signals: 0 };

for (const [code, days] of byCode) {
  for (let di = 0; di < days.length; di++) {
    const d = days[di];
    if (!Array.isArray(d.items) || d.items.length < 15) continue;
    stats.days++;
    const idxOf = new Map(d.items.map((it, i) => [it.time, i]));
    const nextDay = days[di + 1] ?? null;
    const nextOpen = nextDay && nextDay.items.length ? nextDay.items[0].price : null;
    const step = d.granularity; // 根步长（分钟）

    // 基线：全点同窗收益（存 sum/cnt 聚合，全局汇总时加权平均——按天 Map 覆盖会只剩末日值）
    for (const w of WINDOWS) {
      const n = w.minutes ? Math.round(w.minutes / step) : null;
      let sum = 0, cnt = 0;
      for (let i = 0; i < d.items.length; i++) {
        const future = w.minutes ? d.items[i + n]?.price : (w.key === '当日收盘' ? d.items[d.items.length - 1].price : nextOpen);
        if (future == null) continue;
        sum += (future - d.items[i].price) / d.items[i].price;
        cnt++;
      }
      if (cnt > 0) records.push({ kind: 'baseline', code, date: d.date, win: w.key, sum, cnt });
    }

    // 信号回放
    for (const sig of intradaySignals(d.items)) {
      stats.signals++;
      const i = idxOf.get(sig.time);
      if (i == null) continue;
      const period = sig.time < '10:30' ? '早盘' : sig.time >= '14:30' ? '尾盘' : '盘中';
      for (const w of WINDOWS) {
        const n = w.minutes ? Math.round(w.minutes / step) : null;
        const future = w.minutes ? d.items[i + n]?.price : (w.key === '当日收盘' ? d.items[d.items.length - 1].price : nextOpen);
        if (future == null) continue;
        const dir = sig.type === 'B' ? 1 : -1;
        const retPct = (dir * (future - sig.price)) / sig.price;
        records.push({
          kind: 'signal', code, date: d.date, time: sig.time, type: sig.type,
          sources: sig.sources ?? [], period, win: w.key, retPct,
        });
      }
    }
  }
}

/* ---------- 汇总 ---------- */
const pct = (x) => (x * 100).toFixed(3) + '%';
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);

function agg(rows, keyFn) {
  const g = new Map();
  for (const r of rows) {
    const k = keyFn(r);
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(r.retPct);
  }
  return g;
}

const signalRows = records.filter((r) => r.kind === 'signal');
const baselineRows = records.filter((r) => r.kind === 'baseline');
const baseByWin = new Map();
for (const r of baselineRows) {
  const b = baseByWin.get(r.win) ?? { sum: 0, cnt: 0 };
  b.sum += r.sum; b.cnt += r.cnt;
  baseByWin.set(r.win, b);
}

const lines = [];
lines.push(`===== 分时 BS 信号回放分析（${stats.days} 股日 · ${stats.signals} 信号 · 摩擦双边 ${pct(FEE)}）=====`);
lines.push('');

// 1) 按窗口 × 信号类型
lines.push('── 净贡献总表（扣摩擦后 vs 基线） ──');
lines.push('窗口      类型  n     平均毛收益   扣摩擦净     胜率     同窗基线    优于基线');
for (const w of WINDOWS) {
  const base = baseByWin.has(w.key) ? baseByWin.get(w.key).sum / baseByWin.get(w.key).cnt : NaN;
  for (const type of ['B', 'S']) {
    const rows = signalRows.filter((r) => r.win === w.key && r.type === type);
    if (!rows.length) continue;
    const rets = rows.map((r) => r.retPct);
    const net = mean(rets) - FEE;
    const win = rets.filter((x) => x > 0).length / rets.length;
    lines.push(
      `${w.key.padEnd(8)} ${type}    ${String(rets.length).padEnd(5)} ${pct(mean(rets)).padEnd(11)} ${pct(net).padEnd(11)} ${(win * 100).toFixed(0).padStart(3)}%    ${pct(base).padEnd(10)} ${(net > base ? '是' : '否').padStart(6)}`,
    );
  }
}
lines.push('');

// 2) B 信号按触发源（3O 归因重点：RSI 极端阈值 vs KDJ 轻度超卖）
lines.push('── B 信号按触发源（+15min / 当日收盘） ──');
lines.push('触发源   窗口        n     扣摩擦净     胜率');
for (const src of ['MACD', 'KDJ', 'RSI']) {
  for (const wk of ['+15min', '当日收盘']) {
    const rows = signalRows.filter((r) => r.type === 'B' && r.win === wk && r.sources.includes(src));
    if (!rows.length) continue;
    const rets = rows.map((r) => r.retPct);
    lines.push(`${src.padEnd(8)} ${wk.padEnd(11)} ${String(rets.length).padEnd(5)} ${pct(mean(rets) - FEE).padEnd(11)} ${((rets.filter((x) => x > 0).length / rets.length) * 100).toFixed(0)}%`);
  }
}
lines.push('');

// 3) B 信号按时段
lines.push('── B 信号按时段（当日收盘） ──');
for (const p of ['早盘', '盘中', '尾盘']) {
  const rows = signalRows.filter((r) => r.type === 'B' && r.win === '当日收盘' && r.period === p);
  if (!rows.length) continue;
  const rets = rows.map((r) => r.retPct);
  lines.push(`${p}  n=${rets.length}  扣摩擦净=${pct(mean(rets) - FEE)}  胜率=${((rets.filter((x) => x > 0).length / rets.length) * 100).toFixed(0)}%`);
}
lines.push('');

// 4) 分股 B 信号（当日收盘）
lines.push('── B 信号分股（当日收盘） ──');
for (const [code, rets] of agg(signalRows.filter((r) => r.type === 'B' && r.win === '当日收盘'), (r) => r.code)) {
  lines.push(`${code}  n=${rets.length}  扣摩擦净=${pct(mean(rets) - FEE)}  胜率=${((rets.filter((x) => x > 0).length / rets.length) * 100).toFixed(0)}%`);
}
lines.push('');

// 5) 极值样本（人工复核用：B 当日收盘最差/最好各 5 条）
lines.push('── B·当日收盘 最差 5 条（人工复核噪声） ──');
const bClose = signalRows.filter((r) => r.type === 'B' && r.win === '当日收盘').sort((a, b) => a.retPct - b.retPct);
for (const r of bClose.slice(0, 5)) lines.push(`${r.date} ${r.code} ${r.time} ${r.sources.join('+')} ${pct(r.retPct)}`);
lines.push('── B·当日收盘 最好 5 条 ──');
for (const r of bClose.slice(-5).reverse()) lines.push(`${r.date} ${r.code} ${r.time} ${r.sources.join('+')} ${pct(r.retPct)}`);

const out = lines.join('\n');
console.log(out);

if (JSON_OUT) {
  fs.writeFileSync(JSON_OUT, JSON.stringify({ generatedAt: new Date().toISOString(), fee: FEE, stats, records, baseline: Object.fromEntries(baseByWin) }, null, 2), 'utf8');
  console.log(`\n明细已存 ${JSON_OUT}`);
}
