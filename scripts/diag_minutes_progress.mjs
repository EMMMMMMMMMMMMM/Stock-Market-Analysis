/**
 * 分时数据积累进度诊断（路径 1：分时级盘中确认 · 数据地基监控）
 * 用途：随时跑一条命令，看 data/minutes 积累到哪了、缺哪些天、预计何时够 3O ④ 验证
 * 判定口径：
 *   - 有效交易日：周一~五 且不在 data/holidays.json 节假日表（与引擎 isTradingDay 同口径）
 *   - 覆盖基数：自选池 + 账户持仓（与引擎 saveMinutes 同口径）
 *   - 完整文件：items ≥ 241 点（与引擎完整性巡检同阈值）；不足算"缺陷文件"记缺口
 *   - 目标：60 个有效交易日（约 3 个自然月）后启动 research_intraday_confirm 验证
 * 缺口处置：31 交易日窗口内的缺口可由东财 klt=5 回补（POST /api/engine/scan {"type":"backfill"}）；
 *   窗口外（>6 周）的缺口永久丢失——当日分时腾讯源只有当日，东财 klt=5 只存 6 周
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

/* ==================== 主流程 ==================== */

// 覆盖基数：自选 + 持仓（引擎落盘同口径）
const watch = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'watchlist.json'), 'utf8')).stocks;
const acct = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'account.json'), 'utf8'));
const posCodes = new Set(acct.trades.filter((t) => t.direction === 'buy' || t.side === 'B').map((t) => t.code));
const codes = [...new Set([...watch.map((s) => s.code), ...posCodes])];
const nameOf = new Map(watch.map((s) => [s.code, s.name]));

// 已落盘目录
const dirs = fs.existsSync(MIN_DIR) ? fs.readdirSync(MIN_DIR).filter((d) => fs.statSync(path.join(MIN_DIR, d)).isDirectory()) : [];
const hol = holidays();
const now = new Date();
const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
const missByDay = new Map(); // 交易日 → 缺失股数

// 统计每只股
const rows = [];
const fileDaysOf = new Map(); // code → Set(落盘日)，缺口日历按实际文件判定（区间近似会漏中间空洞）
for (const code of codes) {
  const dir = path.join(MIN_DIR, code);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)) : [];
  fileDaysOf.set(code, new Set(files.map((f) => f.slice(0, 10))));
  const days = files.map((f) => f.slice(0, 10)).sort();
  let complete = 0;
  const defective = [];
  for (const f of files) {
    try {
      const items = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).items;
      if (Array.isArray(items) && items.length >= 241) complete++;
      else defective.push(f.slice(0, 10));
    } catch {
      defective.push(f.slice(0, 10));
    }
  }
  rows.push({ code, name: nameOf.get(code) ?? code, days: days.length, complete, defective, first: days[0] ?? null, last: days.at(-1) ?? null });
}

// 缺口日历：以"覆盖基数内最早的落盘日"为积累起点
const startDays = rows.filter((r) => r.first).map((r) => r.first).sort();
const since = startDays[0] ?? today;
const tdays = tradingDays(since, today, hol);
for (const ds of tdays) {
  const miss = codes.filter((c) => !fileDaysOf.get(c).has(ds)).length;
  missByDay.set(ds, miss);
}

/* ==================== 输出 ==================== */
const totalFiles = rows.reduce((a, r) => a + r.days, 0);
console.log('===== 分时数据积累进度（3O ④ 数据地基） =====');
console.log(`覆盖基数：自选 ${watch.length} + 持仓去重 → ${codes.length} 只（引擎落盘同口径）`);
console.log(`已落盘：${totalFiles} 个文件（${dirs.length} 只有数据），完整文件 ${(rows.reduce((a, r) => a + r.complete, 0))} 个`);
console.log(`积累起点：${since}（首个落盘日）  今天：${today}`);
console.log(`目标：${TARGET_DAYS} 个有效交易日（约 3 个自然月）→ 启动 research_intraday_confirm 验证`);
const elapsed = tdays.filter((ds) => missByDay.get(ds) === 0).length;
console.log(`进度：${elapsed}/${TARGET_DAYS} 天（${((elapsed / TARGET_DAYS) * 100).toFixed(0)}%）${elapsed >= TARGET_DAYS ? ' ← 已达标，可启动验证' : ''}`);
if (elapsed < TARGET_DAYS) {
  const left = TARGET_DAYS - elapsed;
  console.log(`预计还需约 ${Math.ceil(left / 21)} 个自然月（每周 5 个交易日估算）`);
}

// 整体缺口日历（近 10 个交易日示例 + 汇总）
const partialDays = [...missByDay.entries()].filter(([, miss]) => miss > 0);
if (partialDays.length) {
  const recent = partialDays.slice(-10);
  console.log(`\n缺口日历（共 ${partialDays.length} 个交易日有缺失，近 10 日）：`);
  for (const [ds, miss] of recent) console.log(`  ${ds}  缺 ${miss} 只`);
  console.log('缺口处置：窗口内（≈31 交易日）可回补 POST /api/engine/scan {"type":"backfill"}；窗口外永久丢失');
}

// 每股明细（按完整天数降序）
console.log('\n每股明细（完整天数降序）：');
for (const r of [...rows].sort((a, b) => b.complete - a.complete)) {
  const flag = r.defective.length ? `  ⚠缺陷${r.defective.length}天(${r.defective.slice(0, 3).join(',')}${r.defective.length > 3 ? '…' : ''})` : '';
  console.log(`  ${r.code} ${r.name}  ${r.complete}天完整${r.days !== r.complete ? `/${r.days}天落盘` : ''}${flag}`);
}
