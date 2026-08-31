/**
 * 端到端验证：直接导入前端真实 fetchIntraday 代码，验证 600519 分时数据
 * 已过滤盘后污染点（腾讯接口收盘后追加 15:06~15:30 点 → 应只返回 09:30~15:00）
 */
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const { fetchIntraday } = await import('../app/src/api/market.ts');

for (const code of ['600519', '601088', '000001']) {
  const items = await fetchIntraday(code);
  const times = items.map((i) => i.time);
  const bad = items.filter((i) => i.time > '15:00');
  const early = items.filter((i) => i.time < '09:30');
  console.log(
    `${code}: 点数=${items.length} 首=${times[0]} 末=${times[times.length - 1]} ` +
    `盘后点=${bad.length} 盘前点=${early.length}`,
  );
  if (bad.length) console.log(`  !! 盘后污染: ${bad.map((b) => b.time).join(',')}`);
  // 均价线端点应为全天真实 VWAP（盘后点不再污染累计额）
  const last = items[items.length - 1];
  console.log(`  末点: price=${last.price} avg=${last.avg} prevClose=${last.prevClose}`);
}
