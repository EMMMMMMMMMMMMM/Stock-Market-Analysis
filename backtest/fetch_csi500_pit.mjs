/**
 * 中证500 point-in-time 历史成分数据抓取 / 整理脚本
 *
 * 数据目标（对齐 docs/已实现的计划/设计方案_中证500历史成分与假启动分类.md §3.3）：
 *   backtest/data500pit/
 *     membership.json   # 历史成员区间、来源与哈希（point-in-time）
 *     status.json       # 退市 / 代码·名称变更审计轨迹及来源
 *     pool.json         # 覆盖统计、缺口与来源版本
 *     {code}.json       # 紧凑 TR 日K：meta + cols + rows
 *
 * 成分来源（设计案 §3.2 优先级：官方公告首选，第三方交叉核验）：
 *   unliftedq/index-constitution —— 中证500 历史成分（来源标注 CSINDEX 官方公告 + 东方财富）
 *   history/csi500.csv   : symbol,name,opt-in,opt-out   （opt-in=调入日, opt-out=调出日, 空=仍在成分）
 *   event/cn.csv         : event_date,event_type,old_symbol,new_symbol,old_name,new_name,source_url,notes
 *                          event_type ∈ {delisting, merger, name_change, ticker_change, ...}
 *
 * TR 日K 重建（复用 fetch_sector_tr.mjs 的已验证管线，照抄算法，不改口径）：
 *   腾讯代理网关 raw 日K + 东财/新浪双源公司行动 → TR 总回报因子
 *
 * 用法：
 *   node backtest/fetch_csi500_pit.mjs meta           # 仅由 _src_*.csv 生成 membership/status/pool
 *   node backtest/fetch_csi500_pit.mjs kline [--force] # 抓取全部成分股 TR 日K（幂等，可重试）
 *   node backtest/fetch_csi500_pit.mjs                # meta 然后 kline
 *
 * 幂等：已存在且 meta.source 含「TR」的 {code}.json 自动跳过；失败 sleep 后继续，可重跑补齐。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = process.cwd();
const OUT_DIR = path.resolve(ROOT, 'backtest/data500pit');
const SRC_HISTORY = path.resolve(OUT_DIR, '_src_csi500_history.csv');
const SRC_EVENTS = path.resolve(OUT_DIR, '_src_cn_events.csv');
const HISTORY_URL = 'https://raw.githubusercontent.com/unliftedq/index-constitution/main/history/csi500.csv';
const EVENTS_URL = 'https://raw.githubusercontent.com/unliftedq/index-constitution/main/event/cn.csv';

const _d = new Date();
const TODAY_ISO = `${_d.getFullYear()}-${String(_d.getMonth() + 1).padStart(2, '0')}-${String(_d.getDate()).padStart(2, '0')}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ==================== 通用工具 ====================

/** 简单 CSV 解析（首列不含内嵌逗号；名称含中文，按逗号切 4/8 列） */
function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length);
  const header = lines[0].split(',');
  return lines.slice(1).map((l) => {
    const c = l.split(',');
    const o = {};
    header.forEach((h, i) => (o[h.trim()] = (c[i] ?? '').trim()));
    return o;
  });
}

const codeOf = (sym) => sym.replace(/^(SH|SZ|SH|sz|sh)/i, '').padStart(6, '0');
const marketOf = (sym) => (sym.toUpperCase().startsWith('SH') ? 'SH' : 'SZ');
const txOf = (code) => (code.startsWith('6') ? 'sh' : 'sz') + code;

// ==================== 阶段 A：由源 CSV 生成 membership / status / pool ====================

function buildMeta() {
  if (!fs.existsSync(SRC_HISTORY)) throw new Error(`缺少源文件 ${SRC_HISTORY}（请先下载 history/csi500.csv）`);
  const histRaw = fs.readFileSync(SRC_HISTORY);
  const histRows = parseCsv(histRaw.toString('utf8'));

  // 按 code 聚合区间（同 code 可能多次调入调出）
  const byCode = new Map();
  for (const r of histRows) {
    const code = codeOf(r.symbol);
    const market = marketOf(r.symbol);
    if (!byCode.has(code)) byCode.set(code, { code, market, name: r.name, intervals: [] });
    const rec = byCode.get(code);
    rec.name = rec.name || r.name;
    rec.intervals.push({ effectiveFrom: r['opt-in'] || null, effectiveTo: r['opt-out'] || null });
  }

  // 区间排序 + 重叠/倒置校验
  let overlapCount = 0;
  let invertedCount = 0;
  for (const rec of byCode.values()) {
    rec.intervals.sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1));
    let prevEnd = '0000-00-00';
    for (const iv of rec.intervals) {
      if (iv.effectiveTo && iv.effectiveFrom && iv.effectiveTo < iv.effectiveFrom) invertedCount++;
      if (iv.effectiveFrom && prevEnd !== '0000-00-00' && iv.effectiveFrom < prevEnd && iv.effectiveTo) overlapCount++;
      if (iv.effectiveTo) prevEnd = iv.effectiveTo;
    }
  }

  const members = [];
  for (const rec of byCode.values()) {
    for (const iv of rec.intervals) {
      members.push({
        code: rec.code,
        market: rec.market,
        name: rec.name,
        effectiveFrom: iv.effectiveFrom,
        effectiveTo: iv.effectiveTo, // null = 仍在成分（区间开放）
        sourceDate: TODAY_ISO,
        sourceUrl: HISTORY_URL,
        sourceHash: sha256(histRaw),
      });
    }
  }

  // status：退市 / 代码·名称变更（仅保留与 CSI500 成分相关的 code）
  let eventsRows = [];
  let eventsHash = null;
  if (fs.existsSync(SRC_EVENTS)) {
    const evRaw = fs.readFileSync(SRC_EVENTS);
    eventsHash = sha256(evRaw);
    eventsRows = parseCsv(evRaw.toString('utf8'));
  }
  const statuses = [];
  let delistedCount = 0;
  for (const rec of byCode.values()) {
    const code = rec.code;
    const related = eventsRows.filter((e) => codeOf(e.old_symbol) === code || (e.new_symbol && codeOf(e.new_symbol) === code));
    const delist = related.find((e) => e.event_type === 'delisting' && codeOf(e.old_symbol) === code);
    const evs = related
      .filter((e) => e.event_type !== 'delisting' || codeOf(e.old_symbol) === code)
      .map((e) => ({
        date: e.event_date,
        type: e.event_type,
        detail: e.new_symbol ? `${e.old_name || ''}→${e.new_name || ''} (${e.old_symbol}→${e.new_symbol})` : (e.old_name || ''),
        source: e.source_url || '',
      }));
    const entry = {
      code,
      market: rec.market,
      name: rec.name,
      delisted: delist ? { date: delist.event_date, source: delist.source_url || '' } : null,
      events: evs,
    };
    if (entry.delisted) delistedCount++;
    statuses.push(entry);
  }

  // 统计
  const currentMembers = members.filter((m) => m.effectiveTo === null).length;
  const exitedMembers = members.length - currentMembers;
  const minIn = members.reduce((a, m) => (m.effectiveFrom && m.effectiveFrom < a ? m.effectiveFrom : a), '9999-12-31');
  const maxOut = members.reduce((a, m) => (m.effectiveTo && m.effectiveTo > a ? m.effectiveTo : a), '0000-00-01');

  const shCount = members.filter((m) => m.market === 'SH').length;
  const szCount = members.filter((m) => m.market === 'SZ').length;

  const membership = {
    meta: {
      description: '中证500 point-in-time 历史成分区间（半年度定期调整；临时调整未单列）',
      source: 'unliftedq/index-constitution (CSINDEX 官方公告 + 东方财富)',
      sourceUrl: HISTORY_URL,
      sourceHash: sha256(histRaw),
      fetchDate: TODAY_ISO,
      uniqueCodes: byCode.size,
      intervalRecords: members.length,
      memberVersion: TODAY_ISO,
    },
    members,
  };

  const status = {
    meta: {
      description: '退市与代码/名称变更审计轨迹（来源：交易所终止上市名单 + 吸收合并公告）',
      source: 'unliftedq/index-constitution event/cn.csv',
      sourceUrl: EVENTS_URL,
      sourceHash: eventsHash,
      fetchDate: TODAY_ISO,
      coverageNote: 'ST/*ST 与停牌 point-in-time 状态本源未覆盖；如需可由日K名称前缀或交易所公告二次补全（见 pool.json 缺口）',
    },
    statuses,
  };

  const pool = {
    meta: {
      description: '中证500 历史成分数据覆盖统计与缺口',
      fetchDate: TODAY_ISO,
      generatedBy: 'backtest/fetch_csi500_pit.mjs',
    },
    coverage: {
      uniqueCodes: byCode.size,
      intervalRecords: members.length,
      currentMembers,
      exitedMembers,
      delistedWhileMember: delistedCount,
      marketSplit: { SH: shCount, SZ: szCount },
      dateRange: { firstOptIn: minIn, lastOptOut: maxOut },
      intervalOverlaps: overlapCount,
      intervalInverted: invertedCount,
    },
    sources: {
      history: { url: HISTORY_URL, hash: sha256(histRaw), localFile: '_src_csi500_history.csv' },
      events: { url: EVENTS_URL, hash: eventsHash, localFile: '_src_cn_events.csv' },
    },
    gaps: [
      'ST/*ST 与停牌 point-in-time 状态未在源数据集中覆盖，研究侧如需可用日K名称前缀或交易所公告二次补全',
      '仅半年度定期调整区间；临时调整（特殊事件调入调出）未单独列出，按最近定期调整边界近似',
      '名称采用数据集规范化口径，历史 ST 前缀名可能已归一，需精确历史名时查 event/cn.csv',
    ],
    version: 1,
  };

  fs.writeFileSync(path.join(OUT_DIR, 'membership.json'), JSON.stringify(membership, null, 1), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'status.json'), JSON.stringify(status, null, 1), 'utf8');
  fs.writeFileSync(path.join(OUT_DIR, 'pool.json'), JSON.stringify(pool, null, 1), 'utf8');

  console.log(`[meta] 唯一成分股=${byCode.size} 区间记录=${members.length} 当前在成分=${currentMembers} 已调出=${exitedMembers} 任内退市=${delistedCount}`);
  console.log(`[meta] 区间重叠=${overlapCount} 倒置=${invertedCount} 日期范围 ${minIn} ~ ${maxOut}`);
  console.log('[meta] 已写出 membership.json / status.json / pool.json');
}

// ==================== 阶段 B：TR 日K 抓取（复用 fetch_sector_tr.mjs 管线） ====================

const SEGMENTS = [
  ['2007-01-01', '2012-06-30'], ['2012-07-01', '2014-12-31'], ['2015-01-01', '2017-06-30'],
  ['2017-07-01', '2019-12-31'], ['2020-01-01', '2022-06-30'], ['2022-07-01', '2024-12-31'],
  ['2025-01-01', TODAY_ISO],
];

async function fetchSeg(tx, b, e) {
  const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=${tx},day,${b},${e},640,`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  const arr = j?.data?.[tx]?.day;
  if (arr == null) throw new Error('无day键');
  return arr;
}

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

async function fetchDividendsEM(code) {
  const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_SHAREBONUS_DET&columns=ALL'
    + `&filter=(SECURITY_CODE%3D%22${code}%22)&pageNumber=1&pageSize=500&sortColumns=EX_DIVIDEND_DATE&sortTypes=1`;
  for (let a = 1; a <= 4; a++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Referer: 'https://data.eastmoney.com/' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      if (j?.success === false && j?.code === 9201) return [];
      const rows = j?.result?.data;
      if (rows == null) throw new Error('无data');
      return rows
        .filter((r) => r.EX_DIVIDEND_DATE && (+r.PRETAX_BONUS_RMB > 0 || +r.BONUS_RATIO > 0 || +r.IT_RATIO > 0))
        .map((r) => ({ date: r.EX_DIVIDEND_DATE.slice(0, 10), d: +r.PRETAX_BONUS_RMB || 0, s: +r.BONUS_RATIO || 0, z: +r.IT_RATIO || 0 }));
    } catch (e) {
      if (a === 4) throw e;
      await sleep(2000 * a);
    }
  }
  return [];
}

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
  return { dividends: [], placements: [] };
}

function parseSinaPage(html) {
  const dividends = [], placements = [];
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const tRe = /<table[^>]*>([\s\S]*?)<\/table>/g;
  let tm;
  while ((tm = tRe.exec(html)) !== null) {
    const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
    let trm;
    while ((trm = trRe.exec(tm[1])) !== null) {
      const tds = [];
      const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/g;
      let tdm;
      while ((tdm = tdRe.exec(trm[1])) !== null) tds.push(tdm[1].replace(/<[^>]+>/g, '').trim());
      if (tds.length >= 9 && tds.length <= 10 && dateRe.test(tds[5])) {
        const d = +tds[3] || 0, s = +tds[1] || 0, z = +tds[2] || 0;
        if (d > 0 || s > 0 || z > 0) dividends.push({ date: tds[5], d, s, z });
      } else if (tds.length >= 11 && dateRe.test(tds[4])) {
        const ratio = +tds[1] || 0, price = +tds[2] || 0;
        if (ratio > 0 && price > 0) placements.push({ date: tds[4], ratio, price });
      }
    }
  }
  return { dividends, placements };
}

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

function buildTR(rawBars, divEvents, placements) {
  const evByBar = new Map();
  const applyAt = (date, factorFn) => {
    let idx = rawBars.findIndex((x) => x[0] >= date);
    if (idx < 0) return;
    if (idx === 0 && rawBars[0][0] > date) return;
    const f = factorFn(idx);
    evByBar.set(idx, (evByBar.get(idx) || 1) * f);
  };
  for (const ev of divEvents) {
    applyAt(ev.date, (idx) => 1 + (ev.s + ev.z) / 10 + ev.d / 10 / +rawBars[idx][2]);
  }
  for (const ev of placements) {
    applyAt(ev.date, (idx) => {
      if (idx === 0) return 1;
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
    const open = +x[1] * factor, close = +x[2] * factor, high = +x[3] * factor, low = +x[4] * factor;
    const vol = Math.round(+x[5] * 100);
    rows.push([x[0], +open.toFixed(4), +close.toFixed(4), +high.toFixed(4), +low.toFixed(4), vol, Math.round(close * vol)]);
  }
  return { rows, applied: evByBar.size };
}

function isTRFile(file) {
  if (!fs.existsSync(file)) return false;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof j?.meta?.source === 'string' && j.meta.source.includes('TR');
  } catch { return false; }
}

async function fetchKline(force) {
  const membership = JSON.parse(fs.readFileSync(path.join(OUT_DIR, 'membership.json'), 'utf8'));
  const nameByCode = new Map();
  for (const m of membership.members) nameByCode.set(m.code, m.name);
  const codes = [...new Set(membership.members.map((m) => m.code))];
  console.log(`\n=== TR 日K 抓取：${codes.length} 只唯一成分股 ===`);
  const disagreements = [], failed = [];
  let ok = 0, skipped = 0;
  for (const code of codes) {
    const outFile = path.join(OUT_DIR, `${code}.json`);
    if (!force && isTRFile(outFile)) { skipped++; continue; }
    const tx = txOf(code);
    const sName = nameByCode.get(code) || '';
    try {
      const rawBars = await fetchRawAll(tx);
      const emEvents = await fetchDividendsEM(code);
      const sinaData = await fetchDividendsSina(code);
      const { events, placements } = mergeEvents(emEvents, sinaData, code, sName, disagreements);
      const { rows, applied } = buildTR(rawBars, events, placements);
      const evIn = events.filter((e) => e.date >= rawBars[0][0] && e.date <= rawBars.at(-1)[0]).length;
      const pgIn = placements.filter((e) => e.date >= rawBars[0][0] && e.date <= rawBars.at(-1)[0]).length;
      fs.writeFileSync(outFile, JSON.stringify({
        meta: {
          source: '腾讯代理网关 raw + 东财/新浪双源事件 → TR 总回报口径（volume 单位股，amount 单位元）',
          fetchDate: TODAY_ISO, code, name: sName, industry: 'unknown',
          count: rows.length, events: evIn, placements: pgIn, applied,
          memberVersion: TODAY_ISO,
          rawRange: `${rawBars[0][0]} ~ ${rawBars.at(-1)[0]}`,
        },
        cols: ['date', 'open', 'close', 'high', 'low', 'volume', 'amount'],
        rows,
      }), 'utf8');
      ok++;
      if (ok % 25 === 0) console.log(`进度 ${ok}/${codes.length}：OK ${code} ${sName} ${rows.length}根 事件${evIn}+配股${pgIn}`);
    } catch (e) {
      failed.push(`${code} ${sName}`);
      console.error(`FAIL ${code} ${sName}: ${e.message}`);
      await sleep(20000);
      continue;
    }
    await sleep(400);
  }
  console.log(`\nTR 日K 完成：成功 ${ok} / 跳过已存在 ${skipped} / 失败 ${failed.length}`);
  if (disagreements.length) console.log(`双源同日不一致 ${disagreements.length} 条（已取总额较大源）`);
  if (failed.length) console.log(`失败清单：${failed.join('; ')}`);
}

// ==================== 入口 ====================

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const args = process.argv.slice(2);
  const cmd = args.find((a) => !a.startsWith('--')) || 'all';
  const force = args.includes('--force');
  if (cmd === 'meta') {
    buildMeta();
  } else if (cmd === 'kline') {
    if (!fs.existsSync(path.join(OUT_DIR, 'membership.json'))) buildMeta();
    await fetchKline(force);
  } else {
    buildMeta();
    await fetchKline(force);
  }
})();
