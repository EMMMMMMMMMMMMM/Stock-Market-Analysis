/**
 * R1 生产实现与回测同构性验证（3R 决策记录落地回归）
 * 方法：取 research_event_defer.mjs 的 541 笔 S 信号逐笔回放——按信号截断 daily 至 T+3、
 *       注入该笔信号调用生产 buildSellProtocol，比对窗口长度与回流判定：
 *   未撞事件 460 笔：windowDays 应为 2（现行口径），reflow 应等于回测 reflux1
 *   撞事件 81 笔：windowDays 应为 3（R1 顺延），reflow 应等于回测 reflux3（事件日仍计入判定）
 * 差异即生产实现与回测语义不同构（如个股停牌导致的自有个股日历 vs 全池并集日历差异）
 * 用法：node --import ./scripts/register-ts.mjs scripts/verify_r1_protocol.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { buildSellProtocol } = await import(pathToFileURL(path.resolve('app/src/core/sellProtocol.ts')).href);

const cache = JSON.parse(fs.readFileSync(path.resolve('backtest/fundflow_cache.json'), 'utf-8'));
const research = JSON.parse(fs.readFileSync(path.resolve('backtest/output_v33/research_event_defer.json'), 'utf-8'));

// 股票视图：日K + 资金流（缓存字段 big/huge → FundFlowDay large/superLarge；smallPct 缓存无则留空，吸筹判定不参与本验证）
const stocks = new Map(cache.stocks.map((s) => {
  const ffDays = Object.keys(s.ff).sort().map((d) => ({
    date: d, main: s.ff[d].main, superLarge: s.ff[d].huge, large: s.ff[d].big,
    mid: s.ff[d].mid, small: s.ff[d].small, mainPct: s.ff[d].mainPct,
  }));
  return [s.name, { items: s.items, ffDays }];
}));

let ok = 0, mismatch = 0, skipped = 0;
const bad = [];
for (const row of research.sweep.rows) {
  const s = stocks.get(row.name);
  if (!s) { skipped++; continue; }
  const sigIdx = s.items.findIndex((i) => i.date === row.date);
  if (sigIdx < 0) { skipped++; continue; }
  // 截断至 T+3（不足 3 个后续交易日则跳过——回测延长窗在该股数据内不完整，生产与回测无可比终态）
  const end = Math.min(sigIdx + 1 + 3, s.items.length);
  if (end - sigIdx - 1 < 3) { skipped++; continue; }
  const daily = s.items.slice(0, end);
  const sigs = [{ date: row.date, type: 'S', price: 0, reason: '验证回放', sources: row.srcs }];
  const view = buildSellProtocol(daily, sigs, s.ffDays, null, '000000');
  if (!view) { skipped++; continue; }

  const expWindow = row.hitEv ? 3 : 2;
  const expReflow = row.hitEv ? row.reflux3 : row.reflux1;
  const gotReflow = view.reflow != null;
  if (view.windowDays !== expWindow || gotReflow !== expReflow) {
    mismatch++;
    bad.push(`${row.name} ${row.date} 撞事件=${row.hitEv ?? '无'}: 期望窗${expWindow}/回流${expReflow}，实得窗${view.windowDays}/回流${gotReflow}（${view.phase}）`);
  } else ok++;
}

console.log(`同构验证：一致 ${ok} 笔 / 不一致 ${mismatch} 笔 / 跳过 ${skipped} 笔（共 ${research.sweep.rows.length} 笔）`);
if (bad.length) {
  console.log('不一致明细（前 20 笔）:');
  for (const b of bad.slice(0, 20)) console.log(`  ${b}`);
  process.exitCode = 1;
} else {
  console.log('生产 buildSellProtocol 与回测 R1 语义完全同构 ✓');
}
