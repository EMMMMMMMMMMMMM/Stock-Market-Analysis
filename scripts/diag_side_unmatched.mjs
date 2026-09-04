/**
 * 轮动分类未命中诊断（设计方案「轮动分类自动归类」预留的迭代路径）
 * 读取引擎每日 15:12 落盘的 data/side_map_cache.json（自选+持仓全集），
 * 统计归侧来源分布与未分类股的行业分组——作为 INDUSTRY_SIDE / ETF_SIDE_MAP
 * 增补评审的数据依据（同类外推，宁缺勿滥，按真实分布增补而非拍脑袋）。
 * 用法：node scripts/diag_side_unmatched.mjs [缓存文件路径]
 *       （默认 data/side_map_cache.json；可选参数用于历史缓存复盘）
 * 缓存缺失或过旧时按提示手动触发：POST /api/engine/scan {"type":"sellproto"}
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cacheFile = process.argv[2] ?? path.join(ROOT, 'data', 'side_map_cache.json');

// 基金代码判定（与 sellProtocol.ts isFundCode 同口径；本地实现保持零依赖直跑）
const isFundCode = (code) => /^5/.test(code) || /^1[568]/.test(code);

// 自选名映射（可读性；不在自选的持仓股无名称档案，显示代码）
let nameOf = () => null;
try {
  const wl = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'watchlist.json'), 'utf8'));
  const m = new Map((wl.stocks ?? []).map((s) => [s.code, s.name]));
  nameOf = (code) => m.get(code) ?? null;
} catch { /* 自选清单不可用时仅显示代码 */ }

if (!fs.existsSync(cacheFile)) {
  console.error(`缓存不存在：${cacheFile}\n提示：引擎每交易日 15:12 自动生成；或手动触发 POST /api/engine/scan {"type":"sellproto"}`);
  process.exit(1);
}

const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
const stocks = Object.entries(cache.stocks ?? {});
if (!stocks.length) {
  console.error('缓存为空（stocks 无条目）——自选与持仓均为空，无诊断意义。');
  process.exit(0);
}

// 归侧来源统计：side → source → 计数
const bySide = { bank: {}, tech: {} };
const unmatched = [];      // { code, industry } 个股未分类
const unmatchedFunds = []; // 未收录 ETF
for (const [code, s] of stocks) {
  if (s.side === 'bank' || s.side === 'tech') {
    const src = s.source ?? '?';
    bySide[s.side][src] = (bySide[s.side][src] ?? 0) + 1;
  } else if (isFundCode(code)) {
    unmatchedFunds.push(code);
  } else {
    unmatched.push({ code, industry: s.industry });
  }
}

const sideCnt = (side) => Object.values(bySide[side]).reduce((a, b) => a + b, 0);
const pct = (n) => `${((n / stocks.length) * 100).toFixed(1)}%`;
const fmt = (o) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(' / ') || '0';

console.log(`── 轮动分类缓存诊断 ──`);
console.log(`数据日期 ${cache.updated ?? '未知'} · 覆盖 ${stocks.length} 只（自选+持仓全集，引擎每交易日 15:12 刷新）`);
console.log('');
console.log(`归侧统计`);
console.log(`  bank ${sideCnt('bank')} 只：${fmt(bySide.bank)}`);
console.log(`  tech ${sideCnt('tech')} 只：${fmt(bySide.tech)}`);
console.log(`  未分类 ${unmatched.length + unmatchedFunds.length} 只（${pct(unmatched.length + unmatchedFunds.length)}）`);

// 未分类个股按行业分组（数量降序，INDUSTRY_SIDE 增补评审素材）
if (unmatched.length) {
  const groups = new Map();
  for (const { code, industry } of unmatched) {
    const key = industry ?? '（行业拉取失败）';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(code);
  }
  console.log('');
  console.log('未分类明细（按行业分组，数量降序）');
  for (const [ind, codes] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${ind} ×${codes.length}：${codes.map((c) => nameOf(c) ? `${c} ${nameOf(c)}` : c).join('、')}`);
  }
}
if (unmatchedFunds.length) {
  console.log('');
  console.log(`未收录 ETF（${unmatchedFunds.length} 只，不在 ETF_SIDE_MAP——跟踪标的语义归类需人工评审）：`);
  console.log(`  ${unmatchedFunds.map((c) => nameOf(c) ? `${c} ${nameOf(c)}` : c).join('、')}`);
}

const uncPct = (unmatched.length + unmatchedFunds.length) / stocks.length;
if (uncPct > 0.3) {
  console.log('');
  console.log(`提示：未分类占比 ${pct(unmatched.length + unmatchedFunds.length)} > 30%，建议按上表评审增补 INDUSTRY_SIDE（同类外推，宁缺勿滥）。`);
}
