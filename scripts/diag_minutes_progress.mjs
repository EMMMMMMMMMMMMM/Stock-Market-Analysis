/**
 * 分时数据积累进度诊断（路径 1：分时级盘中确认 · 数据地基监控）
 * 用途：随时跑一条命令，看 data/minutes 积累到哪了、缺哪些天、预计何时够 3O ④ 验证；
 *   跑完自动同步 60 日任务清单勾选（docs/待实现的计划/进度_分时数据地基60日.md AUTO 区，无需手工维护）
 * 判定口径：
 *   - 有效交易日：周一~五 且不在 data/holidays.json 节假日表（与引擎 isTradingDay 同口径）
 *   - 覆盖基数：自选池 + 账户持仓（与引擎 saveMinutes 同口径）
 *   - 完整文件：1 分钟粒度 ≥241 点、5 分钟回补粒度 ≥46 根（整日 48 根留容差，与引擎完整性巡检同思路）
 *   - 目标：60 个有效交易日（约 3 个自然月）后启动 research_intraday_confirm 验证
 * 缺口处置：6.7 交易日内可由腾讯 mkline 回补（POST /api/engine/scan {"type":"backfill"}，
 *   引擎自动东财优先/腾讯回退）；31 交易日内可由东财 klt=5 回补；窗口外永久丢失
 * 用法：node scripts/diag_minutes_progress.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const MIN_DIR = path.join(ROOT, 'data', 'minutes');
const TARGET_DAYS = 60;

/** 读节假日表（缺失按空处理，周末仍按非交易日推断） */
function holidays() {
  try {
    return new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'holidays.json'), 'utf8')));
  } catch {
    return new Set();
  }
}

/** 周末/节假日排除后的交易日判定（与引擎 isTradingDay 同口径） */
const isTrading = (ds, hol) => {
  const dow = new Date(`${ds}T00:00:00`).getDay();
  return dow !== 0 && dow !== 6 && !hol.has(ds);
};

/** 生成 [from, to] 的有效交易日序列（本地时区日期串，避免 toISOString 的 UTC 偏移） */
function tradingDays(from, to, hol) {
  const out = [];
  const d0 = new Date(`${from}T00:00:00`);
  const d1 = new Date(`${to}T00:00:00`);
  for (let d = new Date(d0); d <= d1; d.setDate(d.getDate() + 1)) {
    const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (isTrading(ds, hol)) out.push(ds);
  }
  return out;
}

/** 单文件完整性：按粒度取阈值（5 分钟回补整日 48 根，1 分钟 241 点） */
function fileStat(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    const items = Array.isArray(d.items) ? d.items : [];
    const granularity = d.granularity ?? 1;
    const complete = items.length >= (granularity === 5 ? 46 : 241);
    return { complete, granularity, n: items.length };
  } catch {
    return { complete: false, granularity: 1, n: 0 };
  }
}

/* ==================== 主流程 ==================== */

// 覆盖基数：自选 + 持仓（引擎落盘同口径）
const watch = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'watchlist.json'), 'utf8')).stocks;
const acct = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'account.json'), 'utf8'));
const posCodes = new Set(acct.trades.filter((t) => t.direction === 'buy' || t.side === 'B').map((t) => t.code));
const codes = [...new Set([...watch.map((s) => s.code), ...posCodes])];
const nameOf = new Map(watch.map((s) => [s.code, s.name]));

const hol = holidays();
const now = new Date();
const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

// 统计每只股：文件日集合 / 完整日集合 / 粒度 / 缺陷清单
const rows = [];
const fileDaysOf = new Map();
const completeDaysOf = new Map();
const granOfDay = new Map(); // code → Map(day → granularity)
for (const code of codes) {
  const dir = path.join(MIN_DIR, code);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)) : [];
  fileDaysOf.set(code, new Set(files.map((f) => f.slice(0, 10))));
  const comp = new Set();
  const gran = new Map();
  const defective = [];
  let gran5 = 0;
  for (const f of files) {
    const day = f.slice(0, 10);
    const st = fileStat(path.join(dir, f));
    gran.set(day, st.granularity);
    if (st.granularity === 5) gran5++;
    if (st.complete) comp.add(day);
    else defective.push(day);
  }
  completeDaysOf.set(code, comp);
  granOfDay.set(code, gran);
  const days = files.map((f) => f.slice(0, 10)).sort();
  rows.push({ code, name: nameOf.get(code) ?? code, days: days.length, complete: comp.size, gran5, defective, first: days[0] ?? null });
}

// 日历：以覆盖基数内最早落盘日为积累起点
const startDays = rows.filter((r) => r.first).map((r) => r.first).sort();
const since = startDays[0] ?? today;
const tdays = tradingDays(since, today, hol);
const missByDay = new Map();
for (const ds of tdays) missByDay.set(ds, codes.filter((c) => !fileDaysOf.get(c).has(ds)).length);

// 进度日 = 全部代码当日都有完整文件；并区分全 1 分钟日 / 含 5 分钟回补日
const elapsedDays = tdays.filter((ds) => codes.every((c) => completeDaysOf.get(c).has(ds)));
const daysWith5 = elapsedDays.filter((ds) => codes.some((c) => granOfDay.get(c).get(ds) === 5));

/* ==================== 输出 ==================== */

const totalFiles = rows.reduce((a, r) => a + r.days, 0);
const totalComplete = rows.reduce((a, r) => a + r.complete, 0);
console.log('===== 分时数据积累进度（3O ④ 数据地基） =====');
console.log(`覆盖基数：自选 ${watch.length} + 持仓去重 → ${codes.length} 只（引擎落盘同口径）`);
console.log(`已落盘：${totalFiles} 个文件，完整 ${(totalComplete)} 个（1 分钟粒度 ${(totalFiles - rows.reduce((a, r) => a + r.gran5, 0))} / 5 分钟回补 ${rows.reduce((a, r) => a + r.gran5, 0)}）`);
console.log(`积累起点：${since}（首个落盘日）  今天：${today}`);
console.log(`目标：${TARGET_DAYS} 个有效交易日（约 3 个自然月）→ 启动 research_intraday_confirm 验证`);
console.log(`进度：${elapsedDays.length}/${TARGET_DAYS} 天（${((elapsedDays.length / TARGET_DAYS) * 100).toFixed(0)}%）`
  + `${elapsedDays.length >= TARGET_DAYS ? ' ← 已达标，可启动验证' : ''}`
  + `${daysWith5.length ? `（全 1 分钟日 ${elapsedDays.length - daysWith5.length} · 含 5 分钟回补日 ${daysWith5.length}）` : ''}`);
if (elapsedDays.length < TARGET_DAYS) {
  const left = TARGET_DAYS - elapsedDays.length;
  console.log(`预计还需约 ${Math.ceil(left / 21)} 个自然月（每周 5 个交易日估算）`);
}

// 缺口日历（有文件缺失的交易日）
const partialDays = tdays.filter((ds) => missByDay.get(ds) === 0 && !elapsedDays.includes(ds));
const gapDays = [...missByDay.entries()].filter(([, miss]) => miss > 0);
if (gapDays.length) {
  console.log(`\n缺口日历（共 ${gapDays.length} 个交易日有缺失，近 10 日）：`);
  for (const [ds, miss] of gapDays.slice(-10)) console.log(`  ${ds}  缺 ${miss} 只`);
}
if (partialDays.length) console.log(`不完整日（全有文件但部分残缺）：${partialDays.join('、')}${gapDays.length ? '' : '\n'}`);
if (gapDays.length || partialDays.length) {
  console.log('缺口处置：POST /api/engine/scan {"type":"backfill"}（东财优先/腾讯回退自动补，幂等只补缺失/残缺；腾讯窗口约 6.7 交易日，东财约 31）');
}

// 每股明细（按完整天数降序）
console.log('\n每股明细（完整天数降序）：');
for (const r of [...rows].sort((a, b) => b.complete - a.complete)) {
  const flag = r.defective.length ? `  ⚠残缺${r.defective.length}天(${r.defective.slice(0, 3).join(',')}${r.defective.length > 3 ? '…' : ''})` : '';
  console.log(`  ${r.code} ${r.name}  ${r.complete}天完整${r.gran5 ? `（其中5分钟回补${r.gran5}天）` : ''}${flag}`);
}

/* ==================== 60 日任务清单自动同步（docs/待实现的计划/进度_分时数据地基60日.md） ==================== */
const TASK_FILE = path.join(ROOT, 'docs', '待实现的计划', '进度_分时数据地基60日.md');
const MARK_A = '<!-- AUTO-SYNC-START 诊断脚本自动维护，勿手工编辑 -->';
const MARK_B = '<!-- AUTO-SYNC-END -->';

// 未完成槽预计日：since 起的交易日流，排除已完成日，只取未来（残缺历史日不占槽，backfill 升级后经完整日判定自动计入并整体前移）
const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const doneSet = new Set(elapsedDays);
const need = TARGET_DAYS - elapsedDays.length;
const futureDays = [];
for (let c = new Date(`${since}T00:00:00`); futureDays.length < need; c.setDate(c.getDate() + 1)) {
  const ds = fmt(c);
  if (isTrading(ds, hol) && !doneSet.has(ds) && ds > today) futureDays.push(ds);
}

// 槽位按自然月分组渲染（阶段标题与天数区间随实际进度自动重排）
const slots = [
  ...elapsedDays.map((ds) => ({ ds, done: true })),
  ...futureDays.map((ds) => ({ ds, done: false })),
];
const groups = [];
slots.forEach((s, i) => {
  const m = s.ds.slice(0, 7);
  const g = groups[groups.length - 1];
  if (g && g.month === m) g.slots.push({ ...s, n: i + 1 });
  else groups.push({ month: m, slots: [{ ...s, n: i + 1 }] });
});
const parts = groups.map((g, gi) => {
  const items = g.slots
    .map((s) => `- [${s.done ? 'x' : ' '}] 第 ${s.n} 天 · ${s.ds}（${s.done ? (daysWith5.includes(s.ds) ? '5 分钟回补' : '1 分钟') : '预计'}）`)
    .join('\n');
  return `### 阶段${gi + 1} · ${g.month.slice(0, 4)}年${+g.month.slice(5, 7)}月（第 ${g.slots[0].n}~${g.slots[g.slots.length - 1].n} 天）\n${items}`;
});
const block = `${MARK_A}\n${parts.join('\n\n')}\n${MARK_B}`;

const HEADER = `# 进度 · 分时数据地基 60 有效交易日（3O ④-补）

> **目标**：积累 60 个有效交易日的分钟数据 → 启动 research_intraday_confirm 验证（① 观察层三角分时回放 ② T 买卖点分时结构，见 BS信号计算逻辑.md 3O ④-补）。
> **前提**：每交易日 server 常驻，15:10 引擎自动落盘自选+持仓全集；停机日 1 分钟精度永久丢失，东财恢复后 \`POST /api/engine/scan {"type":"backfill"}\` 可 5 分钟粒度回补（窗口 ≈31 交易日）。
> **勾选自动同步**：跑 \`node scripts/diag_minutes_progress.mjs\` 即按实际落盘状态自动勾选，AUTO 区勿手工编辑。
> 残缺历史日不占任务槽，backfill 升级后自动计入进度并整体前移。
> **收尾约定**：60/60 勾满后启动验证，随后删除本文件。

## 任务清单

`;

let txt = fs.existsSync(TASK_FILE) ? fs.readFileSync(TASK_FILE, 'utf8') : HEADER + block + '\n';
if (!txt.includes(MARK_A)) txt = txt.trimEnd() + `\n\n## 任务清单\n\n${block}\n`;
else txt = txt.replace(new RegExp(`${MARK_A}[\\s\\S]*?${MARK_B}`), block);
fs.writeFileSync(TASK_FILE, txt, 'utf8');
console.log(`\n任务清单已同步：docs/待实现的计划/进度_分时数据地基60日.md（勾选 ${elapsedDays.length}/${TARGET_DAYS}，第 60 天预计 ${futureDays[futureDays.length - 1] ?? '已达'}）`);
