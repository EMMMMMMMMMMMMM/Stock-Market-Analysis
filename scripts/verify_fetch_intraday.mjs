/**
 * 端到端验证：直接导入前端真实 fetchIntraday 代码
 * 1. 盘后污染过滤：腾讯接口收盘后追加 15:06~15:30 点 → 应只返回 09:30~15:00
 * 2. 板块量纲：科创板（688/689）累计量单位是"股"、主板/创业板是"手"（×100），
 *    均价算错 100 倍会把分时 y 轴窗口撑到满 ±20% 涨跌停（688981 实测反馈）
 */
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const { fetchIntraday } = await import('../app/src/api/market.ts');

for (const code of ['600519', '601088', '000001', '688981', '688111', '300750', '920009']) {
  const items = await fetchIntraday(code);
  const times = items.map((i) => i.time);
  const bad = items.filter((i) => i.time > '15:00');
  const early = items.filter((i) => i.time < '09:30');
  console.log(
    `${code}: 点数=${items.length} 首=${times[0]} 末=${times[times.length - 1]} ` +
    `盘后点=${bad.length} 盘前点=${early.length}`,
  );
  if (bad.length) console.log(`  !! 盘后污染: ${bad.map((b) => b.time).join(',')}`);
  // 均价线端点应为全天真实 VWAP（盘后点不再污染累计额；板块量纲正确）
  const last = items[items.length - 1];
  console.log(`  末点: price=${last.price} avg=${last.avg} prevClose=${last.prevClose}`);
  // 均价与现价应同量纲（科创板按"手"算会差 100 倍）：偏离应 < 涨跌停幅度
  const devPct = Math.abs(last.avg - last.price) / last.price * 100;
  if (devPct > 15) console.log(`  !! 均价量纲异常: avg=${last.avg} 偏离现价 ${devPct.toFixed(1)}%`);
}
