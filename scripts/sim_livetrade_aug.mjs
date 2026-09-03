// 前向模拟实盘（严格无未来函数）：1 万本金，2026-08-03 起，日K B 信号买入 + S 信号卖出协议
// 与产品同构：realSignals（indicators.ts 单一实现源）+ 卖出协议（卖1/3 → 3日回流熔断 → 无回流清余仓）
// 执行约定：信号/资金流当日收盘可知 → 次日开盘成交；佣金万2.5（最低5元）+ 卖出印花税0.05%
// 四组对比：全卖(旧行为) / 协议 / 协议-轮动侧完全跳过 / 只买不卖 —— 同口径买入，隔离卖出层贡献
// 用法：node scripts/sim_livetrade_aug.mjs
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));

const { realSignals } = await import('../app/src/core/indicators.ts');

const cache = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'backtest', 'fundflow_cache.json'), 'utf8'));
const stocks = cache.stocks.filter((s) => s.items && s.ff && s.items.length >= 100);

const BANKS = ['农业银行', '工商银行', '招商银行'];
const TECH = ['中芯国际', '紫光国微', '科大讯飞', '中兴通讯', '海康威视', '京东方A', '宁德时代', '通威股份', '隆基绿能'];
const sideOf = (n) => (BANKS.includes(n) ? 'bank' : TECH.includes(n) ? 'tech' : null);
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;

// ---- 轮动序列（与组合回测同口径：篮子日收益均值 → 20 日累积差，逐日因果）----
function basketRets(names) {
  const out = new Map();
  for (const n of names) {
    const s = stocks.find((x) => x.name === n);
    if (!s) continue;
    for (let i = 1; i < s.items.length; i++) {
      const r = s.items[i].close / s.items[i - 1].close - 1;
      if (!out.has(s.items[i].date)) out.set(s.items[i].date, []);
      out.get(s.items[i].date).push(r);
    }
  }
  return out;
}
function mkRot(bankR, techR) {
  const dates = [...new Set([...bankR.keys(), ...techR.keys()])]
    .filter((d) => (bankR.get(d)?.length ?? 0) >= 2 && (techR.get(d)?.length ?? 0) >= 3).sort();
  const out = new Map();
  for (let i = 20; i < dates.length; i++) {
    let cb = 1, ct = 1;
    for (let j = i - 19; j <= i; j++) { cb *= 1 + mean(bankR.get(dates[j])); ct *= 1 + mean(techR.get(dates[j])); }
    out.set(dates[i], +((cb - ct) * 100).toFixed(2));
  }
  return out;
}
const rot = mkRot(basketRets(BANKS), basketRets(TECH));
const ROT_STRONG = 3;  // 与产品 sellProtocol.ROT_STRONG 同口径
const REFLOW_PCT = 5;  // 与产品 sellProtocol.REFLOW_PCT 同口径

// ---- 交易日历与个股索引 ----
const allDates = [...new Set(stocks.flatMap((s) => s.items.map((i) => i.date)))].sort();
const START = '2026-08-03', END = '2026-09-03';
const simDates = allDates.filter((d) => d >= START && d <= END);
const dayIdx = new Map(allDates.map((d, i) => [d, i]));
const nextDay = (d) => allDates[(dayIdx.get(d) ?? -1) + 1];

const DATA = new Map();
for (const s of stocks) {
  const sigs = realSignals(s.items);
  DATA.set(s.name, {
    bars: new Map(s.items.map((i) => [i.date, i])),
    ff: s.ff,
    sigs: new Map(sigs.filter((x) => x.date >= START && x.date <= END).map((x) => [x.date, x])),
  });
}

const feeBuy = (amt) => Math.max(5, amt * 0.00025);
const feeSell = (amt) => Math.max(5, amt * 0.00025) + amt * 0.0005;

/**
 * 单次模拟
 * mode：
 *  - 'allsell'  旧行为：S → 次日开盘全卖
 *  - 'protocol' 产品协议：S → 卖1/3 + 3日回流观察；轮动在本股所属侧 → 只卖1/3不清仓
 *  - 'skip'     协议变体：轮动在本股所属侧 → 完全不卖（15年回测验证口径）；其余同 protocol
 *  - 'hold'     只买不卖（持有对照）
 */
function run(mode) {
  let cash = 10000;
  const pos = new Map();   // name -> {shares, cost, invested, realized, state, level, watchEnd}
  const orders = [];       // {execDate, kind, name}
  const trades = [];       // 成交流水
  const episodes = [];     // 完整回合（建仓→清仓）盈亏
  const notes = [];        // 事件注记（熔断/门控/跳过等）
  let fees = 0;

  const doSell = (name, d, shares, act) => {
    const p = pos.get(name);
    const b = DATA.get(name).bars.get(d);
    if (!p || !b || shares <= 0) return;
    const amt = shares * b.open, f = feeSell(amt);
    cash += amt - f; fees += f;
    p.shares -= shares; p.realized += amt - f;
    trades.push({ d, name, act, px: b.open, shares, net: +(amt - f).toFixed(2), fee: +f.toFixed(2) });
    if (p.shares <= 0) {
      episodes.push({ name, pnl: +(p.realized - p.invested).toFixed(2), days: p.epDays });
      pos.delete(name);
    }
  };

  for (const d of simDates) {
    // 1) 开盘：执行上一收盘挂出的订单
    const todays = orders.filter((o) => o.execDate === d);
    for (let i = orders.length - 1; i >= 0; i--) if (orders[i].execDate === d) orders.splice(i, 1);
    for (const o of todays) {
      const b = DATA.get(o.name).bars.get(d);
      if (!b) continue;
      if (o.kind === 'buy') {
        if (pos.has(o.name) || pos.size >= 2) continue;
        const budget = (pos.size === 0 ? Math.min(5000, cash) : cash) - 10; // 留足最低佣金余量
        const shares = Math.floor(budget / b.open / 100) * 100;
        if (shares < 100) { notes.push(`${d} ${o.name} B信号买入跳过（价格 ${b.open} 超预算，整手买不起）`); continue; }
        const amt = shares * b.open, f = feeBuy(amt);
        if (amt + f > cash) continue;
        cash -= amt + f; fees += f;
        pos.set(o.name, { shares, cost: b.open, invested: amt + f, realized: 0, state: 'hold', level: null, watchEnd: null, epDays: 0 });
        trades.push({ d, name: o.name, act: 'B买入', px: b.open, shares, net: -(amt + f).toFixed(2), fee: +f.toFixed(2) });
      } else if (o.kind === 'sell1/3') {
        const p = pos.get(o.name);
        if (!p) continue;
        let n = Math.floor(p.shares / 3 / 100) * 100;
        if (p.shares >= 200 && n < 100) n = 100;
        if (n > 0) doSell(o.name, d, n, 'S卖1/3');
        else notes.push(`${d} ${o.name} S信号卖1/3不足一手（持仓${p.shares}股），仅进入观察`);
      } else if (o.kind === 'clear') {
        const p = pos.get(o.name);
        if (p) doSell(o.name, d, p.shares, '清仓');
      }
    }

    // 2) 收盘：观察中仓位的回流熔断 / 窗口到期
    for (const [name, p] of [...pos]) {
      p.epDays++;
      if (p.state !== 'watch') continue;
      const pct = DATA.get(name).ff[d]?.mainPct;
      if (pct != null && pct > REFLOW_PCT) {
        p.state = 'hold';
        notes.push(`${d} ${name} 熔断：当日主力净占比 +${pct}%，停止剩余卖出保留底仓`);
        continue;
      }
      if (d >= p.watchEnd) { // T+3 收盘仍无回流
        if (mode === 'protocol' && p.level === 'watch') {
          p.state = 'hold';
          notes.push(`${d} ${name} 轮动在本股所属侧·降级观察：窗口无回流，保留余仓 ${p.shares} 股`);
        } else {
          const nd = nextDay(d);
          if (nd && nd <= END) { p.state = 'clearing'; orders.push({ execDate: nd, kind: 'clear', name }); }
          else notes.push(`${d} ${name} 窗口到期无回流，清仓须待 ${nd ?? '次日'}（模拟窗口外，期末持仓计市值）`);
        }
      }
    }

    // 3) 收盘：新信号挂单（只用当日已收盘数据）
    const bToday = [], sToday = [];
    for (const [name, st] of DATA) {
      const sig = st.sigs.get(d);
      if (!sig) continue;
      if (sig.type === 'B') bToday.push({ name, srcs: sig.sources.length, reason: sig.reason });
      if (sig.type === 'S' && pos.has(name)) sToday.push({ name, reason: sig.reason });
    }
    // B：多源优先 → 低价优先（小资金可整手）→ 名称序（确定性，避免事后挑股）
    bToday.sort((a, b) => b.srcs - a.srcs || (DATA.get(a.name).bars.get(d)?.open ?? 1e9) - (DATA.get(b.name).bars.get(d)?.open ?? 1e9) || (a.name < b.name ? -1 : 1));
    for (const sig of bToday) {
      if (pos.has(sig.name) || pos.size >= 2) continue;
      const nd = nextDay(d);
      if (nd && nd <= END) orders.push({ execDate: nd, kind: 'buy', name: sig.name });
    }
    for (const sig of sToday) {
      const p = pos.get(sig.name);
      if (!p || p.state === 'clearing') continue; // 已挂清仓单，不再重复挂
      const side = sideOf(sig.name);
      const rv = rot.get(d);
      let level = 'normal';
      if (side && rv != null) {
        if (side === 'bank' && rv > ROT_STRONG) level = 'watch';
        if (side === 'tech' && rv < -ROT_STRONG) level = 'watch';
      }
      const nd = nextDay(d);
      if (mode === 'allsell') {
        if (nd && nd <= END) orders.push({ execDate: nd, kind: 'clear', name: sig.name });
        continue;
      }
      if (mode === 'hold') continue;
      if (mode === 'skip' && level === 'watch') {
        notes.push(`${d} ${sig.name} S信号被轮动门控跳过（${side === 'bank' ? '银行' : '科技'}股·轮动在本侧 ${rv}%）：完全不动`);
        continue;
      }
      if (nd && nd <= END) {
        orders.push({ execDate: nd, kind: 'sell1/3', name: sig.name });
        p.state = 'watch'; p.level = level;
        p.watchEnd = allDates[Math.min((dayIdx.get(d) ?? 0) + 3, allDates.length - 1)];
        notes.push(`${d} ${sig.name} S信号（${sig.reason}）→ ${level === 'watch' ? '轮动在本股所属侧·降级：只卖1/3' : '常规：卖1/3+3日观察'}`);
      } else {
        notes.push(`${d} ${sig.name} S信号出现在末日，执行须待次日（模拟窗口外）`);
      }
    }
  }

  // 4) 期末市值（END 收盘价计）
  let mv = 0;
  const holdings = [];
  for (const [name, p] of pos) {
    const b = DATA.get(name).bars.get(END) ?? [...DATA.get(name).bars.values()].at(-1);
    const v = p.shares * b.close;
    mv += v;
    holdings.push({ name, shares: p.shares, cost: p.cost, close: b.close, pnl: +(p.realized + v - p.invested).toFixed(2), state: p.state });
  }
  return { mode, cash: +cash.toFixed(2), mv: +mv.toFixed(2), equity: +(cash + mv).toFixed(2), fees: +fees.toFixed(2), trades, episodes, notes, holdings };
}

// ---- 基准（同窗口收益，7-31 收盘 → 9-03 收盘）----
const base = [...allDates.filter((d) => d < START)].pop();
const retOf = (n) => {
  const s = stocks.find((x) => x.name === n);
  const a = s.items.find((i) => i.date === base)?.close, b = s.items.at(-1).close;
  return a ? b / a - 1 : null;
};
const poolRet = mean(stocks.map((s) => s.items.at(-1).close / s.items.find((i) => i.date === base).close - 1));
const bankRet = mean(BANKS.map(retOf).filter((x) => x != null));
const techRet = mean(TECH.map(retOf).filter((x) => x != null));

// ---- 运行四组 ----
const cfgs = [
  ['allsell', 'A 全卖（旧行为）'],
  ['protocol', 'B 卖出协议（产品口径）'],
  ['skip', 'C 协议·门控侧全跳过（回测口径）'],
  ['hold', 'D 只买不卖（持有对照）'],
];
console.log(`=== 前向模拟实盘：${START} ~ ${END}，本金 10000，49 股池，日K B/S + 卖出协议 ===`);
console.log(`基准（${base} 收盘 → ${END} 收盘）：49股等权 ${(poolRet * 100).toFixed(2)}% | 银行篮子 ${(bankRet * 100).toFixed(2)}% | 科技篮子 ${(techRet * 100).toFixed(2)}%`);
console.log(`轮动状态（银行-科技 20 日动量差）：8-03 ${rot.get(base) ?? '—'}% → 9-03 ${rot.get(END)}%`);
console.log('');
console.log('模式 | 期末权益 | 盈亏 | 盈利率 | 手续费 | 回合数 | 胜率 | 期末持仓');
const results = {};
for (const [mode, label] of cfgs) {
  const r = run(mode);
  results[mode] = r;
  const wins = r.episodes.filter((e) => e.pnl > 0).length;
  console.log(`${label} | ${r.equity.toFixed(2)} | ${(r.equity - 10000).toFixed(2)} | ${((r.equity / 10000 - 1) * 100).toFixed(2)}% | ${r.fees.toFixed(2)} | ${r.episodes.length} | ${r.episodes.length ? (wins / r.episodes.length * 100).toFixed(0) : '—'}% | ${r.holdings.map((h) => `${h.name}×${h.shares}`).join('、') || '空仓'}`);
}

// ---- 协议模式（产品口径）明细 ----
const p = results.protocol;
console.log('\n--- B 协议模式 · 成交流水 ---');
console.log('日期 | 股票 | 动作 | 成交价 | 股数 | 净额(元) | 费用');
for (const t of p.trades) console.log(`${t.d} | ${t.name} | ${t.act} | ${t.px} | ${t.shares} | ${t.net} | ${t.fee}`);
console.log('\n--- 事件注记（协议动作依据） ---');
for (const n of p.notes) console.log(n);
console.log('\n--- 已完结回合盈亏 ---');
for (const e of p.episodes) console.log(`${e.name} | ${e.pnl >= 0 ? '+' : ''}${e.pnl} 元`);
console.log('\n--- 期末持仓（按 9-03 收盘计市值） ---');
for (const h of p.holdings) console.log(`${h.name} | ${h.shares}股 @成本${h.cost} | 现价${h.close} | 浮动盈亏 ${h.pnl >= 0 ? '+' : ''}${h.pnl} 元 | 状态 ${h.state}`);

// ---- 信号统计（透明度：多少信号、执行了多少） ----
let bTotal = 0, sTotal = 0;
for (const [name, st] of DATA) for (const sig of st.sigs.values()) sig.type === 'B' ? bTotal++ : sTotal++;
console.log(`\n窗口内全池信号：B ${bTotal} 个（仅持仓可触发卖出；买入受 2 仓与整手预算约束） | S ${sTotal} 个（含未持仓股）`);

// ---- 对照组流水（A 全卖 / D 持有，供差异归因） ----
for (const [mode, label] of [['allsell', 'A 全卖（旧行为）'], ['hold', 'D 只买不卖（持有对照）']]) {
  const r = results[mode];
  console.log(`\n--- ${label} · 成交流水 ---`);
  for (const t of r.trades) console.log(`${t.d} | ${t.name} | ${t.act} | ${t.px} | ${t.shares} | ${t.net} | ${t.fee}`);
  if (r.episodes.length) console.log('完结回合: ' + r.episodes.map((e) => `${e.name} ${e.pnl >= 0 ? '+' : ''}${e.pnl}`).join('、'));
}
