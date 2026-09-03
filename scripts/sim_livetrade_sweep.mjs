// 参数敏感性扫描：回答「减少 T 观察窗 / 多次 B（更多仓位或加仓）/ 少 S（过滤弱信号）是否盈利次数更多」
// 原始前向模拟 sim_livetrade_aug.mjs 保持不动，本脚本是参数化独立副本，买卖执行模型完全一致（次日开盘成交、无未来函数）
// 四个维度：
//   T        ：S 信号后主力回流观察窗口（交易日），原版固定 3
//   sFilter  ：'all' 全部 S | 'noKDJonly' 排除 KDJ 单源（3O 画像认定的最大噪声源）| 'multi' 仅多源共振 S
//   maxpos   ：最大仓位数，等分预算 10000/maxpos（原版 2 仓，首仓 5000）
//   rebuy    ：持仓中再出 B 是否加仓一单（每股最多 2 单，观察期/清仓中不加仓）
// 双窗口运行：A=8月（与原模拟直接可比）；B=资金流全窗口（样本更大，统计功效更高）
// 用法：node scripts/sim_livetrade_sweep.mjs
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

// ---- 轮动序列（与原版同口径：篮子日收益均值 → 20 日累积差，逐日因果）----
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

const allDates = [...new Set(stocks.flatMap((s) => s.items.map((i) => i.date)))].sort();
const dayIdx = new Map(allDates.map((d, i) => [d, i]));
const nextDay = (d) => allDates[(dayIdx.get(d) ?? -1) + 1];

const DATA = new Map();
for (const s of stocks) {
  DATA.set(s.name, {
    bars: new Map(s.items.map((i) => [i.date, i])),
    ff: s.ff,
    sigs: new Map(realSignals(s.items).map((x) => [x.date, x])),
  });
}

// ---- 双窗口：A=8月；B=资金流全窗口 ----
const ffFirsts = stocks.map((s) => Object.keys(s.ff)[0]).filter(Boolean).sort();
const ffStart = ffFirsts[0];
const WIN_A = { label: 'A 8月窗口（与原模拟直接可比）', start: '2026-08-03', end: '2026-09-03' };
const WIN_B = { label: `B 资金流全窗口（${ffStart} 起）`, start: allDates.find((d) => d >= ffStart), end: '2026-09-03' };
console.log(`资金流缓存覆盖：${ffStart} 起（窗口 B 起点 ${WIN_B.start}，共 ${allDates.filter((d) => d >= WIN_B.start && d <= WIN_B.end).length} 个交易日）`);

const feeBuy = (amt) => Math.max(5, amt * 0.00025);
const feeSell = (amt) => Math.max(5, amt * 0.00025) + amt * 0.0005;

/**
 * 单次模拟（执行模型与 sim_livetrade_aug.mjs 一致）
 * mode：'allsell' 全卖 | 'protocol' 卖出协议 | 'hold' 只买不卖
 * cfg：{ id, T, sFilter, maxpos, rebuy }
 */
function run(mode, cfg, W) {
  let cash = 10000;
  const slotBudget = Math.floor(10000 / cfg.maxpos); // 等分预算：2仓=5000（与原版首仓一致）
  const pos = new Map();   // name -> {shares, cost, invested, realized, state, level, watchEnd, epDays, lots}
  const orders = [];       // {execDate, kind, name, addon?}
  const trades = [];
  const episodes = [];
  const notes = [];
  let fees = 0, buySkips = 0, sSkipped = 0;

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

  const simDates = allDates.filter((d) => d >= W.start && d <= W.end);

  for (const d of simDates) {
    // 1) 开盘：执行上一收盘挂出的订单
    const todays = orders.filter((o) => o.execDate === d);
    for (let i = orders.length - 1; i >= 0; i--) if (orders[i].execDate === d) orders.splice(i, 1);
    for (const o of todays) {
      const b = DATA.get(o.name).bars.get(d);
      if (!b) continue;
      if (o.kind === 'buy') {
        const held = pos.get(o.name);
        if (held) {
          // 已持有：仅加仓单，且未在观察/清仓流程中、未超单股上限时补买
          if (!o.addon || !cfg.rebuy || held.lots >= 2 || held.state !== 'hold') continue;
          const budget = Math.min(slotBudget, cash) - 10;
          const shares = Math.floor(budget / b.open / 100) * 100;
          if (shares < 100) { buySkips++; continue; }
          const amt = shares * b.open, f = feeBuy(amt);
          if (amt + f > cash) { buySkips++; continue; }
          cash -= amt + f; fees += f;
          held.shares += shares; held.invested += amt + f; held.lots += 1;
          trades.push({ d, name: o.name, act: 'B加仓', px: b.open, shares, net: -(amt + f).toFixed(2), fee: +f.toFixed(2) });
          continue;
        }
        if (o.addon) continue; // 加仓单但持仓已清空 → 作废
        if (pos.size >= cfg.maxpos) continue;
        // 预算规则（原版「首仓 5000、余仓全部余款」的推广）：首仓等分封顶，最后一仓用全部余款
        const budget = (pos.size === 0 || pos.size < cfg.maxpos - 1 ? Math.min(slotBudget, cash) : cash) - 10;
        const shares = Math.floor(budget / b.open / 100) * 100;
        if (shares < 100) { buySkips++; continue; }
        const amt = shares * b.open, f = feeBuy(amt);
        if (amt + f > cash) { buySkips++; continue; }
        cash -= amt + f; fees += f;
        pos.set(o.name, { shares, cost: b.open, invested: amt + f, realized: 0, state: 'hold', level: null, watchEnd: null, epDays: 0, lots: 1 });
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
      if (d >= p.watchEnd) { // T 窗口收盘仍无回流
        if (mode === 'protocol' && p.level === 'watch') {
          p.state = 'hold';
          notes.push(`${d} ${name} 轮动在本股所属侧·降级观察：窗口无回流，保留余仓 ${p.shares} 股`);
        } else {
          const nd = nextDay(d);
          if (nd && nd <= W.end) { p.state = 'clearing'; orders.push({ execDate: nd, kind: 'clear', name }); }
          else notes.push(`${d} ${name} 窗口到期无回流，清仓须待 ${nd ?? '次日'}（模拟窗口外，期末持仓计市值）`);
        }
      }
    }

    // 3) 收盘：新信号挂单（只用当日已收盘数据）
    const bToday = [], sToday = [];
    for (const [name, st] of DATA) {
      const sig = st.sigs.get(d);
      if (!sig) continue;
      if (sig.type === 'B') bToday.push({ name, srcs: sig.sources?.length ?? 1, reason: sig.reason });
      if (sig.type === 'S' && pos.has(name)) {
        const srcs = sig.sources ?? [];
        // 少S 过滤（仅协议模式生效；参考模式保持原始口径）
        if (mode === 'protocol' && cfg.sFilter === 'multi' && srcs.length < 2) { sSkipped++; continue; }
        if (mode === 'protocol' && cfg.sFilter === 'noKDJonly' && srcs.length === 1 && srcs[0] === 'KDJ') { sSkipped++; continue; }
        sToday.push({ name, reason: sig.reason });
      }
    }
    // B：多源优先 → 低价优先 → 名称序（先验锁定，避免事后挑股）
    bToday.sort((a, b) => b.srcs - a.srcs || (DATA.get(a.name).bars.get(d)?.open ?? 1e9) - (DATA.get(b.name).bars.get(d)?.open ?? 1e9) || (a.name < b.name ? -1 : 1));
    for (const sig of bToday) {
      const nd = nextDay(d);
      if (!nd || nd > W.end) continue;
      if (pos.has(sig.name)) {
        // 多B·加仓：持仓股再出 B 且状态健康 → 挂加仓单
        const p = pos.get(sig.name);
        if (mode === 'protocol' && cfg.rebuy && p.lots < 2 && p.state === 'hold')
          orders.push({ execDate: nd, kind: 'buy', name: sig.name, addon: true });
        continue;
      }
      if (pos.size >= cfg.maxpos) continue;
      orders.push({ execDate: nd, kind: 'buy', name: sig.name });
    }
    for (const sig of sToday) {
      const p = pos.get(sig.name);
      if (!p || p.state === 'clearing') continue;
      const side = sideOf(sig.name);
      const rv = rot.get(d);
      let level = 'normal';
      if (side && rv != null) {
        if (side === 'bank' && rv > ROT_STRONG) level = 'watch';
        if (side === 'tech' && rv < -ROT_STRONG) level = 'watch';
      }
      const nd = nextDay(d);
      if (mode === 'allsell') {
        if (nd && nd <= W.end) orders.push({ execDate: nd, kind: 'clear', name: sig.name });
        continue;
      }
      if (mode === 'hold') continue;
      if (nd && nd <= W.end) {
        orders.push({ execDate: nd, kind: 'sell1/3', name: sig.name });
        p.state = 'watch'; p.level = level;
        p.watchEnd = allDates[Math.min((dayIdx.get(d) ?? 0) + cfg.T, allDates.length - 1)];
        notes.push(`${d} ${sig.name} S信号（${sig.reason}）→ ${level === 'watch' ? '轮动在本股所属侧·降级：只卖1/3' : '常规：卖1/3+观察'}`);
      }
    }
  }

  // 4) 期末市值（窗口末日收盘价计）
  let mv = 0;
  const holdings = [];
  for (const [name, p] of pos) {
    const b = DATA.get(name).bars.get(W.end) ?? [...DATA.get(name).bars.values()].at(-1);
    const v = p.shares * b.close;
    mv += v;
    holdings.push({ name, shares: p.shares, close: b.close, pnl: +(p.realized + v - p.invested).toFixed(2), state: p.state });
  }
  return {
    mode, id: cfg.id, equity: +(cash + mv).toFixed(2), fees: +fees.toFixed(2),
    trades, episodes, notes, holdings, buySkips, sSkipped,
  };
}

// ---- 扫描配置（P0 为原版参数，须复现 10374 / 费用 38.56，作为脚本正确性校验）----
const P0 = { id: 'P0 基线(T3/全S/2仓)', T: 3, sFilter: 'all', maxpos: 2, rebuy: false };
const CFGS = [
  P0,
  { ...P0, id: '减T·观察窗1日', T: 1 },
  { ...P0, id: '减T·观察窗2日', T: 2 },
  { ...P0, id: '增T·观察窗5日', T: 5 },
  { ...P0, id: '少S·排除KDJ单源', sFilter: 'noKDJonly' },
  { ...P0, id: '少S·仅多源共振', sFilter: 'multi' },
  { ...P0, id: '组合·T2+排KDJ+2仓', T: 2, sFilter: 'noKDJonly' },
  { ...P0, id: '多B·3仓等分', maxpos: 3 },
  { ...P0, id: '多B·4仓等分', maxpos: 4 },
  { ...P0, id: '多B·2仓+加仓', rebuy: true },
  { ...P0, id: '组合·T2+排KDJ+3仓', T: 2, sFilter: 'noKDJonly', maxpos: 3 },
  { ...P0, id: '组合·T2+排KDJ+3仓+加仓', T: 2, sFilter: 'noKDJonly', maxpos: 3, rebuy: true },
];
const DETAIL = { [WIN_A.label]: ['减T·观察窗2日'], [WIN_B.label]: ['减T·观察窗2日'] };

for (const W of [WIN_A, WIN_B]) {
  console.log(`\n=== 窗口 ${W.label}：${W.start} ~ ${W.end}，本金 10000 ===`);
  const refSell = run('allsell', P0, W);
  const refHold = run('hold', P0, W);
  const ws = (r) => r.episodes.filter((e) => e.pnl > 0).length;
  console.log(`参考｜全卖(旧行为)：权益 ${refSell.equity.toFixed(2)} 盈亏 ${(refSell.equity - 10000).toFixed(2)} 回合 ${refSell.episodes.length} 胜 ${ws(refSell)}｜只买不卖：权益 ${refHold.equity.toFixed(2)} 盈亏 ${(refHold.equity - 10000).toFixed(2)}`);
  console.log('配置 | 权益 | 盈亏 | 盈利率 | 回合 | 盈利回合 | 胜率 | 熔断 | 降级 | 费用 | 买跳过 | S过滤 | 期末持仓');
  const res = new Map();
  for (const cfg of CFGS) {
    const r = run('protocol', cfg, W);
    res.set(cfg.id, r);
    const wins = ws(r);
    const halts = r.notes.filter((n) => n.includes('熔断')).length;
    const gates = r.notes.filter((n) => n.includes('降级')).length;
    console.log(`${cfg.id} | ${r.equity.toFixed(2)} | ${(r.equity - 10000).toFixed(2)} | ${((r.equity / 10000 - 1) * 100).toFixed(2)}% | ${r.episodes.length} | ${wins} | ${r.episodes.length ? Math.round((wins / r.episodes.length) * 100) : '—'}% | ${halts} | ${gates} | ${r.fees.toFixed(2)} | ${r.buySkips} | ${r.sSkipped} | ${r.holdings.map((h) => `${h.name}×${h.shares}`).join('、') || '空仓'}`);
  }
  for (const id of DETAIL[W.label]) {
    const r = res.get(id);
    console.log(`\n--- ${id} · 成交流水（${r.trades.length} 笔） ---`);
    for (const t of r.trades) console.log(`${t.d} | ${t.name} | ${t.act} | ${t.px} | ${t.shares} | ${t.net} | ${t.fee}`);
    if (r.episodes.length) console.log('完结回合: ' + r.episodes.map((e) => `${e.name} ${e.pnl >= 0 ? '+' : ''}${e.pnl}`).join('、'));
    if (r.notes.length) {
      console.log(`--- ${id} · 协议事件注记 ---`);
      for (const n of r.notes) console.log(n);
    }
    if (r.holdings.length) {
      console.log(`--- ${id} · 期末持仓 ---`);
      for (const h of r.holdings) console.log(`${h.name}×${h.shares} 浮动盈亏 ${h.pnl >= 0 ? '+' : ''}${h.pnl} 状态 ${h.state}`);
    }
  }
}
