// 风格环境研究：科技 × 银行 × 上证 × 隔夜纳指 的相关结构与对冲测算（BS信号计算逻辑.md 3P 节）
// 用途：检验"科技板块能否参考外围/指数/宏观事件/银行对冲"——量化各信息源的实测解释力
// 口径：东财日线（YYYYMMDD beg/end + UA/Referer 过 WAF）；隔夜纳指按信息可得性映射（t 日晨可得的最近一根美股收盘）
// 输出：窗口收益、同日/隔夜领先相关性、银行 beta 对冲、50/50 组合、科技最差单日归因表
// 注意：相关系数是本窗口风格切换的产物，会随 regime 变化，不可静态外推（对冲比率须滚动重估）
// 用法：node scripts/research_style_ctx.mjs [--beg 20260701] [--end 20260903]
//       [--tech 0.159142] [--bank 1.512800] [--index 1.000001] [--ndx 100.NDX]
const arg = (name, dflt) => {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const BEG = String(arg('beg', '20260701'));
const END = String(arg('end', new Date().toISOString().slice(0, 10).replaceAll('-', '')));
const TECH = String(arg('tech', '0.159142'));
const BANK = String(arg('bank', '1.512800'));
const INDEX = String(arg('index', '1.000001'));
const NDX = String(arg('ndx', '100.NDX'));
const H = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Referer: 'https://quote.eastmoney.com/' };

async function pull(secid) {
  // 多拉 7 天做收益基期（窗口收益 = BEG 前一收盘 → END，与 3P 节图表口径一致）
  const fetchBeg = (() => { const d = new Date(Date.parse(`${BEG.slice(0, 4)}-${BEG.slice(4, 6)}-${BEG.slice(6)}`) - 7 * 864e5); return d.toISOString().slice(0, 10).replaceAll('-', ''); })();
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f53&klt=101&fqt=1&beg=${fetchBeg}&end=${END}`;
  const r = await (await fetch(url, { headers: H })).json();
  if (!r?.data?.klines?.length) return null;
  const m = new Map();
  for (const s of r.data.klines) { const [d, c] = s.split(','); m.set(d, +c); }
  return m;
}
const maps = { tech: await pull(TECH), sh: await pull(INDEX), ndx: await pull(NDX), bank: await pull(BANK) };
for (const [k, v] of Object.entries(maps)) if (!v) { console.error(`拉取失败: ${k}`); process.exit(1); }

const retOf = (m, d) => { const ds = [...m.keys()].sort(); const i = ds.indexOf(d); return i > 0 ? m.get(d) / m.get(ds[i - 1]) - 1 : null; };
const ndxDates = [...maps.ndx.keys()].sort();
const overnightNdx = (t) => { const prior = ndxDates.filter((d) => d < t); return prior.length > 1 ? maps.ndx.get(prior.at(-1)) / maps.ndx.get(prior.at(-2)) - 1 : null; };

// 以 A 股交易日为基准对齐四源；收益序列从窗口首个可算日起
const allDates = [...new Set([...maps.tech.keys(), ...maps.sh.keys(), ...maps.bank.keys()])].filter((d) => d >= String(BEG).slice(0, 4) + '-' + BEG.slice(4, 6) + '-' + BEG.slice(6)).sort();
const dates = allDates.filter((d) => maps.tech.has(d) && maps.sh.has(d) && maps.bank.has(d));
const rets = dates.map((d) => ({ d, tech: retOf(maps.tech, d), sh: retOf(maps.sh, d), bank: retOf(maps.bank, d), ndxON: overnightNdx(d) })).filter((r) => r.tech != null && r.bank != null && r.sh != null);

const mean = (v) => v.reduce((s, x) => s + x, 0) / v.length;
const pearson = (xs, ys) => {
  const v = xs.map((x, i) => [x, ys[i]]).filter(([a, b]) => a != null && b != null);
  if (v.length < 8) return null;
  const mx = mean(v.map((p) => p[0])), my = mean(v.map((p) => p[1]));
  const sxy = v.reduce((s, [a, b]) => s + (a - mx) * (b - my), 0);
  const sx = Math.sqrt(v.reduce((s, [a]) => s + (a - mx) ** 2, 0)), sy = Math.sqrt(v.reduce((s, [, b]) => s + (b - my) ** 2, 0));
  return sxy / (sx * sy);
};

console.log(`窗口：${BEG} ~ ${END}（对齐后 A 股 ${rets.length} 个交易日，窗口收益 = BEG 前一收盘 → END）`);
const winRet = (m) => { const first = dates[0]; const base = [...m.keys()].filter((d) => d < first).at(-1) ?? first; return m.get([...m.keys()].filter((d) => dates.includes(d)).at(-1)) / m.get(base) - 1; };
console.log(`  科技(${TECH})：${(winRet(maps.tech) * 100).toFixed(2)}%｜银行(${BANK})：${(winRet(maps.bank) * 100).toFixed(2)}%｜上证：${(winRet(maps.sh) * 100).toFixed(2)}%｜纳指：${(winRet(maps.ndx) * 100).toFixed(2)}%`);

const S = { tech: rets.map((r) => r.tech), sh: rets.map((r) => r.sh), bank: rets.map((r) => r.bank), ndxON: rets.map((r) => r.ndxON) };
console.log(`\n同日相关：科技~上证 ${pearson(S.tech, S.sh)?.toFixed(3)}｜科技~银行 ${pearson(S.tech, S.bank)?.toFixed(3)}｜银行~上证 ${pearson(S.bank, S.sh)?.toFixed(3)}`);
console.log(`隔夜纳指→次日：→科技 ${pearson(S.tech, S.ndxON)?.toFixed(3)}｜→上证 ${pearson(S.sh, S.ndxON)?.toFixed(3)}｜→银行 ${pearson(S.bank, S.ndxON)?.toFixed(3)}`);

const pairs = S.tech.map((x, i) => [x, S.bank[i]]);
const mt = mean(pairs.map((p) => p[0])), mb = mean(pairs.map((p) => p[1]));
const cov = pairs.reduce((s, [a, b]) => s + (a - mt) * (b - mb), 0);
const vb = pairs.reduce((s, [, b]) => s + (b - mb) ** 2, 0), vt = pairs.reduce((s, [a]) => s + (a - mt) ** 2, 0);
const beta = cov / vb, r2 = (cov / Math.sqrt(vb * vt)) ** 2;
const port = rets.map((r) => 0.5 * r.tech + 0.5 * r.bank).slice(1);
const portRet = port.reduce((acc, x) => acc * (1 + x), 1) - 1;
console.log(`\n对冲：beta(科技~银行)=${beta.toFixed(3)}｜R²=${(r2 * 100).toFixed(1)}%（做空 beta×银行理论抵消方差 ${(r2 * 100).toFixed(1)}%）`);
console.log(`50/50 科技+银行 组合窗口收益：${(portRet * 100).toFixed(2)}%`);

const worst = [...rets].sort((a, b) => a.tech - b.tech).slice(0, 5);
console.log('\n科技最差 5 单日归因（上证/银行/隔夜纳指）：');
for (const w of worst) console.log(`  ${w.d}  科技 ${(w.tech * 100).toFixed(2)}%｜上证 ${(w.sh * 100).toFixed(2)}%｜银行 ${(w.bank * 100).toFixed(2)}%｜隔夜纳指 ${w.ndxON != null ? (w.ndxON * 100).toFixed(2) + '%' : '—'}`);
