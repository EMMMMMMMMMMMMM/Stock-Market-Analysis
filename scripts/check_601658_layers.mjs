// 601658 8-28 当日：V4.2 登顶概率评分 + V4.1 周K引擎状态复盘（分层仲裁视角）
// 用法：node --import ./scripts/register-ts.mjs scripts/check_601658_layers.mjs
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));
const CODE = '601658';
const secid = `1.${CODE}`;
const emUrl = (klt, lmt) => `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=${klt}&fqt=1&lmt=${lmt}&end=20500101&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57`;

const get = async (klt, lmt) => {
  const resp = await fetch(emUrl(klt, lmt), { headers: { Referer: 'https://quote.eastmoney.com/' } });
  const j = await resp.json();
  return (j.data?.klines ?? []).map((r) => {
    const [date, open, close, high, low, volume] = r.split(',');
    return { date, open: +open, close: +close, high: +high, low: +low, volume: +volume };
  });
};

// 截断到 8-28（信号日收盘后视角，不含未来数据）
const cut = (arr) => arr.filter((i) => i.date <= '2026-08-28');
const dailyAll = await get(101, 320);
const daily = cut(dailyAll);
const weekAll = await get(102, 200);
const week = cut(weekAll);

const m = await import('../app/src/core/indicators.ts');
const resistance = await import('../app/src/core/resistance.ts');
const divergence = await import('../app/src/core/divergence.ts');
const patterns = await import('../app/src/core/patterns.ts');
const scoring = await import('../app/src/core/top_scoring.ts');

// V4.2 P2 登顶概率（截至 8-28）
const res = resistance.resistanceLevels(daily);
const pats = patterns.detectTopPatterns(daily);
const divs = divergence.topDivergences(daily);
const top = scoring.topSignal(daily, res, pats, divs);
console.log('=== V4.2 登顶概率（数据截至 2026-08-28 收盘）===');
console.log(`登顶概率 ${top.probability}（${top.grade}）→ ${top.suggestion}`);
for (const f of top.factors) console.log(`  ${f.name}: 得分${f.score} ${f.detail}`);

// V4.1 周K引擎（截至 8-28 那周——注意 8-28 周五收盘即当周收官）
const eng = m.engineWeeklySignals(week);
const engPts = eng.points ?? eng;
console.log('\n=== V4.1 周K引擎信号（截至 8-28）===');
console.log(`周K共 ${week.length} 根，信号 ${engPts.length} 条：`);
for (const s of engPts.slice(-6)) console.log(`  ${s.date} ${s.type} ${s.reason}`);

// 周K MACD 状态
const wc = week.map((i) => i.close);
const { dif, dea } = m.macdSeries(wc);
const last = week.length - 1;
console.log(`\n周K MACD：DIF ${dif[last].toFixed(3)} ${dif[last] > dea[last] ? '>' : '<'} DEA ${dea[last].toFixed(3)}（${dif[last] > dea[last] ? '多头' : '空头'}）`);

// tier41 波动分级（周级口径）
const atrW = m.atrSeries(week, 14);
const ratio = atrW[last] != null ? atrW[last] / week[last].close : null;
const tier = m.tier41(ratio);
console.log(`周ATR/close = ${(ratio * 100).toFixed(2)}% → ${tier.level} 级（tOn=${tier.tOn}）`);

// 8-28 之后实际发生的（用于对照）
console.log(`\n=== 对照：8-28 之后周K引擎新信号 ===`);
const engAll = m.engineWeeklySignals(weekAll);
for (const s of (engAll.points ?? engAll).slice(-4)) console.log(`  ${s.date} ${s.type} ${s.reason}`);
