/**
 * 中证500 PIT 研究共享工具。
 * 仅服务回测研究，不进入 app/server 生产路径。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildAll, buildWeekMaps, readCsv, stat, toWeekly, DATA_DIR } from './portfolio/signals.mjs';
import { fetchDailyBarsBatchFromNeon } from '../scripts/migration/neon/neonDataSource.mjs';

export const CSI_DIR = path.resolve('backtest/data500pit');
export const SPLIT_NAMES = ['development', 'validation', 'sealedHoldout'];
export const L3_CONFIG = Object.freeze({ K: 10, maxPositions: 8, initialCash: 1_000_000, tWeight: 0.5, ma40: 40, stopAtr: 2.5, timeExit: 20, tRule: 'k3/j5' });

export function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 对排序后的文件内容做单一聚合哈希，避免在报告中重复写入 1000 条哈希。 */
export function sha256Files(files) {
  const hash = crypto.createHash('sha256');
  for (const file of [...files].sort()) {
    hash.update(path.basename(file));
    hash.update(fs.readFileSync(file));
  }
  return hash.digest('hex');
}

export function loadMembership() {
  const file = path.join(CSI_DIR, 'membership.json');
  const data = readJson(file);
  const byCode = new Map();
  for (const row of data.members) {
    if (!byCode.has(row.code)) byCode.set(row.code, []);
    byCode.get(row.code).push(row);
  }
  for (const rows of byCode.values()) rows.sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  return { ...data, byCode, file };
}

/** 调整日收市后生效：当日仍取旧名单，因此调入端严格小于确认日，调出端含当日。 */
export function membershipAt(intervals, date) {
  return intervals?.find((r) => r.effectiveFrom < date && (r.effectiveTo == null || r.effectiveTo >= date)) ?? null;
}

export function splitOf(date, split) {
  for (const name of SPLIT_NAMES) {
    const [from, to] = split[name];
    if (date >= from && date <= to) return name;
  }
  return null;
}

function barsFromCompact(data) {
  const at = Object.fromEntries(data.cols.map((c, i) => [c, i]));
  return data.rows.map((r) => ({
    date: r[at.date], open: r[at.open], high: r[at.high], low: r[at.low],
    close: r[at.close], volume: r[at.volume], amount: r[at.amount],
  }));
}

export function loadCsiStocks(membership = loadMembership()) {
  const files = fs.readdirSync(CSI_DIR).filter((f) => /^\d{6}\.json$/.test(f)).sort();
  return files.map((file) => {
    const data = readJson(path.join(CSI_DIR, file));
    const daily = barsFromCompact(data);
    const bars = toWeekly(daily);
    const { weekEnd } = buildWeekMaps(daily);
    const cands = buildAll(bars, data.meta.code);
    for (const sig of cands) sig.asOf = daily[weekEnd[sig.i]].date;
    return {
      code: data.meta.code, name: data.meta.name, industry: data.meta.industry ?? 'unknown',
      daily, bars, cands, intervals: membership.byCode.get(data.meta.code) ?? [],
      weekEndDates: weekEnd.map((i) => daily[i].date),
      dateIdx: new Map(daily.map((b, i) => [b.date, i])),
    };
  });
}

/** 异步云端版中证 500 股票加载器（兼容已清理本地个股 JSON，自动穿透 Neon 主库 + 中证 500 专库） */
export async function loadCsiStocksAsync(membership = loadMembership(), codesFilter = null) {
  const localFiles = fs.readdirSync(CSI_DIR).filter((f) => /^\d{6}\.json$/.test(f)).sort();
  if (localFiles.length > 0 && !codesFilter) return loadCsiStocks(membership);
  const indMap = fs.existsSync(path.join(CSI_DIR, 'industry_map.json')) ? readJson(path.join(CSI_DIR, 'industry_map.json')) : {};
  const allCodes = codesFilter ? [...new Set(codesFilter)] : [...membership.byCode.keys()].sort();
  const items = allCodes.map((code) => {
    const iv = membership.byCode.get(code);
    const metaInd = indMap[code];
    return {
      code,
      name: iv?.[0]?.name || metaInd?.name || code,
      industry: typeof metaInd === 'string' ? metaInd : (metaInd?.industry || 'unknown'),
    };
  });
  const batch = await fetchDailyBarsBatchFromNeon({ codes: allCodes, adjust: 'tr' });
  const out = [];
  for (const item of items) {
    const res = batch.get(item.code);
    const daily = (res?.rows || []).map((r) => ({
      date: r.date, open: Number(r.open), high: Number(r.high), low: Number(r.low),
      close: Number(r.close), volume: Number(r.volume || 0), amount: Number(r.amount || 0),
    }));
    if (daily.length === 0) continue;
    const bars = toWeekly(daily);
    const { weekEnd } = buildWeekMaps(daily);
    const cands = buildAll(bars, item.code);
    for (const sig of cands) sig.asOf = daily[weekEnd[sig.i]].date;
    out.push({
      code: item.code, name: item.name || item.code, industry: indMap[item.code] ?? item.industry ?? 'unknown',
      daily, bars, cands, intervals: membership.byCode.get(item.code) ?? [],
      weekEndDates: weekEnd.map((i) => daily[i].date),
      dateIdx: new Map(daily.map((b, i) => [b.date, i])),
    });
  }
  return out;
}

export function loadMa40Gate() {
  const idxFile = fs.readdirSync(DATA_DIR).find((f) => /^idx_000300_.*_日K_总回报\.csv$/.test(f));
  if (!idxFile) throw new Error('缺少沪深300总回报指数文件');
  const weekly = toWeekly(readCsv(idxFile));
  const out = new Array(weekly.length).fill(null);
  let sum = 0;
  for (let i = 0; i < weekly.length; i++) {
    sum += weekly[i].close;
    if (i >= 40) sum -= weekly[i - 40].close;
    if (i >= 39) out[i] = sum / 40;
  }
  return {
    idxFile,
    aboveAt(date) {
      const i = weekly.findIndex((b) => b.date > date);
      const j = (i < 0 ? weekly.length : i) - 1;
      return j >= 0 && out[j] != null && weekly[j].close > out[j];
    },
  };
}

export function compactStat(values) {
  const s = stat(values.filter(Number.isFinite));
  return s ? { n: s.n, winRate: s.wr, mean: s.mean, pf: s.pf } : { n: 0, winRate: null, mean: null, pf: null };
}

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/** 股票×年份双向 Bayesian 簇重采样，固定种子保证报告可复现。 */
export function twoWayClusterMean(rows, valueFn, reps = 1000, seed = 500) {
  const clean = rows.map((r) => ({ r, v: valueFn(r) })).filter((x) => Number.isFinite(x.v));
  if (!clean.length) return { mean: null, ci95: [null, null], effectiveN: 0, stockN: 0, yearN: 0 };
  const stocks = [...new Set(clean.map((x) => x.r.code))];
  const years = [...new Set(clean.map((x) => x.r.asOf.slice(0, 4)))];
  const random = mulberry32(seed);
  const draws = [];
  for (let k = 0; k < reps; k++) {
    const sw = new Map(stocks.map((x) => [x, -Math.log(Math.max(random(), 1e-12))]));
    const yw = new Map(years.map((x) => [x, -Math.log(Math.max(random(), 1e-12))]));
    let weighted = 0, weight = 0;
    for (const x of clean) {
      const w = sw.get(x.r.code) * yw.get(x.r.asOf.slice(0, 4));
      weighted += x.v * w; weight += w;
    }
    draws.push(weighted / weight);
  }
  draws.sort((a, b) => a - b);
  const mean = clean.reduce((a, x) => a + x.v, 0) / clean.length;
  const lo = draws[Math.floor(reps * 0.025)], hi = draws[Math.floor(reps * 0.975)];
  const half = (hi - lo) / 2;
  const variance = mean > 0 && mean < 1 ? mean * (1 - mean) : clean.reduce((a, x) => a + (x.v - mean) ** 2, 0) / clean.length;
  const effectiveN = half > 0 ? Math.min(clean.length, variance * (1.96 / half) ** 2) : clean.length;
  return { mean, ci95: [lo, hi], effectiveN, stockN: stocks.length, yearN: years.length, method: `股票×年份双向Bayesian簇重采样，${reps}次，seed=${seed}` };
}

export function summarizeTrades(rows, returnField = 'netReturn') {
  const closed = rows.filter((r) => r.status === 'closed');
  const falseCi = twoWayClusterMean(closed, (r) => r.falseStart ? 1 : 0);
  return {
    rawN: rows.length, hitN: closed.length, openN: rows.length - closed.length,
    falseStartN: closed.filter((r) => r.falseStart).length,
    stockN: new Set(rows.map((r) => r.code)).size,
    effectiveN: falseCi.effectiveN,
    returns: compactStat(closed.map((r) => r[returnField])),
    touched1RRate: closed.length ? closed.filter((r) => r.touched1R).length / closed.length : null,
    falseStartRate: falseCi.mean, falseStartClusterCI95: falseCi.ci95,
    clusterMethod: falseCi.method,
  };
}

export function quantiles(values) {
  const a = values.filter(Number.isFinite).sort((x, y) => x - y);
  const q = (p) => a.length ? a[Math.min(a.length - 1, Math.floor((a.length - 1) * p))] : null;
  return { n: a.length, p10: q(.1), p25: q(.25), median: q(.5), p75: q(.75), p90: q(.9) };
}

const TECH = new Set(['半导体', '软件开发', '计算机设备', '通信设备', '光学光电子', '消费电子', '电池', '光伏设备', '电子元件', '互联网服务', '通信服务', '游戏']);
const RETAIL = new Set(['一般零售', '专业连锁', '电商', '旅游零售']);

export function directionOf(industry) {
  if (industry?.includes('银行')) return '银行';
  if (TECH.has(industry)) return '科技';
  if (RETAIL.has(industry)) return '零售';
  return null;
}

const SEASONS = ['DJF', 'JFM', 'FMA', 'MAM', 'AMJ', 'JJA', 'JAS', 'ASO', 'SON', 'OND', 'NDJ'];
function seasonRange(key) {
  const [ys, season] = key.split('-');
  const y = +ys, i = SEASONS.indexOf(season);
  const startMonth = i === 0 ? 12 : i;
  const startYear = i === 0 ? y - 1 : y;
  const endMonth0 = startMonth + 2;
  const endYear = startYear + Math.floor((endMonth0 - 1) / 12);
  const endMonth = (endMonth0 - 1) % 12 + 1;
  const last = new Date(Date.UTC(endYear, endMonth, 0)).toISOString().slice(0, 10);
  return [`${startYear}-${String(startMonth).padStart(2, '0')}-01`, last];
}

export function loadWarmEvents() {
  const data = readJson(path.resolve('backtest/data15enso/roni.json'));
  return data.events.filter((e) => e.type === 'warm').map((e) => {
    const [from] = seasonRange(e.startSeason);
    const [, to] = seasonRange(e.endSeason);
    return { ...e, from, to };
  });
}

export function warmEventAt(date, events) { return events.find((e) => date >= e.from && date <= e.to) ?? null; }

export function groupReport(rows, keyFn, limit = Infinity) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyFn(row) ?? 'unknown';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.entries()].map(([key, list]) => ({ key, ...summarizeTrades(list) }))
    .sort((a, b) => b.rawN - a.rawN || String(a.key).localeCompare(String(b.key), 'zh-Hans-CN')).slice(0, limit);
}
