/**
 * 零售全量池日K 抓取（设计方案_BS算法与样本研究路线图.md §3.18.3，2026-09-09）
 * 名单：东财「商贸零售」母板块（BK1213）下的四个预注册子行业（入池边界冻结，§3.18.3）：
 *   一般零售(BK0482) + 专业连锁(BK1270) + 电商/互联网电商(BK1268) + 旅游零售(BK1269)，
 *   贸易(BK0484) 不属消费零售边界，排除；食品饮料/家电/医药服务等不因"面向消费者"入池
 * 输出：backtest/data15retail/{code}.json + pool.json（名单索引，含子行业与上市日）
 * 口径：东财 push2his kline，前复权 fqt=1（锚定抓取日；2026-09-10 实测纠正：fqt=1 为前复权，
 *   与 data15/data15tech 等全部既有股票池一致，保持统一，勿改成 fqt=2），2010-01-01 起，JSON 紧凑两段式（规范一）
 * 用法：
 *   node backtest/fetch_retail_pool.mjs          增量模式（默认）：只补缓存末日之后的缺口；缓存≥昨日视为新鲜直接跳过
 *   node backtest/fetch_retail_pool.mjs --full   全量重抓（覆盖已有缓存）
 *   node backtest/fetch_retail_pool.mjs --tencent 全程强制腾讯源（东财限流时用）
 * 增量正确性依据：前复权锚定抓取日，跨除权日增量会使缓存旧段锚点漂移——重叠K线收盘价与缓存差
 *   >0.01（超出舍入）即判定除权发生，自动对该股全量重抓（锚点守卫）
 * 备选源：东财 push2his 失败自动回退腾讯 ifzq fqkline qfq（2026-09-09 银行池对拍实测 OHLC/volume
 *   逐位一致、前复权口径相同；腾讯无成交额字段 → amount≈close×vol×100 近似，meta.source 标注实际来源）
 * 偏差声明：当前板块成分回填历史（幸存者偏差——退市零售股不在当前名单内，解读时须标注）
 */
import fs from 'node:fs';
import path from 'node:path';

const OUT_DIR = path.resolve('backtest/data15retail');
const BEG_FULL = '20100101';
const BOARD_PARENT = 'BK1213';
/** 四子行业：板块代码 → 子行业名（§3.18.3 冻结边界） */
const SECTOR_BOARDS = { BK0482: '一般零售', BK1270: '专业连锁', BK1268: '电商', BK1269: '旅游零售' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOSTS = ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com'];
const H = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Referer: 'https://quote.eastmoney.com/' };

async function emGet(urlPath) {
  let firstErr;
  for (let i = 0; i < HOSTS.length; i++) {
    try {
      const res = await fetch(HOSTS[i] + urlPath, { headers: H });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (i === 0) firstErr = e;
    }
  }
  throw firstErr;
}
async function robust(urlPath, tries = 5) {
  for (let a = 1; ; a++) {
    try { return await emGet(urlPath); } catch (e) {
      if (a === tries) throw e;
      await sleep(3000 * a);
    }
  }
}

/** 板块成分（翻页拉全；f26=上市日期 yyyymmdd） */
async function boardMembers(bk) {
  const out = [];
  for (let pn = 1; pn <= 5; pn++) {
    const j = await robust(`/api/qt/clist/get?pn=${pn}&pz=100&po=1&np=1&fltt=2&fid=f20&fs=b:${bk}&fields=f12,f14,f26`);
    const d = j?.data?.diff ?? [];
    for (const s of d) out.push({ code: String(s.f12), name: String(s.f14), listDate: String(s.f26) });
    if (pn * 100 >= (j?.data?.total ?? 0)) break;
    await sleep(400);
  }
  return out;
}

const klineUrl = (code, beg, end) =>
  `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${/^[56]/.test(code) ? 1 : 0}.${code}` +
  `&klt=101&fqt=1&beg=${beg}&end=${end}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57`;

/** 腾讯 qfq 备选源：bar=[日期,开,收,高,低,量(手)]；count 参数锚定截止端（返回 end 前最近 640 根），
 *  全量需向前滚动截止日分页：end ← 首根日期-1，直到不足 640 根或首根 ≤ beg */
const prevDay = (iso) => new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) - 1)).toISOString().slice(0, 10);

async function fetchKlinesTx(code, beg, end) {
  const tx = (/^[56]/.test(code) ? 'sh' : 'sz') + code;
  const toIso = (ymd) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`;
  const begIso = toIso(beg);
  let endC = toIso(end);
  const seen = new Map();
  for (let seg = 0; seg < 12; seg++) {
    const res = await fetch(`https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${tx},day,${begIso},${endC},640,qfq`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) throw new Error(`腾讯 HTTP ${res.status}`);
    const j = await res.json();
    const bars = j?.data?.[tx]?.qfqday ?? j?.data?.[tx]?.day ?? [];
    if (!bars.length) break;
    for (const b of bars) seen.set(b[0], b);
    const first = bars[0][0];
    if (bars.length < 640 || first <= begIso) break;
    endC = prevDay(first);
    await sleep(300);
  }
  return [...seen.values()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map((b) => [b[0], +b[1], +b[2], +b[3], +b[4], Math.round(+b[5]), Math.round(+b[2] * +b[5] * 100)]);
}

const txOnly = process.argv.includes('--tencent');
let klineSrc = 'eastmoney';
/** 拉取一段日K → [date, open, close, high, low, volume, amount]（volume 手 / amount 元）；
 *  东财失败自动回退腾讯 qfq，klineSrc 记录实际来源（写入 meta） */
async function fetchKlines(code, beg, end) {
  if (!txOnly) {
    for (let a = 1; a <= 2; a++) {
      try {
        const res = await fetch(klineUrl(code, beg, end), { headers: H });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        const ks = j?.data?.klines;
        if (ks == null) throw new Error('无klines');
        klineSrc = 'eastmoney';
        return ks.map((s) => {
          const p = s.split(',');
          return [p[0], +p[1], +p[2], +p[3], +p[4], +p[5], +p[6]];
        });
      } catch (e) {
        if (a === 2) console.warn(`EM-DOWN ${code}: ${e.message}，回退腾讯源`);
        else await sleep(3000);
      }
    }
  }
  klineSrc = 'tencent';
  return fetchKlinesTx(code, beg, end);
}

(async () => {
  const full = process.argv.includes('--full');
  const d = new Date();
  const today = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const todayIso = `${today.slice(0, 4)}-${today.slice(4, 6)}-${today.slice(6)}`;
  const ymd = (dt) => `${dt.getFullYear()}${String(dt.getMonth() + 1).padStart(2, '0')}${String(dt.getDate()).padStart(2, '0')}`;
  const freshLine = ymd(new Date(Date.now() - 864e5)); // 缓存末日≥昨日（日历）视为新鲜

  // 名单：四子行业板块全量 + 母板块交叉校验
  const parent = await boardMembers(BOARD_PARENT);
  const parentCodes = new Set(parent.map((m) => m.code));
  const stocks = [];
  const seen = new Set();
  for (const [bk, sector] of Object.entries(SECTOR_BOARDS)) {
    for (const m of await boardMembers(bk)) {
      if (seen.has(m.code)) throw new Error(`${m.code} ${m.name} 同时属于多个子行业板块，先核对板块口径`);
      seen.add(m.code);
      stocks.push({ ...m, sector });
    }
  }
  const outOfParent = stocks.filter((s) => !parentCodes.has(s.code));
  if (outOfParent.length) throw new Error(`子行业板块含母板块外股票：${outOfParent.map((s) => s.code).join(',')}，先核对板块归属`);
  const excluded = parent.filter((m) => !seen.has(m.code));
  console.log(`零售池：${stocks.length} 只（${Object.values(SECTOR_BOARDS).map((l) => `${l}${stocks.filter((s) => s.sector === l).length}`).join(' + ')}）；母板块 ${parent.length} 只，排除 ${excluded.length} 只（${excluded.map((s) => s.name).slice(0, 8).join('、')}${excluded.length > 8 ? '…' : ''}）`);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(OUT_DIR, 'pool.json'),
    JSON.stringify({
      meta: {
        desc: '零售全量池：东财「商贸零售」母板块（BK1213）四预注册子行业——一般零售/专业连锁/电商/旅游零售（§3.18.3 冻结边界），贸易类排除',
        screenDate: todayIso,
        bias: '当前板块成分回填历史（幸存者偏差：退市零售股不在名单内）；行业分类按当前口径',
        source: 'eastmoney push2 clist（板块成分）+ push2his kline（日K）',
      },
      stocks,
    }),
    'utf8',
  );

  console.log(`日K 抓取：模式=${full ? '全量(2010起)' : '增量(补缺口)'}，新鲜线=${freshLine}`);
  let ok = 0;
  let skipped = 0;
  const failed = [];
  for (const { code, name, sector, listDate } of stocks) {
    const file = path.join(OUT_DIR, `${code}.json`);
    let rows = null;
    let beg = BEG_FULL;
    if (!full && fs.existsSync(file)) {
      try {
        const old = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(old.rows) && old.rows.length > 0) {
          rows = old.rows;
          if (rows[rows.length - 1][0].replaceAll('-', '') >= freshLine) {
            skipped++;
            continue;
          }
          beg = rows[rows.length - 1][0].replaceAll('-', ''); // 重叠末日一根，防半根 K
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
            source:
              klineSrc === 'tencent'
                ? 'tencent ifzq fqkline qfq（前复权，锚定抓取日；volume 单位手，amount≈close×vol×100 近似——腾讯源无成交额）'
                : 'eastmoney push2his kline klt=101 fqt=1（前复权，锚定抓取日；volume 单位手，amount 单位元）',
            fetchDate: todayIso, code, name, sector, listDate, count: rows.length,
          },
          cols: ['date', 'open', 'close', 'high', 'low', 'volume', 'amount'],
          rows,
        }),
        'utf8',
      );
      ok++;
      console.log(`OK  ${code} ${name}  ${sector}  ${rows.length}根  ${rows[0][0]}~${rows[rows.length - 1][0]}  新增${added}`);
    } catch (e) {
      failed.push(code);
      console.error(`FAIL ${code} ${name}: ${e.message}`);
      await sleep(25000);
      continue;
    }
    await sleep(700);
  }
  console.log(`\n完成: 成功 ${ok} 跳过 ${skipped} 失败 ${failed.length}${failed.length ? ` → ${failed.join(',')}` : ''}`);
  console.log('日常补数：node backtest/fetch_retail_pool.mjs（增量模式，只抓缺口不重头抓）');
})();
