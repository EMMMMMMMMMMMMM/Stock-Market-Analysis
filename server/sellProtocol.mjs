/**
 * S 信号卖出协议引擎模块（服务端 I/O 与编排，纯判定逻辑复用 app/src/core/sellProtocol.ts）
 * 每个交易日 15:12（收盘扫描与分钟落盘之后）执行一轮 scanSellProtocol：
 *   1) 轮动状态：银行/科技篮子 20 日动量差 → data/rotation.json（逐日累积，前端经 /api/rotation 读取）
 *   2) 资金流档案：自选+持仓股近 30 日资金流合并落盘 data/fundflow_history.json——
 *      东财接口仅 120 天滚动窗口，每日落盘是突破样本约束、攒一年复验数据的唯一路径
 *   3) 协议扫描：日K realSignals 找近期 S 信号 → 吸筹/回流判定 → data/sell_protocol.json 快照
 *      + 事件推送（新 S 信号给执行建议并生成交易计划；窗口内主力回流发「卖出熔断」预警）
 *      R1 事件顺延（3R 决策记录 2026-09-04）：观察窗撞 FOMC/非农反应日时延长至 3 个交易日，
 *      判定与文案由 core/sellProtocol.ts 单一实现源提供（windowDays/eventDefer）
 *   4) 轮动分类缓存（方案① 2026-09-04）：自选+持仓全集逐股拉东财行业（f127）经四级分类链
 *      （ETF 映射→代表表→行业归类）判定侧别 → data/side_map_cache.json（Account 对冲面板经
 *      /api/side-map 读取复用，避免前端重复拉板块）；行业拉取失败回退代表表现状，协议永不中断
 * 事件去重与 scanClose 同构：跨日由 engine.sigKeys 把关（dsig|code|S|date / …|halt），当日由 pushedKeys 把关
 */
import fs from 'node:fs';
import path from 'node:path';
import * as ind from '../app/src/core/indicators.ts';
import * as sp from '../app/src/core/sellProtocol.ts';

const DATA_DIR = process.env.DATA_DIR || path.resolve(import.meta.dirname, '..', 'data');
const ROTATION_FILE = path.join(DATA_DIR, 'rotation.json');
const FUNDFLOW_FILE = path.join(DATA_DIR, 'fundflow_history.json');
const PROTO_FILE = path.join(DATA_DIR, 'sell_protocol.json');
const SIDE_CACHE_FILE = path.join(DATA_DIR, 'side_map_cache.json');

/** YYYY-MM-DD（本地时区） */
function dateStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** YYYY-MM-DD HH:mm（本地时区） */
function timeStr(d = new Date()) {
  return `${dateStr(d)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 6 位代码转东财市场前缀（与 engine.mjs mktOf 同口径） */
function mktOf(code) {
  if (/^92/.test(code)) return 'bj';
  if (/^[569]/.test(code)) return 'sh';
  if (/^[023]/.test(code)) return 'sz';
  if (/^1[568]/.test(code)) return 'sz';
  return 'bj';
}

/** 带超时与重试的 fetch JSON（东财限流常见，3 次线性退避） */
async function fetchJsonRetry(url, tries = 3, ms = 8000) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const r = await fetch(url, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' },
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (err) {
      lastErr = err;
      if (i < tries) await new Promise((r2) => setTimeout(r2, 800 * i));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

/**
 * 东财资金流日史（与前端 fetchFundFlow 同接口同字段序）：
 * f51 日期、f52 主力、f53 小单、f54 中单、f55 大单、f56 超大单、f57 主力净占比、f58 小单净占比；
 * 金额单位元 → 折算万元，返回按日期升序的 FundFlowDay 结构
 */
async function fetchFundFlowDaily(code, lmt = 30) {
  const secid = `${mktOf(code) === 'sh' ? 1 : 0}.${code}`;
  const url = `https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?secid=${secid}&lmt=${lmt}&klt=101`
    + '&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58';
  const j = await fetchJsonRetry(url);
  const lines = j?.data?.klines;
  if (!Array.isArray(lines) || lines.length === 0) throw new Error('资金流数据为空');
  return lines.map((line) => {
    const [date, main, small, mid, large, superLarge, mainPct, smallPct] = line.split(',');
    return {
      date,
      main: Math.round(+main / 10000),
      superLarge: Math.round(+superLarge / 10000),
      large: Math.round(+large / 10000),
      mid: Math.round(+mid / 10000),
      small: Math.round(+small / 10000),
      mainPct: +mainPct,
      smallPct: +smallPct,
    };
  });
}

/** JSON 文件读取（不存在/损坏返回 null，由调用方按首次创建处理） */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** ETF/LOF 代码判定（与 core/sellProtocol.ts isFundCode 同口径；ETF 的 f127 行业无意义，不拉行业） */
const isFundCode = (code) => /^5/.test(code) || /^1[568]/.test(code);

/**
 * 东财个股行业（f127，push2 单股接口，与前端 fetchSector 同源；仅取行业字段）
 * 返回非空行业名或 undefined（失败/空值——调用方回退代表表现状）
 */
async function fetchIndustry(code) {
  const secid = `${mktOf(code) === 'sh' ? 1 : 0}.${code}`;
  const url = `https://push2.eastmoney.com/api/qt/stock/get?secid=${secid}&fields=f57,f127`;
  const j = await fetchJsonRetry(url);
  const ind = j?.data?.f127;
  return typeof ind === 'string' && ind !== '' ? ind : undefined;
}

/**
 * 创建卖出协议引擎实例
 * deps：fetchKLine（K 线拉取，engine 注入）/ loadWatchlist / getPositions（持仓回放）/
 *       emitEvent（事件统一入口）/ addEnginePlan（交易计划）/ loadEngineState / saveEngineState /
 *       nextTradingDay（下一交易日串，P2 台账 S 计划预期执行日用）
 */
export function createSellProtocol(deps) {
  const status = { lastResult: null };

  /** 篮子 20 日动量（成分股各自 close/close[-21]，均值；有效成分不足返回 null） */
  async function basketMom20(codes, minCount) {
    const rets = [];
    for (const code of codes) {
      let k = null;
      try { k = await deps.fetchKLine(code, 'day', 60); } catch { k = null; }
      if (!k || k.length < 21) continue;
      rets.push(k[k.length - 1].close / k[k.length - 21].close - 1);
    }
    if (rets.length < minCount) return null;
    return rets.reduce((a, b) => a + b, 0) / rets.length;
  }

  /**
   * 轮动状态计算与落盘：银行/科技篮子 20 日动量差 → data/rotation.json
   * 失败返回 null（协议继续执行，走通用分支不套轮动门控）
   */
  async function computeRotation() {
    const bankMom = await basketMom20(sp.BANK_BASKET, 2);
    const techMom = await basketMom20(sp.TECH_BASKET, 3);
    if (bankMom == null || techMom == null) return null;
    const rot = (bankMom - techMom) * 100;
    const cur = {
      date: dateStr(),
      rot: +rot.toFixed(2),
      bankMom: +(bankMom * 100).toFixed(2),
      techMom: +(techMom * 100).toFixed(2),
      side: sp.rotationSideOf(rot),
    };
    const old = readJson(ROTATION_FILE);
    const history = Array.isArray(old?.history) ? old.history.filter((h) => h && h.date && h.date !== cur.date) : [];
    history.push({ date: cur.date, rot: cur.rot, side: cur.side });
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(ROTATION_FILE, JSON.stringify({
      updated: cur.date, current: cur, history: history.slice(-250),
    }, null, 2));
    return cur;
  }

  /** 资金流档案 → FundFlowDay[]（今日实时抓取失败时的兜底，档案已含此前每日落盘值） */
  function historyToFfDays(slot) {
    if (!slot?.days) return [];
    return Object.keys(slot.days).sort().map((d) => ({ date: d, ...slot.days[d] }));
  }

  /** 卖出协议扫描主流程（幂等：事件跨日去重、文件整存整取） */
  async function scanSellProtocol() {
    const today = dateStr();
    const watch = deps.loadWatchlist().stocks;
    const positions = deps.getPositions();
    const codes = [...new Set([...watch.map((s) => s.code), ...positions.map((p) => p.code)])];
    const nameOf = (code) => watch.find((s) => s.code === code)?.name
      ?? positions.find((p) => p.code === code)?.name ?? code;

    const rotation = await computeRotation();

    const es = deps.loadEngineState();
    if (!Array.isArray(es.sigKeys)) es.sigKeys = [];
    const summary = { date: today, codes: codes.length, rotation, signals: [], halts: [], archived: 0, failed: [] };

    // 资金流档案（读改写一次，滚动保留每股最近 500 日）
    const hist = { updated: today, stocks: readJson(FUNDFLOW_FILE)?.stocks ?? {} };

    // 轮动分类缓存（方案①：自选+持仓全集，无论有无 S 信号均入缓存，供 Account 对冲面板复用）
    const sideCache = { updated: today, stocks: {} };

    const protoStocks = [];
    for (const code of codes) {
      let daily = null;
      try { daily = await deps.fetchKLine(code, 'day', 320); } catch { daily = null; }
      let ff = null;
      try { ff = await fetchFundFlowDaily(code, 30); } catch { ff = null; }

      if (ff) {
        const slot = hist.stocks[code] ?? { name: nameOf(code), days: {} };
        slot.name = nameOf(code);
        for (const d of ff) slot.days[d.date] = {
          main: d.main, superLarge: d.superLarge, large: d.large,
          mid: d.mid, small: d.small, mainPct: d.mainPct, smallPct: d.smallPct,
        };
        const keys = Object.keys(slot.days).sort().slice(-500);
        slot.days = Object.fromEntries(keys.map((k) => [k, slot.days[k]]));
        hist.stocks[code] = slot;
        summary.archived++;
      } else {
        summary.failed.push(code);
      }

      // 行业归类（ETF 不拉——f127 无意义；失败回退 undefined 走代表表现状）
      let industry;
      if (!isFundCode(code)) {
        try { industry = await fetchIndustry(code); } catch { industry = undefined; }
      }
      sideCache.stocks[code] = {
        side: sp.sellSideOf(code, industry),
        source: sp.sideSourceOf(code, industry),
        industry: industry ?? null,
      };

      // 协议判定（今日抓取失败时用档案兜底；日K 拉取失败则跳过该股）
      const ffDays = ff ?? historyToFfDays(hist.stocks[code]);
      if (!daily || !Array.isArray(daily) || daily.length < 2) continue;
      const view = sp.buildSellProtocol(daily, ind.realSignals(daily), ffDays, rotation, code, industry);
      if (!view) continue;
      const name = nameOf(code);
      protoStocks.push({
        code, name, sigDate: view.sigDate, reason: view.reason, daysSince: view.daysSince,
        phase: view.phase, phaseText: view.phaseText, reflow: view.reflow, windowFfDays: view.windowFfDays,
        windowDays: view.windowDays, eventDefer: view.eventDefer,
        acc: view.acc, side: view.side, sideSource: view.sideSource, advice: view.advice,
      });

      // 事件一：新 S 信号 → 执行建议 + 交易计划（sigKeys 跨日终身去重）
      const sigKey = `dsig|${code}|S|${view.sigDate}`;
      if (!es.sigKeys.includes(sigKey)) {
        const r = await deps.emitEvent({
          key: `${sigKey}|${today}`,
          event: {
            id: `e${Date.now()}_dsig_${code}_${view.sigDate}`, time: timeStr(),
            code, name, level: 'info',
            message: `【卖出协议】${name} ${view.sigDate} 日K S 信号（${view.reason}）→ ${view.advice.title}：${view.advice.detail}`,
            read: false,
          },
        });
        if (r.created) {
          es.sigKeys.push(sigKey);
          if (es.sigKeys.length > 500) es.sigKeys.splice(0, es.sigKeys.length - 500);
          summary.signals.push({ code, name, date: view.sigDate, advice: view.advice.title });
          // P2 执行偏差台账：sigClose 取信号日日K真实收盘（daily 为当日拉取的日线序列）
          const sigClose = daily.find((k) => k.date === view.sigDate)?.close;
          deps.addEnginePlan(code, name, 'S',
            `【卖出协议】${name}(${code}) ${view.sigDate} 日K S 信号（${view.reason}），${view.advice.title}，${sp.windowRuleText(view.windowDays, view.eventDefer)}`,
            { sigClose, execDate: deps.nextTradingDay?.(), signalDate: view.sigDate, signalScope: 'daily-protocol' });
        }
      }

      // 事件二：观察窗口内主力回流 → 卖出熔断预警（仅可执行时点推送，窗口外仅面板展示；R1 顺延时窗口为 3 日）
      if (view.reflow && view.daysSince <= view.windowDays) {
        const haltKey = `${sigKey}|halt`;
        if (!es.sigKeys.includes(haltKey)) {
          const r = await deps.emitEvent({
            key: `${haltKey}|${today}`,
            event: {
              id: `e${Date.now()}_halt_${code}_${view.sigDate}`, time: timeStr(),
              code, name, level: 'warn',
              message: `【卖出熔断】${name} S 信号（${view.sigDate}）后主力回流：${view.reflow.date} 净占比 +${view.reflow.pct.toFixed(1)}%，误报概率高，停止剩余卖出保留底仓（不回补）`,
              read: false,
            },
          });
          if (r.created) {
            es.sigKeys.push(haltKey);
            if (es.sigKeys.length > 500) es.sigKeys.splice(0, es.sigKeys.length - 500);
            summary.halts.push({ code, name, date: view.reflow.date, pct: view.reflow.pct });
          }
        }
      }

      await new Promise((r) => setTimeout(r, 400)); // 限流间隔
    }

    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FUNDFLOW_FILE, JSON.stringify(hist, null, 2));
    fs.writeFileSync(PROTO_FILE, JSON.stringify({ updated: today, rotation, stocks: protoStocks }, null, 2));
    fs.writeFileSync(SIDE_CACHE_FILE, JSON.stringify(sideCache, null, 2));

    es.lastSellProtoDate = today;
    deps.saveEngineState(es);
    status.lastResult = summary;
    return summary;
  }

  return { scanSellProtocol, getLastResult: () => status.lastResult };
}
