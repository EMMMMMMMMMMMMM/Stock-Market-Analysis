/**
 * research_intraday_confirm.mjs — 分时数据地基验证（3O ④-补 预命名脚本）
 * 本版实现验证②：T 买卖点分时结构——k3 买点日（触发日/买入日）的分时形态
 *   （开盘恐慌 vs 冲高回落等）对 T 轮收益的区分度；
 * 验证①（观察层三角分时回放，intradaySignals 按日回放）待 60/60 数据达标后在同脚本扩展。
 *
 * 定位声明：不预设「分时确认有价值」——证伪同样是产出（3F/3O 已证伪延迟成交与三角净贡献）。
 *
 * 数据流（全部本地，无网络，幂等可每日重跑）：
 *   data/minutes/{code}/{date}.json — 分钟序列（items: time/price/avg/volume，1 分钟或 5 分钟回补）
 *   data/reports.json               — 每日持仓快照（自选「核心持仓」组，日报缺失日不外推）
 *   data/engine.json                — stopWatch（引擎 B 信号虚拟持仓入场）
 *   data/account.json               — 实际成交记录（用户真实持仓窗口与成交价参照）
 *
 * T 状态机（与 backtest/portfolio/simulate.mjs tOverlayDetail 逐条同构）：
 *   锚 = 入场日开盘；峰值 peak = max(锚, 逐日收盘)；
 *   空仓时当日收盘 ≤ peak×(1−T_K) → 次日开盘买；持有中收盘 ≥ 买价×(1+T_J) → 次日开盘卖；
 *   T_K=3%、T_J=5%（k3/j5 最强参数）；窗口真实结束仍持有 → 末日收盘结算（对齐回测 settle 语义）；
 *   窗口延伸至数据前沿（持仓仍在）→ 轮次标记 open（在途），次日重跑自然推进；
 *   前沿挂单（触发未成交）→ 标记 pendingBuy，供盯守参考。
 *
 * 形态分类 v1.1（预注册规则，先于样本定稿，防过拟合；闭合样本 0 时补全分类法仍属预注册）：
 *   开盘恐慌：gap ≤ −1% 且 日内位置 ≥ 0.5（低开收回）
 *   冲高回落：早盘 30 分 ≥ +0.8% 且 日内位置 ≤ 0.3（冲高收低）
 *   单边下挫：gap ≤ −0.5% 且 日内位置 ≤ 0.2（跳空低开收在低位）
 *   盘中下挫：|gap| ≤ 0.5% 且 早盘 30 分 ≤ −1% 且 收阴 且 日内位置 ≤ 0.5（无跳空的日内卖压）
 *   强势单边：日内位置 ≥ 0.8 且 收阳
 *   其余：震荡
 *
 * 统计门槛：闭合 T 轮 < 20 视为案例分析模式（只描述不推断），达到后做形态 × 收益区分度检验。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve('.');
const MIN_DIR = path.join(ROOT, 'data/minutes');
const OUT_DIR = path.join(ROOT, 'backtest/output_intraday');
const T_K = 0.03, T_J = 0.05;
const SLIP = 0.001, BUY_COST = 0.00026, SELL_COST = 0.00076;
const CLOSED_GATE = 20;

/* ---------------- 分钟数据加载 ---------------- */

/** 读取单日分钟文件 → 结构化日K + 分时路径（缺文件/过短返回 null） */
function loadDay(code, date) {
  const file = path.join(MIN_DIR, code, `${date}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    const it = d.items;
    if (!Array.isArray(it) || it.length < 40) return null;
    const prices = it.map((x) => x.price);
    // 取整点路径价：10:00（早盘 30 分方向）与 14:30（尾盘动能参照）
    const atOrBefore = (t) => {
      let v = null;
      for (const x of it) { if (x.time <= t) v = x.price; else break; }
      return v;
    };
    return {
      date, open: prices[0], close: prices[prices.length - 1], prevClose: d.prevClose ?? null,
      high: Math.max(...prices), low: Math.min(...prices),
      vwap: it[it.length - 1].avg ?? null,
      p1000: atOrBefore('10:00'), p1430: atOrBefore('14:30'),
      granularity: it.length >= 100 ? '1m' : '5m',
    };
  } catch { return null; }
}

/** 全部交易日历（分钟文件日期并集，升序） */
function tradingCalendar() {
  const set = new Set();
  for (const code of fs.readdirSync(MIN_DIR)) {
    for (const f of fs.readdirSync(path.join(MIN_DIR, code))) set.add(f.replace('.json', ''));
  }
  return [...set].sort();
}

/* ---------------- 分时特征与形态分类 ---------------- */

function dayFeatures(day) {
  const gap = day.prevClose ? day.open / day.prevClose - 1 : null;
  const m30 = day.p1000 != null ? day.p1000 / day.open - 1 : null;
  const posInDay = day.high > day.low ? (day.close - day.low) / (day.high - day.low) : 0.5;
  const tail = day.p1430 != null ? day.close / day.p1430 - 1 : null;
  const vwapDev = day.vwap ? day.close / day.vwap - 1 : null;
  let form = '震荡';
  if (gap != null && gap <= -0.01 && posInDay >= 0.5) form = '开盘恐慌';
  else if (m30 != null && m30 >= 0.008 && posInDay <= 0.3) form = '冲高回落';
  else if (gap != null && gap <= -0.005 && posInDay <= 0.2) form = '单边下挫';
  else if (gap != null && Math.abs(gap) <= 0.005 && m30 != null && m30 <= -0.01 && day.close < day.open && posInDay <= 0.5) form = '盘中下挫';
  else if (posInDay >= 0.8 && day.close >= day.open) form = '强势单边';
  return { gap, m30, posInDay, tail, vwapDev, form };
}

const pct = (x) => (x == null ? 'null' : (x * 100).toFixed(2) + '%');
const featOf = (days, date) => {
  const d = days.get(date);
  if (!d) return null;
  return { ...dayFeatures(d), open: d.open, close: d.close, granularity: d.granularity };
};

/* ---------------- 持仓窗口重建（三源合并） ---------------- */

function holdingWindows(calendar) {
  const idx = new Map(calendar.map((d, i) => [d, i]));
  const frontier = calendar[calendar.length - 1];
  const spans = new Map(); // code → [{from, to, origins:Set, fill}]
  const addSpan = (code, from, to, origin, fill = null) => {
    if (!idx.has(from) || !idx.has(to)) return;
    if (!spans.has(code)) spans.set(code, []);
    spans.get(code).push({ from, to, origins: new Set([origin]), fill });
  };

  // 源 1：账户实际成交（净持仓 0→正 开窗，正→0 关窗；fill 记首笔成交价供参照）
  const acct = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/account.json'), 'utf8'));
  const byCode = new Map();
  for (const t of [...acct.trades].sort((a, b) => (a.time || '').localeCompare(b.time || ''))) {
    if (!byCode.has(t.code)) byCode.set(t.code, []);
    byCode.get(t.code).push(t);
  }
  for (const [code, trades] of byCode) {
    let qty = 0, openFrom = null, openFill = null;
    for (const t of trades) {
      const date = (t.time || '').slice(0, 10);
      const prev = qty;
      qty += t.direction === 'buy' ? t.qty : -t.qty;
      if (prev <= 0 && qty > 0) { openFrom = date; openFill = t.price; }
      if (prev > 0 && qty <= 0 && openFrom) { addSpan(code, openFrom, date, 'account', openFill); openFrom = null; }
    }
    if (openFrom) addSpan(code, openFrom, frontier, 'account', openFill);
  }

  // 源 2：日报核心持仓快照（连续出现日 → 窗口）
  const reports = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/reports.json'), 'utf8'));
  const arr = Array.isArray(reports) ? reports : Object.values(reports);
  const heldDates = new Map();
  for (const rep of arr) {
    for (const p of rep.positions || []) {
      if (!heldDates.has(p.code)) heldDates.set(p.code, []);
      heldDates.get(p.code).push(rep.date);
    }
  }
  for (const [code, dates] of heldDates) {
    dates.sort();
    let runFrom = null, prevI = null;
    const flush = () => { if (runFrom != null) addSpan(code, runFrom, calendar[prevI], 'reports'); runFrom = null; };
    for (const d of dates) {
      const i = idx.get(d);
      if (i == null) continue;
      if (runFrom == null) runFrom = d;
      else if (i !== prevI + 1) { flush(); runFrom = d; }
      prevI = i;
    }
    flush();
  }

  // 源 3：引擎 B 信号虚拟持仓（stopWatch 入场日 → 前沿）
  const eng = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/engine.json'), 'utf8'));
  for (const [code, w] of Object.entries(eng.stopWatch || {})) {
    if (w.entryDate) addSpan(code, w.entryDate, frontier, 'engineB');
  }

  // 合并同股重叠/相邻窗口
  const merged = [];
  for (const [code, list] of spans) {
    list.sort((a, b) => idx.get(a.from) - idx.get(b.from));
    let cur = null;
    for (const s of list) {
      if (cur && idx.get(s.from) <= idx.get(cur.to) + 1) {
        if (idx.get(s.to) > idx.get(cur.to)) cur.to = s.to;
        for (const o of s.origins) cur.origins.add(o);
        if (s.fill != null) cur.fill = s.fill;
      } else {
        if (cur) merged.push({ code, ...cur });
        cur = { from: s.from, to: s.to, origins: new Set(s.origins), fill: s.fill };
      }
    }
    if (cur) merged.push({ code, ...cur });
  }
  return merged.map((w) => ({ ...w, origins: [...w.origins], live: w.to === frontier }));
}

/* ---------------- T 状态机重放 ---------------- */

function replayT(win, calendar, idx) {
  const days = new Map();
  for (let i = idx.get(win.from); i <= idx.get(win.to); i++) {
    const d = loadDay(win.code, calendar[i]);
    if (d) days.set(calendar[i], d);
  }
  const dates = [...days.keys()];
  if (!dates.length) return { note: '窗口内无分钟数据' };
  const anchor = days.get(dates[0]).open;

  const rounds = [], signals = [];
  let held = null, pending = null, pendingDate = null, peak = anchor;
  for (const date of dates) {
    const day = days.get(date);
    peak = Math.max(peak, day.close);
    // 1) 挂单执行（挂单由前一日收盘条件产生，当日开盘成交）
    if (pending === 'buy' && held == null) {
      held = { triggerDate: pendingDate, buyDate: date, buyPrice: day.open };
      held.buyNet = day.open * (1 + SLIP) * (1 + BUY_COST);
      pending = null;
    } else if (pending === 'sell' && held != null) {
      const sellNet = day.open * (1 - SLIP) * (1 - SELL_COST);
      Object.assign(held, { sellTriggerDate: pendingDate, sellDate: date, sellPrice: day.open, netReturn: sellNet / held.buyNet - 1, status: 'closed' });
      rounds.push(held); held = null; pending = null;
    }
    // 2) 收盘条件 → 挂次日单
    if (held == null) {
      if (day.close <= peak * (1 - T_K)) { pending = 'buy'; pendingDate = date; }
    } else if (day.close >= held.buyPrice * (1 + T_J)) { pending = 'sell'; pendingDate = date; }
  }
  // 3) 窗口收尾：真实结束（非前沿）→ 末日收盘结算；仍在持仓（前沿）→ open 在途
  if (held) {
    const last = days.get(dates[dates.length - 1]);
    const sellNet = last.close * (1 - SLIP) * (1 - SELL_COST);
    const unrealized = sellNet / held.buyNet - 1;
    if (win.live) {
      Object.assign(held, { status: 'open', unrealized, nextSellTrigger: +(held.buyPrice * (1 + T_J)).toFixed(3), frontierDate: dates[dates.length - 1] });
    } else {
      Object.assign(held, { status: 'windowSettled', settleDate: dates[dates.length - 1], settlePrice: last.close, netReturn: sellNet / held.buyNet - 1 });
    }
    rounds.push(held);
  }
  if (pending === 'buy') signals.push({ type: 'pendingBuy', triggerDate: pendingDate, execNext: '次日开盘', triggerFeat: featOf(days, pendingDate) });
  if (pending === 'sell') signals.push({ type: 'pendingSell', triggerDate: pendingDate, execNext: '次日开盘' });

  for (const r of rounds) {
    r.triggerFeat = featOf(days, r.triggerDate);
    r.buyFeat = featOf(days, r.buyDate);
    if (r.sellTriggerDate) r.sellTriggerFeat = featOf(days, r.sellTriggerDate);
    if (r.sellDate) r.sellFeat = featOf(days, r.sellDate);
  }
  return { rounds, signals, anchor, dayCount: dates.length };
}

/* ---------------- 主流程 ---------------- */

const calendar = tradingCalendar();
const idx = new Map(calendar.map((d, i) => [d, i]));
const windows = holdingWindows(calendar);

console.log(`交易日历 ${calendar[0]} ~ ${calendar[calendar.length - 1]}（${calendar.length} 天）`);
console.log('\n===== 持仓窗口（三源合并） =====');
for (const w of windows) console.log(`${w.code} ${w.from} ~ ${w.to}${w.live ? '（在持仓）' : ''} [${w.origins.join('+')}]${w.fill ? ' 实际成交 ' + w.fill : ''}`);

const ledger = [], pendingSignals = [];
for (const w of windows) {
  const { rounds, signals, anchor, dayCount, note } = replayT(w, calendar, idx);
  if (note) { console.log(`\n${w.code}: ${note}`); continue; }
  console.log(`\n===== ${w.code}（锚 ${anchor}，${dayCount} 个有效分钟日） =====`);
  if (!rounds.length && !signals.length) { console.log('无 T 触发'); continue; }
  for (const r of rounds) {
    const t = r.triggerFeat, b = r.buyFeat;
    console.log(`T轮：触发 ${r.triggerDate}［${t?.form}｜gap ${pct(t?.gap)}｜早盘30分 ${pct(t?.m30)}｜日内位置 ${(t?.posInDay ?? 0).toFixed(2)}］`);
    console.log(`     买入 ${r.buyDate} @${r.buyPrice}［${b?.form}｜gap ${pct(b?.gap)}｜日内位置 ${(b?.posInDay ?? 0).toFixed(2)}］`);
    if (r.status === 'closed') console.log(`     卖出触发 ${r.sellTriggerDate}［${r.sellTriggerFeat?.form}］→ 卖 ${r.sellDate} @${r.sellPrice}［${r.sellFeat?.form}］净收益 ${pct(r.netReturn)}`);
    else if (r.status === 'open') console.log(`     在途：前沿 ${r.frontierDate}，浮盈（净）${pct(r.unrealized)}，卖出触发价 ${r.nextSellTrigger}`);
    else if (r.status === 'windowSettled') console.log(`     窗口结束结算 ${r.settleDate} @${r.settlePrice}，净收益 ${pct(r.netReturn)}`);
    ledger.push({ code: w.code, origins: w.origins, anchor, ...r });
  }
  for (const s of signals) {
    console.log(`挂单：${s.type} ${s.triggerDate}（次日开盘执行）${s.triggerFeat ? '［' + s.triggerFeat.form + '］' : ''}`);
    pendingSignals.push({ code: w.code, ...s });
  }
}

const closed = ledger.filter((r) => r.status === 'closed' || r.status === 'windowSettled');
const open = ledger.filter((r) => r.status === 'open');
console.log('\n===== 轮次统计 =====');
console.log(`T 轮 ${ledger.length}：闭合 ${closed.length}（其中窗口结算 ${closed.filter((r) => r.status === 'windowSettled').length}）/ 在途 ${open.length} / 前沿挂单 ${pendingSignals.length}`);
if (closed.length < CLOSED_GATE) {
  console.log(`闭合轮 ${closed.length} < ${CLOSED_GATE}：区分度统计功效不足，当前为案例分析模式（只描述不推断）。`);
  console.log('样本随持仓期自然积累（T 触发密度 ≈ 持仓股每 1~3 周一次 3% 峰值回撤），每交易日重跑本脚本幂等更新台账。');
} else {
  console.log('闭合轮已达统计门槛，可做形态 × 收益区分度检验（本版未实现，达标后扩展）。');
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const out = {
  meta: {
    generatedAt: new Date().toISOString(), script: 'research_intraday_confirm.mjs',
    validation: '② T 买卖点分时结构（① 三角回放待 60/60 后扩展）',
    dataWindow: [calendar[0], calendar[calendar.length - 1]],
    params: { T_K, T_J, SLIP, BUY_COST, SELL_COST, closedGate: CLOSED_GATE },
    formRules: 'v1.1｜开盘恐慌 gap≤−1%且位置≥0.5｜冲高回落 早盘30分≥+0.8%且位置≤0.3｜单边下挫 gap≤−0.5%且位置≤0.2｜盘中下挫 |gap|≤0.5%且早盘30分≤−1%且收阴且位置≤0.5｜强势单边 位置≥0.8且收阳',
  },
  windows, rounds: ledger, pendingSignals,
  stats: { total: ledger.length, closed: closed.length, open: open.length, mode: closed.length < CLOSED_GATE ? 'caseStudy' : 'discrimination' },
};
fs.writeFileSync(path.join(OUT_DIR, 't_rounds.json'), JSON.stringify(out, null, 1));
console.log(`\n落盘：${path.relative(ROOT, path.join(OUT_DIR, 't_rounds.json'))}`);
