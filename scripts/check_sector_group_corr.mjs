// 关联板块联动性验证：先从东财板块清单按名称自动发现 BK 代码，再拉板块指数日K算相关矩阵
// 验证「大金融（银行/证券/保险）」「科技（半导体/软件/通信/消费电子）」组内联动是否显著高于跨组
// 用法：node scripts/check_sector_group_corr.mjs

// 带重试的 fetch（东财接口偶发断连）
const fetchRetry = async (url, tries = 3) => {
  for (let i = 1; i <= tries; i++) {
    try {
      return await fetch(url, { headers: { Referer: 'https://quote.eastmoney.com/' } });
    } catch (e) {
      if (i === tries) throw e;
      await new Promise((r) => setTimeout(r, 800 * i));
    }
  }
};

const WANT = ['银行', '证券', '保险', '半导体', '软件开发', '通信设备', '消费电子', '光伏设备', '酿酒行业', '中药', '煤炭行业', '汽车整车'];

// 第一步：拉全量行业板块清单（push2 主机不通时走延迟主机 push2delay；单页上限 100，自动翻页）
const LIST_HOSTS = ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com'];
let allBoards = null;
for (const host of LIST_HOSTS) {
  try {
    const all = [];
    for (let pn = 1; pn <= 8; pn++) {
      const resp = await fetchRetry(`${host}/api/qt/clist/get?pn=${pn}&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3&fs=m:90+t:2&fields=f3,f12,f14`);
      const j = await resp.json();
      const diff = j.data?.diff ?? [];
      all.push(...diff);
      if (all.length >= (j.data?.total ?? 0) || diff.length === 0) break;
    }
    if (all.length > 0) { allBoards = all; break; }
  } catch { /* 换下一个主机 */ }
}
if (!allBoards) { console.error('板块清单拉取失败'); process.exit(1); }
console.log(`行业板块共 ${allBoards.length} 个`);
const byName = new Map(allBoards.map((b) => [b.f14, b.f12]));

const BOARDS = [];
for (const name of WANT) {
  // 一级行业名可能带分级后缀（如 银行Ⅱ），先精确匹配再前缀匹配
  const code = byName.get(name) ?? [...byName.entries()].find(([n]) => n.startsWith(name))?.[1];
  if (code) BOARDS.push([code, name]);
  else console.log(`未找到板块: ${name}`);
}

// 第二步：拉各板块指数日K（近300交易日）
const klineUrl = (secid, lmt) => `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1&lmt=${lmt}&end=20500101&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57`;
const series = {};
for (const [code, label] of BOARDS) {
  const resp = await fetchRetry(klineUrl(`90.${code}`, 300));
  const j = await resp.json();
  if (!j.data?.klines) { console.log(`${label}(${code}) 拉取失败`); continue; }
  if (j.data.name !== label) console.log(`⚠ 名称校验不符: 请求${label} 返回${j.data.name}`);
  const closeByDate = {};
  for (const r of j.data.klines) {
    const [date, , close] = r.split(',');
    closeByDate[date] = +close;
  }
  series[code] = closeByDate;
}

const valid = BOARDS.filter(([c]) => series[c]);
const dates = Object.keys(series[valid[0][0]]).filter((d) => valid.every(([c]) => series[c][d] != null)).sort();
console.log(`\n对齐交易日 ${dates.length} 天（${dates[0]} ~ ${dates.at(-1)}）`);

// 日收益率
const rets = {};
for (const [code] of valid) {
  const arr = [];
  for (let i = 1; i < dates.length; i++) arr.push(series[code][dates[i]] / series[code][dates[i - 1]] - 1);
  rets[code] = arr;
}
const corr = (x, y) => {
  const n = x.length;
  const mx = x.reduce((a, b) => a + b, 0) / n, my = y.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (x[i] - mx) * (y[i] - my);
    sxx += (x[i] - mx) ** 2;
    syy += (y[i] - my) ** 2;
  }
  return sxy / Math.sqrt(sxx * syy);
};

console.log('\n=== 日收益率相关矩阵（近一年）===');
const short = (l) => l.replace('行业', '').slice(0, 4);
console.log('            ' + valid.map(([, l]) => short(l).padStart(6)).join(''));
for (const [c1, l1] of valid) {
  console.log(`${short(l1).padEnd(10)} ${valid.map(([c2]) => corr(rets[c1], rets[c2]).toFixed(2).padStart(6)).join('')}`);
}

// 组内 vs 跨组
const groups = {
  '大金融': ['银行', '证券', '保险'],
  '科技': ['半导体', '软件开发', '通信设备', '消费电子'],
};
const codesOf = (names) => valid.filter(([, l]) => names.includes(l)).map(([c]) => c);
const avg = (list) => {
  const vals = [];
  for (const a of list) for (const b of list) if (a !== b) vals.push(corr(rets[a], rets[b]));
  return vals.reduce((x, y) => x + y, 0) / vals.length;
};
const cross = (l1, l2) => {
  const vals = [];
  for (const a of l1) for (const b of l2) vals.push(corr(rets[a], rets[b]));
  return vals.reduce((x, y) => x + y, 0) / vals.length;
};
console.log('\n=== 组内 vs 跨组平均相关系数 ===');
for (const [g, names] of Object.entries(groups)) console.log(`${g}组内: ${avg(codesOf(names)).toFixed(2)}`);
const finC = codesOf(groups['大金融']), techC = codesOf(groups['科技']);
console.log(`金融×科技:  ${cross(finC, techC).toFixed(2)}`);
console.log(`金融×煤炭:  ${cross(finC, codesOf(['煤炭行业'])).toFixed(2)}`);
console.log(`科技×中药:  ${cross(techC, codesOf(['中药'])).toFixed(2)}`);

// 8-28 与 8-31 各板块当日涨跌（601658 场景）
console.log('\n=== 8-28 与 8-31 当日板块涨跌 ===');
for (const d of ['2026-08-28', '2026-08-31']) {
  const i = dates.indexOf(d);
  if (i < 1) { console.log(`${d} 无数据`); continue; }
  const line = valid.map(([c, l]) => {
    const r = (series[c][d] / series[c][dates[i - 1]] - 1) * 100;
    return `${short(l)}${r >= 0 ? '+' : ''}${r.toFixed(2)}%`;
  });
  console.log(`${d}: ${line.join(' ')}`);
}
