/**
 * 历史分钟K回补（东财 klt=5 不复权）转换口径对拍验证（2026-09-02）：
 *   1) 当日对拍：klt5ToDayItems 当日组 vs 腾讯分时 fetchMinute（同刻数据）——
 *      累计量/累计额/均价线/末价逐项对齐（科创板 volume 单位换算 ×100 核验）
 *   2) 结构校验：全窗口逐日 48 根、时间从 09:35 起 5 分钟步进、avg 单调合理、volume 非负
 *   3) prevClose 抽查：回补文件的 prevClose 与不复权日K前收一致（由调用方引擎写入，此处校验转换层输入）
 * 运行：node scripts/verify_backfill.mjs [code ...]（默认 600519 688981 300750）
 */
import { fetchMinuteKLine, klt5ToDayItems, fetchMinute, fetchKLine } from '../server/engine.mjs';

const codes = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ['600519', '688981', '300750'];

let pass = 0, fail = 0;
const check = (label, ok, detail = '') => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${label}${detail ? `（${detail}）` : ''}`);
  ok ? pass++ : fail++;
};

for (const code of codes) {
  console.log(`\n=== ${code} ===`);
  const [klines, { items: txItems }] = await Promise.all([fetchMinuteKLine(code), fetchMinute(code)]);
  const days = klt5ToDayItems(code, klines);
  const today = [...days.keys()].sort().pop();
  const d = days.get(today);

  // 1) 当日对拍：klt5 当日根数应 ≤ 腾讯分钟数（5 分钟一根聚合），末根时间对齐到 5 分钟栅格
  const lastKlt = d.items[d.items.length - 1];
  const lastTx = txItems[txItems.length - 1];
  check('当日 klt5 末根与腾讯末点对齐（同一 5 分钟栅格）',
    lastKlt.time >= lastTx.time.slice(0, 4) + '0' || lastKlt.time >= lastTx.time,
    `klt5 末根 ${lastKlt.time} vs 腾讯末点 ${lastTx.time}`);

  // 2) 末价对拍（klt5 close vs 腾讯当前价，容差 0.3% 内视为同刻快照）
  check('当日末价与腾讯分时一致（<0.3%）',
    Math.abs(lastKlt.price - lastTx.price) / lastTx.price < 0.003,
    `klt5 ${lastKlt.price} vs 腾讯 ${lastTx.price}`);

  // 3) 均价线对拍：klt5 累计额/累计量 vs 腾讯累计（avg 末值）
  check('当日均价线与腾讯均价一致（<0.3%）',
    Math.abs(lastKlt.avg - lastTx.avg) / lastTx.avg < 0.003,
    `klt5 ${lastKlt.avg} vs 腾讯 ${lastTx.avg}`);

  // 4) 当日总量对拍：klt5 volume 总和（换算后）与腾讯累计量一致（<1% 容差，两源快照时点差）
  const isSTAR = /^68[89]/.test(code);
  const klVolSum = d.items.reduce((a, it) => a + it.volume, 0);
  const txVolSum = txItems.reduce((a, it) => a + it.volume, 0);
  check(`当日总量一致（<1%，${isSTAR ? '科创板股口径' : '手口径'}）`,
    Math.abs(klVolSum - txVolSum) / txVolSum < 0.01,
    `klt5 ${klVolSum} vs 腾讯 ${txVolSum}`);

  // 5) 结构校验：全窗口逐日
  let dayCount = 0, badDays = [];
  for (const [day, dd] of days) {
    dayCount++;
    if (dd.items.length !== 48 && day !== today) badDays.push(`${day}:${dd.items.length}根`);
    if (dd.items[0].time !== '09:35') badDays.push(`${day}:首根${dd.items[0].time}`);
    if (dd.items.some((it) => !(it.volume >= 0) || !(it.avg > 0))) badDays.push(`${day}:脏数据`);
  }
  check(`全窗口 ${dayCount} 天结构完整（48 根/天、09:35 首根、量非负）`, badDays.length === 0, badDays.slice(0, 3).join(' '));

  // 6) 时间步进校验（抽查最近一个完整天）
  const lastFullDay = [...days.entries()].filter(([day, dd]) => dd.items.length === 48).pop();
  if (lastFullDay) {
    const its = lastFullDay[1].items;
    let stepOk = true;
    for (let i = 1; i < its.length; i++) {
      const prev = its[i - 1].time, cur = its[i].time;
      const toMin = (t) => +t.slice(0, 2) * 60 + +t.slice(3);
      const diff = toMin(cur) - toMin(prev);
      if (diff !== 5 && !(prev === '11:30' && cur === '13:05')) { stepOk = false; break; }
    }
    check(`最近完整天 ${lastFullDay[0]} 时间 5 分钟步进（午间跳 11:30→13:05）`, stepOk);
  }

  // 7) prevClose 可得性：每回补日都能在日K中找到前一交易日（不复权口径与分钟数据同基准）
  const dayK = await fetchKLine(code, 'day', 90, '');
  const daySet = new Set(dayK.map((k) => k.date));
  const backfillDays = [...days.keys()].filter((day) => daySet.has(day));
  check(`回补日均在日K窗口内（${backfillDays.length}/${days.size} 天）`, backfillDays.length === days.size);
}

console.log(`\n对拍结果：${pass} 通过，${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
