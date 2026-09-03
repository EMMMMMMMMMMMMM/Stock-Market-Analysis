// 单品种做T路径回放（V4.1 tOverlay 同构）：给定代码与入场日，回放 T 层逐轮成交与主仓浮动盈亏
// 输出：入场时点 V4.1 分级（A/B/C → 开T/免T）、成本口径对比（毛 / 佣金 / 全成本）、k×j 参数扫描、多入场时点对照
// 一致性校验：导入产品 tOverlay/atrSeries/tier41（indicators.ts 单一实现源）做 轮数/锚定/在持状态 校验（验证闭环）
// 规则（docs/BS信号计算逻辑.md 3D/3N）：锚B = 入场日开盘与持仓期最高收盘取高，随新高上移；
//   收盘 ≤ 锚×(1-k) 次日开盘买 / 收盘 ≥ 买价×(1+j) 次日开盘卖 / T 单位 = 主仓等额（w=1）循环，同时至多 1 个
// 成本（3J 全成本口径）：ETF 佣金万2.5/边（免五）无印花税过户费；个股佣金万2.5/边最低5元 + 印花税万5卖单边 + 过户费万0.1双边；滑点敏感性 10bp/边
// 数据：东财 push2his 日线前复权实时拉取（重跑随行情更新；入场前自动多拉 45 天供 ATR 暖机；盘中运行含当日实时 bar）
// 用法：node --experimental-strip-types scripts/sim_t_overlay_case.mjs
//       [--code 159142] [--entry 2026-07-01,2026-07-30] [--end 2026-09-03] [--capital 10000] [--k 0.03] [--j 0.05]
//   多入场日逗号分隔逐一对照；Node ≥ 22.18 可省略 --experimental-strip-types
import { register } from 'node:module';
register(new URL('./ts-resolve.mjs', import.meta.url));
const { tOverlay, isEtfCode, atrSeries, tier41 } = await import('../app/src/core/indicators.ts');

const arg = (name, dflt) => {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const CODE = String(arg('code', '159142'));
const ENTRIES = String(arg('entry', '2026-07-01,2026-07-30')).split(',').map((s) => s.trim()).filter(Boolean);
const END = String(arg('end', new Date().toISOString().slice(0, 10)));
const CAPITAL = +arg('capital', 10000);
const K = +arg('k', 0.03);
const J = +arg('j', 0.05);
const isEtf = isEtfCode(CODE);
const fmt = (x) => x.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ---- 数据：东财日线（前复权，含 ATR 暖机段）；WAF 须带浏览器 UA + 东财 Referer（docs 已知坑）----
const EM_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Referer: 'https://quote.eastmoney.com/' };
const secid = (/^[56]/.test(CODE) ? '1.' : '0.') + CODE;
const beg = new Date(Date.parse(ENTRIES[0]) - 45 * 864e5).toISOString().slice(0, 10).replaceAll('-', '');
const klineUrl = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}`
  + `&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57&klt=101&fqt=1&beg=${beg}&end=${END.replaceAll('-', '')}`;
let bars;
try {
  const r = await (await fetch(klineUrl, { headers: EM_HEADERS })).json();
  if (!r?.data?.klines?.length) throw new Error(JSON.stringify(r).slice(0, 300));
  bars = r.data.klines.map((s) => {
    const [date, open, close, high, low] = s.split(',');
    return { date, open: +open, close: +close, high: +high, low: +low };
  });
} catch (e) {
  console.error(`拉取 ${CODE} 日线失败：${e.message}\n${klineUrl}`);
  process.exit(1);
}
let name = '';
try { name = (await (await fetch(`https://push2.eastmoney.com/api/qt/stock/get?secid=${secid}&fields=f57,f58`, { headers: EM_HEADERS })).json())?.data?.f58 ?? ''; } catch { /* 名称仅展示用 */ }
const last = bars.at(-1);

// ---- T 层状态机（与产品 tOverlay 逐行同构，另记逐轮成交明细）----
function runT(all, entry, k, j) {
  const di = all.findIndex((b) => b.date >= entry);
  if (di < 0) throw new Error(`入场日 ${entry} 晚于数据末根 ${all.at(-1).date}`);
  let peak = all[di].open, pending = null, buyPrice = null, buyDate = null;
  const rounds = [];
  for (let d = di; d < all.length; d++) {
    const bar = all[d];
    peak = Math.max(peak, bar.close);
    if (pending === 'buy' && buyPrice == null) { buyPrice = bar.open; buyDate = bar.date; }
    else if (pending === 'sell' && buyPrice != null) {
      rounds.push({ buyDate, buyPrice, sellDate: bar.date, sellPrice: bar.open });
      buyPrice = null;
    }
    pending = null;
    if (buyPrice == null) { if (bar.close <= peak * (1 - k)) pending = 'buy'; }
    else if (bar.close >= buyPrice * (1 + j)) pending = 'sell';
  }
  return { rounds, openPrice: buyPrice, openDate: buyDate, peak };
}

function validateAgainstProduct(all, entry, res) {
  const t = tOverlay(all, entry, K, J);
  const openUnit = t.state === 'holding' || t.state === 'sell-signal';
  return t.doneCount === res.rounds.length && openUnit === (res.openPrice != null) && Math.abs(t.anchor - res.peak) < 0.005;
}

// ---- 成本模型：佣金费率（0=零成本档）+ 印花税/过户费（仅个股）+ 滑点（按成交额近似）----
function fillCost(shares, px, isSell, feeRate, slip) {
  const value = shares * px;
  let fee = 0;
  if (feeRate > 0) {
    fee = isEtf ? value * feeRate : Math.max(value * feeRate, 5);
    if (!isEtf) { fee += value * 0.00001; if (isSell) fee += value * 0.0005; }
  }
  return fee + value * slip;
}

function account(res, shares, lastClose, feeRate, slip) {
  let realized = 0, unreal = 0, fees = 0;
  for (const r of res.rounds) {
    fees += fillCost(shares, r.buyPrice, false, feeRate, slip) + fillCost(shares, r.sellPrice, true, feeRate, slip);
    realized += shares * (r.sellPrice - r.buyPrice);
  }
  if (res.openPrice != null) { fees += fillCost(shares, res.openPrice, false, feeRate, slip); unreal = shares * (lastClose - res.openPrice); }
  return { realized, unreal, fees, net: realized + unreal - fees };
}

console.log(`${CODE}${name ? `（${name}）` : ''} · 东财日线前复权 ${bars[0].date} ~ ${last.date}（含暖机段）· 期末收盘 ${last.close}`);
console.log(`参数：k=${K * 100}% / j=${J * 100}%（V4.1 官方）· 本金 ${CAPITAL.toLocaleString()} · T 单位 = 主仓等额（w=1）· ${isEtf ? 'ETF 免五口径' : '个股含印花税/过户费'}\n`);

const contrast = [];
for (const entry of ENTRIES) {
  const di = bars.findIndex((b) => b.date >= entry);
  if (di < 0) { console.log(`跳过 ${entry}：晚于数据末根\n`); continue; }
  const res = runT(bars, entry, K, J);
  const ok = validateAgainstProduct(bars, entry, res);
  const entryOpen = bars[di].open;
  const shares = Math.floor(CAPITAL / entryOpen / 100) * 100;
  if (shares === 0) { console.log(`跳过 ${entry}：本金不足一手\n`); continue; }
  const invest = shares * entryOpen;
  const mainPnl = shares * (last.close - entryOpen);
  const atr = atrSeries(bars, 14)[di];
  const ratio = atr != null ? atr / bars[di].close : null;
  const tier = tier41(ratio, isEtf);

  console.log(`====== 入场 ${entry}（开盘 ${entryOpen}）→ ${last.date} 收盘 ${last.close} ======`);
  console.log(`V4.1 分级（入场时点）：${tier.level} 级（ATR14/收盘 ${ratio != null ? (ratio * 100).toFixed(2) + '%' : '数据不足'}，ETF 阈值 ${tier.t1}/${tier.t2}）→ ${tier.tOn ? '开T' : '免T（本回放为假设性开T）'}`);
  console.log(`主仓 ${shares.toLocaleString()} 份（投入 ${fmt(invest)} 元）：浮动 ${fmt(mainPnl)} 元（${((last.close / entryOpen - 1) * 100).toFixed(2)}%）`);
  console.log(`T 层（k${K * 100}/j${J * 100}）：${res.rounds.length} 轮完成${res.openPrice != null ? ' + 1 个在持' : ''}`);
  for (const r of res.rounds) {
    console.log(`  ${r.buyDate} 买 ${r.buyPrice} → ${r.sellDate} 卖 ${r.sellPrice}  ${((r.sellPrice / r.buyPrice - 1) * 100).toFixed(2)}%  ${fmt(shares * (r.sellPrice - r.buyPrice))} 元`);
  }
  if (res.openPrice != null) {
    console.log(`  ${res.openDate} 买 ${res.openPrice} → ${last.date} 收盘 ${last.close}（在持浮动）  ${((last.close / res.openPrice - 1) * 100).toFixed(2)}%  ${fmt(shares * (last.close - res.openPrice))} 元`);
  }

  const scens = [['零成本(毛)', 0, 0], ['佣金(万2.5/边)', 0.00025, 0], ['全成本(+滑点10bp/边)', 0.00025, 0.001]];
  for (const [label, feeRate, slip] of scens) {
    const a = account(res, shares, last.close, feeRate, slip);
    const mainNet = mainPnl - fillCost(shares, entryOpen, false, feeRate, slip);
    console.log(`  ${label.padEnd(16)} T 已实现 ${fmt(a.realized)}｜在持浮动 ${fmt(a.unreal)}｜费用 ${fmt(-a.fees)}｜T 层净额 ${fmt(a.net)}｜合计 ${fmt(mainNet + a.net)}`);
    if (label.startsWith('全成本')) {
      const aHalf = account(res, shares / 2, last.close, feeRate, slip);
      console.log(`  w=0.5（T 单位半仓，同档成本）：T 层 ${fmt(aHalf.net)}｜合计 ${fmt(mainNet + aHalf.net)}`);
      contrast.push({ entry, t: a.net, mainPct: (last.close / entryOpen - 1) * 100 });
    }
  }
  console.log(`  一致性校验 vs 产品 tOverlay（轮数/锚定/在持状态）：${ok ? 'PASS' : 'FAIL'}\n`);

  // 参数扫描仅对首个入场日输出（避免多入场时表格刷屏）
  if (entry === ENTRIES[0]) {
    console.log(`====== 参数扫描（入场 ${entry}，T 层全成本净额，元）======`);
    const ks = [0.02, 0.025, 0.03, 0.04, 0.05], js = [0.03, 0.04, 0.05];
    process.stdout.write('k\\j      ' + js.map((j) => `j=${(j * 100).toFixed(0)}%`).join('      ') + '\n');
    for (const k of ks) {
      const cells = js.map((j) => {
        const r = runT(bars, entry, k, j);
        const acc = account(r, shares, last.close, 0.00025, 0.001);
        return `${fmt(acc.net).padStart(9)}(${r.rounds.length}${r.openPrice != null ? '+' : ''})`;
      });
      process.stdout.write(`k=${(k * 100).toFixed(1)}%  ` + cells.join('  ') + '\n');
    }
    console.log('（括号内为完成轮数，+ 表示期末仍有在持单位；正T 规则下只有回撤 ≥ k 才触发买入）\n');
  }
}

if (contrast.length > 1) {
  console.log('====== 入场时点对照（T 层全成本净额 / 主仓涨跌）======');
  for (const c of contrast) console.log(`  ${c.entry}：T 层 ${fmt(c.t)} 元｜主仓 ${c.mainPct >= 0 ? '+' : ''}${c.mainPct.toFixed(2)}%`);
}
