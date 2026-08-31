/**
 * 分时买点错位排查脚本：拉取真实腾讯分时数据，跑 intradaySignals + tIdxCN 槽位映射，
 * 对照信号槽位与数据点槽位是否一致（V4.2 · 600519 14:15 买点错位排查）
 */
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const { intradaySignals } = await import('../app/src/core/indicators.ts');
const { tIdxCN } = await import('../app/src/core/intradayAxis.ts');

const sym = 'sh600519';
const j = await (await fetch(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${sym}`)).json();
const node = j.data[sym];
const rows = node.data.data;
const qt = node.qt[sym];
const prevClose = +qt[4];

const items = [];
let prevCumVol = 0;
// 与 fetchIntraday 修复同口径：过滤 15:00 后的盘后点（腾讯接口收盘后追加）
const liveRows = rows.filter((row) => row.slice(0, 4) <= '1500');
for (const row of liveRows) {
  const [t, p, cumVol, cumAmount] = row.split(' ');
  const price = +p;
  const volume = Math.max(0, +cumVol - prevCumVol);
  prevCumVol = +cumVol;
  const avg = +cumVol > 0 ? +cumAmount / (+cumVol * 100) : price;
  items.push({ time: `${t.slice(0, 2)}:${t.slice(2)}`, price, avg: +avg.toFixed(3), volume, prevClose });
}

console.log('昨收:', prevClose, '总点数:', items.length);
console.log('首点:', items[0].time, '末点:', items[items.length - 1].time);
const after = items.filter((i) => i.time > '15:00');
console.log('15:00后盘后点数:', after.length, after.length ? `(${after[0].time}~${after[after.length - 1].time})` : '');

// 槽位重复检测：多个数据点挂到同一槽位（>15:00 钳制或数据密度异常）
const slotCount = new Map();
for (const it of items) {
  const s = tIdxCN(it.time);
  slotCount.set(s, (slotCount.get(s) ?? 0) + 1);
}
const dup = [...slotCount.entries()].filter(([, n]) => n > 1);
console.log('重复槽位:', dup.length ? dup.map(([s, n]) => `槽${s}×${n}`).join(', ') : '无');

// 逐分钟连续性检测：相邻点时间差应恒为 1 分钟
const gaps = [];
for (let i = 1; i < items.length; i++) {
  const toMin = (t) => +t.slice(0, 2) * 60 + +t.slice(3, 5);
  const d = toMin(items[i].time) - toMin(items[i - 1].time);
  if (d !== 1) gaps.push(`${items[i - 1].time}→${items[i].time}(+${d}分)`);
}
console.log('时间跳变:', gaps.length ? gaps.join(', ') : '无');

// 信号与数据点槽位对照
const sigs = intradaySignals(items);
console.log('\n信号数:', sigs.length);
for (const s of sigs) {
  const st = tIdxCN(s.time);
  const hit = items.find((i) => i.time === s.time);
  console.log(
    `${s.time} ${s.type} price=${s.price.toFixed(2)} 槽位=${st} ` +
    `${hit ? `该分钟数据价=${hit.price.toFixed(2)}(${(((hit.price - prevClose) / prevClose) * 100).toFixed(2)}%)` : '!!无对应数据点'} | ${s.reason}`,
  );
}

// 14:00~14:30 密集区间的数据与信号对照
console.log('\n--- 14:00~14:30 数据点（价格偏离%）---');
for (const it of items) {
  if (it.time >= '14:00' && it.time <= '14:30') {
    const sig = sigs.find((s) => s.time === it.time);
    console.log(
      `${it.time} ${(((it.price - prevClose) / prevClose) * 100).toFixed(2)}% vol=${it.volume}` +
      (sig ? `  <<< ${sig.type} 信号(${sig.reason})` : ''),
    );
  }
}
