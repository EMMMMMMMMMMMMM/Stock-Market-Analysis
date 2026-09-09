/**
 * 科技扩池 40 只日K 抓取（东财 push2his kline，前复权 fqt=1——2026-09-10 实测纠正：fqt=1 为前复权
 * （锚定抓取日），与 data15 等全部既有股票池一致，保持统一，勿改成 fqt=2；JSON 紧凑缓存，规范一）
 * 名单：2026-09-06 客观筛选（15 科技行业 × 上市≤2020-06-30 × 非ST × 流通市值前 40，排除主池 9 只科技股）
 * 注意：按筛选日市值排序，含幸存者/赢家偏差，回测结论解读时须标注
 * 用法：
 *   node backtest/fetch_tech_pool.mjs          增量模式（默认）：只补缓存末日之后的缺口
 *   node backtest/fetch_tech_pool.mjs --full   全量重抓（2010-01-01 起，覆盖已有缓存）
 * 输出：backtest/data15tech/{code}.json + pool.json（名单索引）
 * 增量正确性依据：前复权锚定抓取日，跨除权日增量会使缓存旧段锚点漂移——重叠K线收盘价与缓存差
 *   >0.01（超出舍入）即判定除权发生，自动对该股全量重抓（锚点守卫）
 */
import fs from 'node:fs';
import path from 'node:path';

const OUT_DIR = path.resolve('backtest/data15tech');
const BEG_FULL = '20100101';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const STOCKS = [
  { code: '601138', name: '工业富联', industry: '消费电子' },
  { code: '300308', name: '中际旭创', industry: '通信设备' },
  { code: '300502', name: '新易盛', industry: '通信设备' },
  { code: '002371', name: '北方华创', industry: '半导体' },
  { code: '002475', name: '立讯精密', industry: '消费电子' },
  { code: '688012', name: '中微公司', industry: '半导体' },
  { code: '300394', name: '天孚通信', industry: '通信设备' },
  { code: '603986', name: '兆易创新', industry: '半导体' },
  { code: '688008', name: '澜起科技', industry: '半导体' },
  { code: '300433', name: '蓝思科技', industry: '消费电子' },
  { code: '601869', name: '长飞光纤', industry: '通信设备' },
  { code: '600487', name: '亨通光电', industry: '通信设备' },
  { code: '300274', name: '阳光电源', industry: '光伏设备' },
  { code: '002281', name: '光迅科技', industry: '通信设备' },
  { code: '600050', name: '中国联通', industry: '通信服务' },
  { code: '300604', name: '长川科技', industry: '半导体' },
  { code: '603019', name: '中科曙光', industry: '计算机设备' },
  { code: '600584', name: '长电科技', industry: '半导体' },
  { code: '000977', name: '浪潮信息', industry: '计算机设备' },
  { code: '688111', name: '金山办公', industry: '软件开发' },
  { code: '600522', name: '中天科技', industry: '通信设备' },
  { code: '300014', name: '亿纬锂能', industry: '电池' },
  { code: '002602', name: '世纪华通', industry: '游戏' },
  { code: '300442', name: '润泽科技', industry: '通信服务' },
  { code: '000938', name: '紫光股份', industry: 'IT服务' },
  { code: '300033', name: '同花顺', industry: '软件开发' },
  { code: '603501', name: '豪威集团', industry: '半导体' },
  { code: '000100', name: 'TCL科技', industry: '光学光电子' },
  { code: '002600', name: '领益智造', industry: '消费电子' },
  { code: '002156', name: '通富微电', industry: '半导体' },
  { code: '603893', name: '瑞芯微', industry: '半导体' },
  { code: '688396', name: '华润微', industry: '半导体' },
  { code: '002241', name: '歌尔股份', industry: '消费电子' },
  { code: '688200', name: '华峰测控', industry: '半导体' },
  { code: '300620', name: '光库科技', industry: '通信设备' },
  { code: '600703', name: '三安光电', industry: '光学光电子' },
  { code: '688036', name: '传音控股', industry: '消费电子' },
  { code: '688126', name: '沪硅产业', industry: '半导体' },
  { code: '300661', name: '圣邦股份', industry: '半导体' },
  { code: '688037', name: '芯源微', industry: '半导体' },
];

/** 市场前缀：沪市 secid 前缀 1，深市 0（与 server/engine.mjs mktOf 同口径） */
const mktOf = (code) => (/^[569]/.test(code) ? 1 : 0);

const klineUrl = (code, beg, end) =>
  `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${mktOf(code)}.${code}` +
  `&klt=101&fqt=1&beg=${beg}&end=${end}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57`;

/** 拉取一段日K → [date, open, close, high, low, volume, amount]（东财字段序，volume 手 / amount 元） */
async function fetchKlines(code, beg, end) {
  for (let a = 1; a <= 4; a++) {
    try {
      const res = await fetch(klineUrl(code, beg, end), {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
          Referer: 'https://quote.eastmoney.com/',
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      const ks = j?.data?.klines;
      if (ks == null) throw new Error('无klines');
      return ks.map((s) => {
        const p = s.split(',');
        return [p[0], +p[1], +p[2], +p[3], +p[4], +p[5], +p[6]];
      });
    } catch (e) {
      if (a === 4) throw e;
      await sleep(3000 * a);
    }
  }
}

(async () => {
  const full = process.argv.includes('--full');
  const d = new Date();
  const today = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const todayIso = `${today.slice(0, 4)}-${today.slice(4, 6)}-${today.slice(6)}`;

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(OUT_DIR, 'pool.json'),
    JSON.stringify({
      meta: {
        desc: '科技扩池 40 只：15 科技行业 × 上市≤2020-06-30 × 非ST × 流通市值前 40，排除主池 9 只科技股',
        screenDate: '2026-09-06', bias: '按筛选日市值排序，含幸存者/赢家偏差',
      },
      stocks: STOCKS,
    }),
    'utf8',
  );

  console.log(`科技扩池抓取：${STOCKS.length} 只，模式=${full ? '全量(2010起)' : '增量(补缺口)'}`);
  let ok = 0;
  const failed = [];
  for (const { code, name, industry } of STOCKS) {
    const file = path.join(OUT_DIR, `${code}.json`);
    let rows = null;
    let beg = BEG_FULL;
    if (!full && fs.existsSync(file)) {
      try {
        const old = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(old.rows) && old.rows.length > 0) {
          rows = old.rows;
          beg = old.rows[old.rows.length - 1][0].replaceAll('-', ''); // 重叠末日一根，防半根 K
        }
      } catch { rows = null; }
    }
    try {
      let fresh = await fetchKlines(code, beg, today);
      // 锚点守卫：重叠K线收盘价与缓存不一致（超出舍入）→ 期间发生除权，前复权旧段锚点已漂移，全量重抓
      if (rows && fresh.length) {
        const oldBar = rows[rows.length - 1];
        const newBar = fresh.find((r) => r[0] === oldBar[0]);
        if (newBar && Math.abs(newBar[2] - oldBar[2]) > 0.01) {
          console.warn(`ANCHOR ${code} ${name}: 重叠K线 ${oldBar[0]} 收盘 ${oldBar[2]}→${newBar[2]}，除权漂移，全量重抓`);
          fresh = await fetchKlines(code, BEG_FULL, today);
          rows = null;
        }
      }
      const oldSet = rows ? new Set(rows.map((r) => r[0])) : null;
      const added = oldSet ? fresh.filter((r) => !oldSet.has(r[0])).length : fresh.length;
      if (rows) {
        const map = new Map(rows.map((r) => [r[0], r]));
        for (const r of fresh) map.set(r[0], r);
        rows = [...map.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
      } else {
        rows = fresh;
      }
      if (rows.length === 0) throw new Error('空数据');
      fs.writeFileSync(
        file,
        JSON.stringify({
          meta: {
            source: 'eastmoney push2his kline klt=101 fqt=1（前复权，锚定抓取日；volume 单位手，amount 单位元）',
            fetchDate: todayIso, code, name, industry, count: rows.length,
          },
          cols: ['date', 'open', 'close', 'high', 'low', 'volume', 'amount'],
          rows,
        }),
        'utf8',
      );
      ok++;
      console.log(`OK  ${code} ${name}  ${industry}  ${rows.length}根  ${rows[0][0]}~${rows[rows.length - 1][0]}  新增${added}`);
    } catch (e) {
      failed.push(code);
      console.error(`FAIL ${code} ${name}: ${e.message}`);
      await sleep(20000); // 失败暂停（连续失败多为限流，等窗口再试下一只）
      continue;
    }
    await sleep(400);
  }
  console.log(`\n完成: 成功 ${ok} 失败 ${failed.length}${failed.length ? ` → ${failed.join(',')}` : ''}`);
  console.log('日常补数：node backtest/fetch_tech_pool.mjs（增量模式，只抓缺口不重头抓）');
})();
