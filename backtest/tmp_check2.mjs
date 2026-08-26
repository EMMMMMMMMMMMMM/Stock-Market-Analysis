async function kline(tx, fq, begin, end) {
  const p = `${tx},day,${begin},${end},640,${fq}`;
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${p}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  const d = j.data[tx];
  return { day: d.day, hfqday: d.hfqday, qfqday: d.qfqday };
}

(async () => {
  const r = await kline('sh600036', '', '2021-08-01', '2021-08-20');
  console.log('直连主机 web.ifzq.gtimg.cn 招商银行 2021-08-06 → 08-13:');
  const day = r.day, hfq = r.hfqday || [];
  const i6d = day.findIndex((x) => x[0] === '2021-08-06');
  const i13d = day.findIndex((x) => x[0] === '2021-08-13');
  const i6h = hfq.findIndex((x) => x[0] === '2021-08-06');
  const i13h = hfq.findIndex((x) => x[0] === '2021-08-13');
  if (i13d > 0 && i6d >= 0) console.log(`day(不复权): ${day[i6d][2]} → ${day[i13d][2]}  周收益 ${((day[i13d][2] / day[i6d][2] - 1) * 100).toFixed(3)}%`);
  if (i13h > 0 && i6h >= 0) console.log(`hfq:        ${hfq[i6h][2]} → ${hfq[i13h][2]}  周收益 ${((hfq[i13h][2] / hfq[i6h][2] - 1) * 100).toFixed(3)}%`);
  if (i6d >= 0 && i6h >= 0) console.log(`08-06 比值 hfq/day = ${(hfq[i6h][2] / day[i6d][2]).toFixed(5)}`);
  if (i13d >= 0 && i13h >= 0) console.log(`08-13 比值 hfq/day = ${(hfq[i13h][2] / day[i13d][2]).toFixed(5)}`);
  // qfq 对比
  const q = r.qfqday || [];
  const i6q = q.findIndex((x) => x[0] === '2021-08-06');
  const i13q = q.findIndex((x) => x[0] === '2021-08-13');
  if (i13q > 0 && i6q >= 0) console.log(`qfq:        ${q[i6q][2]} → ${q[i13q][2]}  周收益 ${((q[i13q][2] / q[i6q][2] - 1) * 100).toFixed(3)}%`);
  // 除权日检测：2021-07-15 前后 day 序列
  const r2 = await kline('sh600036', '', '2021-07-08', '2021-07-22');
  console.log('\n招行 2021-07 除权日前后 day 收盘（检测分红缺口）:');
  for (const x of r2.day) console.log(' ', x[0], x[2]);
  const r3 = await kline('sh600036', 'hfq', '2021-07-08', '2021-07-22');
  console.log('同窗口 hfq 收盘:');
  for (const x of r3.hfqday) console.log(' ', x[0], x[2]);
})();
