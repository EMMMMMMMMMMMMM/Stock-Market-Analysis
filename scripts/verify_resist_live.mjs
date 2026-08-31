/**
 * 真实数据端到端验证：拉取腾讯前复权日K，直接运行 resistanceLevels 十路压力位计算，
 * 输出各股压力位明细（类型/价位/距离/强度/触及）供人工核对（V4.2 压力位扩展验收用）
 * 运行：node scripts/verify_resist_live.mjs
 */
import { resistanceLevels } from '../app/src/core/resistance.ts';

const CODES = ['600519', '601088', '300750', '002594'];

for (const code of CODES) {
  const sym = code.startsWith(('6')) ? `sh${code}` : `sz${code}`;
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${sym},day,,,320,qfq`;
  const j = await (await fetch(url)).json();
  const rows = j.data[sym].qfqday ?? j.data[sym].day;
  const items = rows.map((r) => ({
    date: r[0], open: +r[1], close: +r[2], high: +r[3], low: +r[4], volume: +r[5],
  }));
  const price = items.at(-1).close;
  const levels = resistanceLevels(items);
  console.log(`\n=== ${code} 现价 ${price}（${items.length} 根日K）→ ${levels.length} 条压力位 ===`);
  for (const l of levels) {
    const near = l.touchDates?.length ? ` 近触${l.touchDates.join('/')}` : '';
    console.log(
      `${String(l.distPct).padStart(6)}%  ${String(l.value).padStart(9)}  强度${String(l.strength).padStart(3)}  [${l.type}] ${l.name}${near}`,
    );
  }
}
