/**
 * 板块池 TR（总回报）重建脚本
 * 三池（科技/银行/零售）不复权原始价 + 双源除权事件 → TR 乘法因子序列
 * 管线与 build_tr.mjs 同构，输出紧凑 JSON（规范一）
 *
 * 数据源（2026-09-10 三源已验证可用）：
 *   1) 腾讯代理网关 fqkline → raw 日 K（分页滚动取全量）
 *   2) 东财 RPT_SHAREBONUS_DET → 分红送配事件（源一）
 *   3) 新浪 vISSUE_ShareBonus → 分红+配股（源二，GBK 页面 latin1 解码）
 *
 * TR 因子公式（照抄 build_tr.mjs，勿改）：
 *   分红送转：f = 1 + (s+z)/10 + (d/10)/raw_close(除权日)
 *   配股：f = (1+v)/(1+v·P_r/P_cum)，v=配股比例/10，P_cum=除权日前收盘
 *   事件落到 ≥事件日的第一根K线（停牌顺延），同K线多事件因子相乘
 *   双源合并：同日多记录求和；两源同日不一致取总额较大者（漏记比多记更伤 TR）
 *
 * 用法：
 *   node backtest/fetch_sector_tr.mjs tech      # 科技 40 只
 *   node backtest/fetch_sector_tr.mjs bank      # 银行 42 只
 *   node backtest/fetch_sector_tr.mjs retail     # 零售（净化后约 84 只）
 *   node backtest/fetch_sector_tr.mjs            # 全部三池
 *   node backtest/fetch_sector_tr.mjs bank --force  # 强制重建（跳过幂等检查）
 *
 * 幂等：meta.source 含「TR」的文件自动跳过（--force 可覆盖）
 */
import fs from 'node:fs';
import path from 'node:path';

const POOLS = {
  tech: { dir: 'data15tech', name: '科技' },
  bank: { dir: 'data15bank', name: '银行' },
  retail: { dir: 'data15retail', name: '零售' },
};

// 零售池净化：剔除 B 股（与已入池 A 股同公司重复计数）+ 北交所数据不全
const EXCLUDED_RETAIL = new Set(['200058', '900923', '920065']);

// 分页段（与 build_tr.mjs 一致，末段动态到今天）
const _d = new Date();
const TODAY_ISO = `${_d.getFullYear()}-${String(_d.getMonth() + 1).padStart(2, '0')}-${String(_d.getDate()).padStart(2, '0')}`;
const SEGMENTS = [
  ['2010-01-01', '2012-06-30'], ['2012-07-01', '2014-12-31'], ['2015-01-01', '2017-06-30'],
  ['2017-07-01', '2019-12-31'], ['2020-01-01', '2022-06-30'], ['2022-07-01', '2024-12-31'],
  ['2025-01-01', TODAY_ISO],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ==================== 腾讯代理网关 raw 日K ====================

async function fetchSeg(tx, b, e) {
  const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=${tx},day,${b},${e},640,`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  const arr = j?.data?.[tx]?.day;
  if (arr == null) throw new Error('无day键');
  return arr;
}

/** 分页滚动取全量 raw 日K（按日期去重，段间 350ms 间隔） */
async function fetchRawAll(tx) {
  const seen = new Map();
  for (const [b, e] of SEGMENTS) {
    let ok = false;
    for (let a = 1; a <= 5 && !ok; a++) {
      try {
        for (const x of await fetchSeg(tx, b, e)) seen.set(x[0], x);
        ok = true;
      } catch {
        if (a < 5) await sleep(2500 * a);
      }
    }
    await sleep(350);
  }
  if (seen.size === 0) throw new Error('无数据');
  return [...seen.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((e) => e[1]);
}

// ==================== 东财分红送配事件 ====================

async function fetchDividendsEM(code) {
  const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_SHAREBONUS_DET&columns=ALL'
    + `&filter=(SECURITY_CODE%3D%22${code}%22)&pageNumber=1&pageSize=500&sortColumns=EX_DIVIDEND_DATE&sortTypes=1`;
  for (let a = 1; a <= 4; a++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Referer: 'https://data.eastmoney.com/' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (j?.success === false && j?.code === 9201) return []; // 无分红记录
      const rows = j?.result?.data;
      if (rows == null) throw new Error('无data');
      return rows
        .filter((r) => r.EX_DIVIDEND_DATE && (+r.PRETAX_BONUS_RMB > 0 || +r.BONUS_RATIO > 0 || +r.IT_RATIO > 0))
        .map((r) => ({
          date: r.EX_DIVIDEND_DATE.slice(0, 10),
          d: +r.PRETAX_BONUS_RMB || 0,
          s: +r.BONUS_RATIO || 0,
          z: +r.IT_RATIO || 0,
        }));
    } catch (e) {
      if (a === 4) throw e;
      await sleep(2000 * a);
    }
  }
}

// ==================== 新浪分红+配股（GBK 页面 latin1 解码） ====================

async function fetchDividendsSina(code) {
  const url = `https://vip.stock.finance.sina.com.cn/corp/go.php/vISSUE_ShareBonus/stockid/${code}.phtml`;
  for (let a = 1; a <= 4; a++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = Buffer.from(await res.arrayBuffer()).toString('latin1');
      return parseSinaPage(html);
    } catch (e) {
      if (a === 4) throw e;
      await sleep(2000 * a);
    }
  }
}

/** 新浪 ShareBonus 页面解析：提取分红表+配股表事件 */
function parseSinaPage(html) {
  const dividends = [], placements = [];
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  // 逐个 <table> 块提取
  const tRe = /<table[^>]*>([\s\S]*?)<\/table>/g;
  let tm;
  while ((tm = tRe.exec(html)) !== null) {
    const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
    let trm;
    while ((trm = trRe.exec(tm[1])) !== null) {
      // 提取 <td> 内容（latin1 解码的 GBK 中文为乱码，数字和日期是 ASCII 正确）
      const tds = [];
      const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
      let tdm;
      while ((tdm = tdRe.exec(trm[1])) !== null) {
        tds.push(tdm[1].replace(/<[^>]+>/g, '').trim());
      }
      // 分红表 9 列：[公告日, 送股, 转股, 派息, 进度, 除权除息日, …] → tds[5] 为日期
      if (tds.length >= 9 && tds.length <= 10 && dateRe.test(tds[5])) {
        const d = +tds[3] || 0, s = +tds[1] || 0, z = +tds[2] || 0;
        if (d > 0 || s > 0 || z > 0) dividends.push({ date: tds[5], d, s, z });
      }
      // 配股表 11 列：[公告日, 配股方案, 配股价格, 基准股本, 除权日, …] → tds[4] 为日期
      else if (tds.length >= 11 && dateRe.test(tds[4])) {
        const ratio = +tds[1] || 0, price = +tds[2] || 0;
        if (ratio > 0 && price > 0) placements.push({ date: tds[4], ratio, price });
      }
    }
  }
  return { dividends, placements };
}

// ==================== 双源合并（同日求和，不一致取总额较大者） ====================

function mergeEvents(emEvents, sinaData, code, name, disagreements) {
  const sumBy = (list) => {
    const m = new Map();
    for (const e of list) {
      const k = m.get(e.date) ?? { d: 0, s: 0, z: 0 };
      k.d += e.d || 0; k.s += e.s || 0; k.z += e.z || 0;
      m.set(e.date, k);
    }
    return m;
  };
  const emM = sumBy(emEvents), sinaM = sumBy(sinaData.dividends || []);
  const events = [];
  for (const [date, k] of emM) {
    const s2 = sinaM.get(date);
    if (s2 && (s2.d !== k.d || s2.s !== k.s || s2.z !== k.z)) {
      const emT = k.d + k.s + k.z, snT = s2.d + s2.s + s2.z;
      disagreements.push(`${code} ${name} ${date}: 东财(派${k.d}送${k.s}转${k.z}) vs 新浪(派${s2.d}送${s2.s}转${s2.z}) → 取${emT >= snT ? '东财' : '新浪'}`);
    }
    events.push(s2 && s2.d + s2.s + s2.z > k.d + k.s + k.z ? { date, ...s2 } : { date, ...k });
  }
  for (const [date, k] of sinaM) if (!emM.has(date)) events.push({ date, ...k });
  events.sort((a, b) => (a.date < b.date ? -1 : 1));
  return { events, placements: sinaData.placements || [] };
}

// ==================== TR 因子构建（照抄 build_tr.mjs） ====================

function buildTR(rawBars, divEvents, placements) {
  // 事件落到 ≥事件日 的第一根K线（停牌顺延），同K线多事件因子相乘
  const evByBar = new Map();
  const applyAt = (date, factorFn) => {
    let idx = rawBars.findIndex((x) => x[0] >= date);
    if (idx < 0) return;
    if (idx === 0 && rawBars[0][0] > date) return; // 早于数据起点，不影响窗口内收益
    const f = factorFn(idx);
    evByBar.set(idx, (evByBar.get(idx) || 1) * f);
  };
  for (const ev of divEvents) {
    applyAt(ev.date, (idx) => 1 + (ev.s + ev.z) / 10 + ev.d / 10 / +rawBars[idx][2]);
  }
  for (const ev of placements) {
    applyAt(ev.date, (idx) => {
      if (idx === 0) return 1; // 无前收盘可用
      const pCum = +rawBars[idx - 1][2], v = ev.ratio / 10;
      return (1 + v) / (1 + (v * ev.price) / pCum);
    });
  }
  const rows = [];
  let factor = 1;
  for (let i = 0; i < rawBars.length; i++) {
    const f = evByBar.get(i);
    if (f != null) factor *= f;
    const x = rawBars[i];
    // Tencent raw: [date, open, close, high, low, volume, amount?]
    const open = +x[1] * factor, close = +x[2] * factor, high = +x[3] * factor, low = +x[4] * factor;
    const vol = Math.round(+x[5] * 100); // 手 → 股
    rows.push([x[0], +open.toFixed(4), +close.toFixed(4), +high.toFixed(4), +low.toFixed(4), vol, Math.round(close * vol)]);
  }
  return { rows, applied: evByBar.size };
}

// ==================== 主流程 ====================

const txOf = (code) => (code.startsWith('6') ? 'sh' : 'sz') + code;

function isTRFile(file) {
  if (!fs.existsSync(file)) return false;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof j?.meta?.source === 'string' && j.meta.source.includes('TR');
  } catch { return false; }
}

function loadPool(poolKey) {
  const { dir, name } = POOLS[poolKey];
  const poolPath = path.resolve('backtest', dir, 'pool.json');
  if (!fs.existsSync(poolPath)) { console.warn(`跳过${name}池：pool.json 不存在`); return []; }
  let stocks = JSON.parse(fs.readFileSync(poolPath, 'utf8')).stocks || [];
  if (poolKey === 'retail') {
    stocks = stocks.filter((s) => {
      if (EXCLUDED_RETAIL.has(s.code)) { console.log(`  净化剔除 ${s.code} ${s.name}（B股/北交所数据不全）`); return false; }
      return true;
    });
  }
  return stocks;
}

(async () => {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const force = process.argv.includes('--force');
  const poolsToRun = args.length > 0 ? args : Object.keys(POOLS);
  const allDisagreements = [], allFailed = [];

  for (const poolKey of poolsToRun) {
    if (!POOLS[poolKey]) { console.error(`未知池：${poolKey}（可选：tech / bank / retail）`); continue; }
    const { dir, name } = POOLS[poolKey];
    const outDir = path.resolve('backtest', dir);
    const stocks = loadPool(poolKey);
    console.log(`\n=== ${name}池 ${stocks.length} 只 TR 重建 ===`);
    let ok = 0;
    for (const stock of stocks) {
      const { code, name: sName } = stock;
      const group = stock.industry || stock.layer || stock.sector || '';
      const outFile = path.join(outDir, `${code}.json`);
      if (!force && isTRFile(outFile)) { console.log(`SKIP ${code} ${sName}  已是 TR 口径`); ok++; continue; }
      const tx = txOf(code);
      try {
        // 1) 腾讯 raw 日K
        const rawBars = await fetchRawAll(tx);
        // 2) 东财分红事件
        const emEvents = await fetchDividendsEM(code);
        // 3) 新浪分红+配股
        const sinaData = await fetchDividendsSina(code);
        // 4) 双源合并
        const { events, placements } = mergeEvents(emEvents, sinaData, code, sName, allDisagreements);
        // 5) TR 构建
        const { rows, applied } = buildTR(rawBars, events, placements);
        // 6) 输出
        const evIn = events.filter((e) => e.date >= rawBars[0][0] && e.date <= rawBars.at(-1)[0]).length;
        const pgIn = placements.filter((e) => e.date >= rawBars[0][0] && e.date <= rawBars.at(-1)[0]).length;
        fs.writeFileSync(outFile, JSON.stringify({
          meta: {
            source: '腾讯代理网关 raw + 东财/新浪双源事件 → TR 总回报口径（volume 单位股，amount 单位元）',
            fetchDate: TODAY_ISO, code, name: sName, industry: group,
            count: rows.length, events: evIn, placements: pgIn, applied,
            rawRange: `${rawBars[0][0]} ~ ${rawBars.at(-1)[0]}`,
          },
          cols: ['date', 'open', 'close', 'high', 'low', 'volume', 'amount'],
          rows,
        }), 'utf8');
        ok++;
        console.log(`OK  ${code} ${sName}  ${group}  ${rows.length}根  事件${evIn}+配股${pgIn}/应用${applied}  ${rawBars[0][0]}~${rawBars.at(-1)[0]}`);
      } catch (e) {
        allFailed.push(`${poolKey}:${code} ${sName}`);
        console.error(`FAIL ${code} ${sName}: ${e.message}`);
        await sleep(20000);
        continue;
      }
      await sleep(400);
    }
    console.log(`${name}池完成: ${ok}/${stocks.length} 成功`);
  }

  // 输出分歧清单
  if (allDisagreements.length) {
    const dispFile = path.resolve('backtest/output_sector/tr_event_disagreements.json');
    fs.mkdirSync(path.dirname(dispFile), { recursive: true });
    fs.writeFileSync(dispFile, JSON.stringify(allDisagreements, null, 1), 'utf8');
    console.log(`\n双源同日不一致(${allDisagreements.length})：`);
    allDisagreements.forEach((d) => console.log('  ' + d));
  }
  if (allFailed.length) console.log(`\n失败(${allFailed.length})：${allFailed.join('; ')}`);
})();
