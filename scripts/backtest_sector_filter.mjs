// 板块状态过滤回测：49 股 × 15 年 KDJ 单源 S 信号，按信号日所属板块指数趋势状态分组统计误报率
// 验证「板块健康时降级观察、板块走弱才保留卖点」是否真能降低误报
// 用法：node scripts/backtest_sector_filter.mjs
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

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

// 股票 → 东财行业板块名（名称发现失败会在输出中报告；板块名以 clist 实际名称为准）
const STOCK_BOARD = {
  '万华化学': '化学制品',
  '上海机场': '航空机场', '中国国航': '航空机场', '春秋航空': '航空机场',
  '东方财富': '证券', '中信证券': '证券',
  '中兴通讯': '通信设备',
  '中国中免': '旅游零售',
  '中国平安': '保险',
  '中国建筑': '基础建设',
  '中国石化': '石油石化', '中国石油': '石油石化',
  '中国神华': '煤炭',
  '中国船舶': '军工',
  '中芯国际': '半导体', '紫光国微': '半导体',
  '云南白药': '中药',
  '五粮液': '白酒', '泸州老窖': '白酒', '洋河股份': '白酒', '贵州茅台': '白酒',
  '京东方A': '光学光电子',
  '伊利股份': '食品饮料',
  '保利发展': '房地产开发',
  '农业银行': '银行', '工商银行': '银行', '招商银行': '银行',
  '宁德时代': '电池',
  '宇通客车': '汽车', '比亚迪': '汽车',
  '恒瑞医药': '化学制药',
  '格力电器': '家用电器', '海尔智家': '家用电器', '美的集团': '家用电器',
  '江西铜业': '工业金属', '洛阳钼业': '小金属', '紫金矿业': '贵金属',
  '海天味业': '调味发酵品',
  '海康威视': '计算机设备',
  '海螺水泥': '水泥',
  '潍柴动力': '汽车零部件',
  '爱尔眼科': '医疗服务', '美年健康': '医疗服务',
  '科大讯飞': '软件开发',
  '迈瑞医疗': '医疗器械',
  '通威股份': '光伏设备', '隆基绿能': '光伏设备',
  '长江电力': '电力',
  '顺丰控股': '物流',
};

// 板块 → 关联板块组（用于组级共振判断）
const BOARD_GROUP = {
  '银行': '大金融', '证券': '大金融', '保险': '大金融',
  '半导体': '科技', '软件开发': '科技', '通信设备': '科技', '计算机设备': '科技', '光学光电子': '科技', '消费电子': '科技', '电池': '科技', '光伏设备': '科技',
  '白酒': '消费', '食品饮料': '消费', '调味发酵品': '消费', '家用电器': '消费', '旅游零售': '消费',
  '中药': '医药', '化学制药': '医药', '医疗服务': '医药', '医疗器械': '医药',
  '煤炭': '资源', '石油石化': '资源', '工业金属': '资源', '小金属': '资源', '贵金属': '资源', '化学制品': '资源',
  '汽车': '制造', '汽车零部件': '制造', '基础建设': '制造', '水泥': '制造', '军工': '制造', '电力': '制造', '物流': '制造', '房地产开发': '制造', '航空机场': '制造',
};

// 第一步：拉全量行业板块清单，按名称（含前缀）发现 BK 代码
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

const findCode = (name) => {
  const exact = allBoards.find((b) => b.f14 === name);
  if (exact) return [exact.f12, exact.f14];
  const prefix = allBoards.find((b) => b.f14.startsWith(name));
  return prefix ? [prefix.f12, prefix.f14] : null;
};

// 需要的板块 = 所有股票所属板块
const needBoards = [...new Set(Object.values(STOCK_BOARD))];
const boardCode = {}; // 板块名 → [BK代码, 实际名称]
for (const name of needBoards) {
  const found = findCode(name);
  if (found) boardCode[name] = found;
  else console.log(`⚠ 未找到板块: ${name}`);
}

// 第二步：拉各板块指数日K（全历史），构建 日期→收盘 映射与 MA20/MACD 状态
const klineUrl = (secid, lmt) => `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&klt=101&fqt=1&lmt=${lmt}&end=20500101&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56,f57`;
const boardData = {}; // 板块名 → { dates:[], close:[], ma20:[], macdBull:[] }
for (const [name, [code, realName]] of Object.entries(boardCode)) {
  const resp = await fetchRetry(klineUrl(`90.${code}`, 4000));
  const j = await resp.json();
  const klines = j.data?.klines ?? [];
  if (klines.length === 0) { console.log(`⚠ ${name}(${code}) 日K为空`); continue; }
  const dates = klines.map((r) => r.split(',')[0]);
  const close = klines.map((r) => +r.split(',')[2]);
  // MA20 与 MACD 多头状态（EMA12/EMA26/DEA9，与 indicators.ts 口径一致）
  const ma20 = new Array(dates.length).fill(null);
  let sum = 0;
  for (let i = 0; i < dates.length; i++) {
    sum += close[i];
    if (i >= 20) sum -= close[i - 20];
    if (i >= 19) ma20[i] = sum / 20;
  }
  const macdBull = new Array(dates.length).fill(null);
  let ema12 = close[0], ema26 = close[0], dea = 0;
  for (let i = 0; i < dates.length; i++) {
    ema12 = i === 0 ? close[0] : ema12 * 11 / 13 + close[i] * 2 / 13;
    ema26 = i === 0 ? close[0] : ema26 * 25 / 27 + close[i] * 2 / 27;
    const dif = ema12 - ema26;
    dea = i === 0 ? 0 : dea * 8 / 10 + dif * 2 / 10;
    if (i >= 33) macdBull[i] = dif > dea;
  }
  boardData[name] = { dates, close, ma20, macdBull, dateIdx: new Map(dates.map((d, i) => [d, i])), first: dates[0] };
  await new Promise((r) => setTimeout(r, 120)); // 轻微限速
}
console.log(`板块指数就绪: ${Object.keys(boardData).length}/${needBoards.length}`);
const spans = Object.entries(boardData).map(([n, bd]) => `${n}:${bd.first}~`).slice(0, 5);
console.log(`板块历史起点示例: ${spans.join(' ')}`);

// 组健康度：某日组内板块 MA20 上方占比（≥0.5 视为组健康）
const groupHealthy = (group, date) => {
  const ups = [], downs = [];
  for (const [bname, g] of Object.entries(BOARD_GROUP)) {
    if (g !== group) continue;
    const bd = boardData[bname];
    if (!bd) continue;
    const i = bd.dateIdx.get(date);
    if (i == null || bd.ma20[i] == null) continue;
    (bd.close[i] > bd.ma20[i] ? ups : downs).push(bname);
  }
  if (ups.length + downs.length === 0) return null;
  return ups.length / (ups.length + downs.length) >= 0.5;
};

// 第三步：加载 49 股 CSV，复现 KDJ 单源 S 信号（realSignals 同构），叠加板块上下文
const { macdSeries, kdjSeries, rsiSeries } = await import('../app/src/core/indicators.ts');
const DIR = path.resolve(import.meta.dirname, '..', 'backtest', 'data15');
const files = fs.readdirSync(DIR).filter((f) => f.startsWith('d_') && f.endsWith('.csv'));

const rows = [];
let noBoardData = 0;
for (const f of files) {
  const name = f.replace(/^d_\d+_/, '').replace(/_日K.*$/, '');
  const boardName = STOCK_BOARD[name];
  if (!boardName || !boardData[boardName]) { noBoardData++; continue; }
  const bd = boardData[boardName];
  const lines = fs.readFileSync(path.join(DIR, f), 'utf-8').trim().split('\n').slice(1);
  const items = lines.map((l) => {
    const [date, open, high, low, close, volume] = l.split(',');
    return { date, open: +open, close: +close, high: +high, low: +low, volume: +volume };
  });
  if (items.length < 100) continue;
  const closes = items.map((i) => i.close);
  const { dif, dea } = macdSeries(closes);
  const { k, d } = kdjSeries(items);
  const rsi = rsiSeries(closes);
  const group = BOARD_GROUP[boardName];

  for (let i = 34; i < items.length - 10; i++) {
    const srcs = [];
    if (dif[i] < dea[i] && dif[i - 1] >= dea[i - 1]) srcs.push('MACD');
    if (k[i] < d[i] && k[i - 1] >= d[i - 1] && k[i - 1] > 65) srcs.push('KDJ');
    const pv = rsi[i - 1], cv = rsi[i];
    if (pv != null && cv != null && cv < 70 && pv >= 70) srcs.push('RSI');
    if (srcs.length === 0) continue;

    // 信号日板块状态（用板块当日数据，无未来函数）
    const bi = bd.dateIdx.get(items[i].date);
    const boardUp = bi != null && bd.ma20[bi] != null ? bd.close[bi] > bd.ma20[bi] : null;
    const boardMacd = bi != null ? bd.macdBull[bi] : null;
    const gHealthy = groupHealthy(group, items[i].date);
    rows.push({
      kdjOnly: srcs.length === 1 && srcs[0] === 'KDJ',
      multiSrc: srcs.length >= 2,
      boardUp, boardMacd, gHealthy, group,
      fwd5: (items[i + 5].close / items[i].close - 1) * 100,
    });
  }
}
if (noBoardData > 0) console.log(`⚠ ${noBoardData} 只股票无板块映射或板块数据缺失，已跳过`);
console.log(`\n样本：${files.length - noBoardData} 股，S 信号 ${rows.length} 条`);

const stat = (list, label) => {
  const n = list.length;
  if (n === 0) { console.log(`${label} | 0 | — | — | —`); return; }
  const fp = list.filter((r) => r.fwd5 > 0).length;
  const hit = list.filter((r) => r.fwd5 < -1).length;
  const avg = list.reduce((a, r) => a + r.fwd5, 0) / n;
  console.log(`${label} | ${n} | ${(fp / n * 100).toFixed(0)}% | ${(hit / n * 100).toFixed(0)}% | ${avg.toFixed(2)}%`);
};

console.log('\n=== 全部 S 信号基线 ===');
stat(rows, '全部 S');
console.log('\n=== KDJ 单源 S × 板块状态（核心验证）===');
console.log('分组 | 信号数 | 误报率(5日后仍涨) | 有效率(5日跌>1%) | 平均5日收益');
const kdj = rows.filter((r) => r.kdjOnly);
stat(kdj, 'KDJ单源（全部）');
stat(kdj.filter((r) => r.boardUp === true), 'KDJ单源 + 板块MA20上方(健康)');
stat(kdj.filter((r) => r.boardUp === false), 'KDJ单源 + 板块MA20下方(走弱)');
stat(kdj.filter((r) => r.boardMacd === true), 'KDJ单源 + 板块MACD多头');
stat(kdj.filter((r) => r.boardMacd === false), 'KDJ单源 + 板块MACD空头');
stat(kdj.filter((r) => r.boardUp === true && r.gHealthy === true), 'KDJ单源 + 板块健康+组共振健康');
stat(kdj.filter((r) => r.boardUp === false && r.gHealthy === false), 'KDJ单源 + 板块走弱+组共振走弱');

console.log('\n=== 多源共振 S × 板块状态（对照）===');
const multi = rows.filter((r) => r.multiSrc);
stat(multi, '多源共振（全部）');
stat(multi.filter((r) => r.boardUp === false), '多源 + 板块MA20下方');
stat(multi.filter((r) => r.boardUp === true), '多源 + 板块MA20上方');

// 拟实施规则的效果：KDJ单源+板块健康 → 降级；其余保留
const downgrade = kdj.filter((r) => r.boardUp === true);
const kept = rows.filter((r) => !(r.kdjOnly && r.boardUp === true));
console.log('\n=== 拟实施规则整体效果 ===');
console.log(`规则「KDJ单源 + 板块MA20上方 → 降级观察」：`);
stat(downgrade, '  被降级信号（预期多为误报）');
stat(kept, '  保留为卖点的信号');
const fpAll = rows.filter((r) => r.fwd5 > 0).length;
const fpKept = kept.filter((r) => r.fwd5 > 0).length;
const hitAll = rows.filter((r) => r.fwd5 < -1).length;
const hitKept = kept.filter((r) => r.fwd5 < -1).length;
console.log(`  全量误报率 ${(fpAll / rows.length * 100).toFixed(0)}% → 过滤后 ${(fpKept / kept.length * 100).toFixed(0)}%（误报绝对数 ${fpAll}→${fpKept}）`);
console.log(`  全量有效率 ${(hitAll / rows.length * 100).toFixed(0)}% → 过滤后 ${(hitKept / kept.length * 100).toFixed(0)}%（有效绝对数 ${hitAll}→${hitKept}）`);
