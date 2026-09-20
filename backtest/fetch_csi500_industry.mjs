/**
 * 任务 A：补齐 backtest/data500pit 个股 meta.industry + 生成 industry_map.json
 * 规格见 docs/已实现的计划/设计方案_中证500历史成分与假启动分类.md §十一 任务 A。
 * - 三池回填 50 只（科技15+银行16+零售19）：读 data15tech/bank/retail 的 pool.json，不发起网络请求；
 * - 其余 950 只：东财 push2/push2delay 单股接口 f127 抓取；
 * - 仍失败 → industry:null，计入 gaps，禁止编造；
 * - 幂等：meta.industry !== 'unknown' 跳过网络请求；写回保留键序、紧凑格式。
 * 复用 fetch_industry_map.mjs 的 fetchOne / 规范化实现。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve('backtest');
const DATA500 = path.join(ROOT, 'data500pit');
const OUT_MAP = path.join(DATA500, 'industry_map.json');
const HOSTS = ['https://push2.eastmoney.com', 'https://push2delay.eastmoney.com'];
const normIndustry = (n) => n.replace(/[ⅠⅡⅢⅣⅤ]+$/, '').replace(/行业$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DRY = process.argv.includes('--dry-run');

// 1. 构建三池回填映射：code -> {industry, source}
function buildBackfill() {
  const map = {};
  const load = (rel, field, srcLabel) => {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) { console.warn(`  [warn] 缺失回填源 ${rel}，跳过`); return; }
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const s of j.stocks || []) {
      if (s.code && s[field]) map[s.code] = { industry: s[field], source: srcLabel };
    }
  };
  load('data15tech/pool.json', 'industry', 'data15tech 回填');
  load('data15bank/pool.json', 'layer', 'data15bank 回填');
  load('data15retail/pool.json', 'sector', 'data15retail 回填');
  return map;
}

// 2. 东财 f127 单股抓取（与 fetch_industry_map.mjs 同源）
async function fetchOne(code) {
  const secid = `${/^6/.test(code) ? 1 : 0}.${code}`;
  for (const host of HOSTS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const r = await fetch(`${host}/api/qt/stock/get?secid=${secid}&fields=f57,f127`, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' },
      });
      clearTimeout(timer);
      if (!r.ok) continue;
      const j = await r.json();
      const ind = j?.data?.f127;
      if (typeof ind === 'string' && ind) return { raw: ind, norm: normIndustry(ind) };
    } catch { /* 换主机重试 */ }
  }
  return null;
}

async function main() {
  if (!fs.existsSync(DATA500)) { console.error(`数据目录不存在: ${DATA500}`); process.exit(1); }
  const backfill = buildBackfill();
  const files = fs.readdirSync(DATA500).filter((f) => /^\d{6}\.json$/.test(f)).sort();
  console.log(`读取 data500pit 个股 JSON:${files.length} 只`);
  console.log(`三池回填候选:${Object.keys(backfill).length} 只（交集需与 1000 命中）\n`);

  const rows = [];
  const gaps = [];
  let f127Count = 0, backfillCount = 0, skipCount = 0, gapCount = 0, netRequests = 0;
  const planF127 = [];

  for (const f of files) {
    const code = f.replace('.json', '');
    const fp = path.join(DATA500, f);
    const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const name = obj.meta?.name ?? code;
    const cur = obj.meta?.industry;

    // 幂等：已非 unknown 直接计入，跳过网络；已判 gap 的股同样跳过（不重试，A7 验收：重跑 0 次网络请求）
    if (cur && cur !== 'unknown') {
      skipCount++;
      rows.push({ code, name, raw: null, industry: cur, source: obj.meta.industrySource || '已存在' });
      continue;
    }
    if (cur === null && obj.meta?.industrySource === 'gap') {
      gapCount++;
      rows.push({ code, name, raw: null, industry: null, source: 'gap' });
      gaps.push({ code, name, reason: 'f127 无返回且无三池回填' });
      continue;
    }

    let industry = null, raw = null, source = null;
    if (backfill[code]) {
      industry = backfill[code].industry; source = backfill[code].source; backfillCount++;
    } else if (DRY) {
      planF127.push(code);
    } else {
      await sleep(150); // A3 节流：单股间隔 ≥150ms
      const r = await fetchOne(code);
      netRequests++;
      if (r) { raw = r.raw; industry = r.norm; source = 'f127'; f127Count++; }
      else { industry = null; source = 'gap'; gapCount++; }
    }

    rows.push({ code, name, raw, industry, source: source || (DRY ? 'f127(计划)' : 'gap') });
    if (industry === null) gaps.push({ code, name, reason: 'f127 无返回且无三池回填' });
  }

  // dry-run：只统计与打印计划，不写文件
  if (DRY) {
    console.log(`【dry-run 计划】`);
    console.log(`  已非 unknown（跳过）:${skipCount}`);
    console.log(`  三池回填:${backfillCount}`);
    console.log(`  需 f127 抓取:${planF127.length}${planF127.length ? `（如 ${planF127.slice(0, 5).join(',')}…）` : ''}`);
    console.log(`  合计写入 industry:${backfillCount + planF127.length}，gaps:${gapCount}`);
    console.log(`  预检 回填+计划 = ${backfillCount + planF127.length} 只 / 总 ${files.length}`);
    return;
  }

  // 3. 写回个股 JSON（保留键序、紧凑格式，仅改 meta.industry / industrySource）
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const r = rows[i];
    if (skipCount && r.source === '已存在') continue; // 未改动不重写
    const fp = path.join(DATA500, f);
    const obj = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const newInd = r.industry === null ? null : r.industry; // gaps → null（A4.3）
    if (obj.meta.industry === newInd && obj.meta.industrySource === r.source) continue;
    obj.meta.industry = newInd;
    obj.meta.industrySource = r.source;
    fs.writeFileSync(fp, JSON.stringify(obj), 'utf8');
  }

  // 4. 落盘 industry_map.json（meta 溯源 + rows + gaps）
  const payload = {
    meta: {
      description: '中证500 PIT 池行业映射（三池回填 + 东财 f127）',
      source: 'data15tech/bank/retail pool.json 回填 + 东财 push2/push2delay f57,f127',
      fetchedAt: new Date().toISOString(),
      memberVersion: '2026-09-10',
      规范化: '去末尾罗马数字后缀(Ⅰ~Ⅴ)与「行业」后缀',
      口径警告: 'f127 为当前行业快照，非 point-in-time 历史行业；用于「当时行业」分组时须标注偏差画像，不得当作历史事实',
      counts: { total: files.length, backfill: backfillCount, f127: f127Count, gaps: gapCount, skip: skipCount, netRequests },
    },
    rows,
    gaps,
  };
  fs.writeFileSync(OUT_MAP, JSON.stringify(payload, null, 1), 'utf8');
  const kb = Math.round(fs.statSync(OUT_MAP).size / 1024);

  // 5. 自检（A7）
  console.log(`\n【执行结果】`);
  console.log(`  三池回填:${backfillCount}   f127 成功:${f127Count}   gaps:${gapCount}   已存在跳过:${skipCount}`);
  console.log(`  网络请求:${netRequests} 次`);
  console.log(`  回填+成功+gaps+已存在 = ${backfillCount + f127Count + gapCount + skipCount} / ${files.length}`);
  console.log(`  industry_map.json:${OUT_MAP} (${kb} KB)`);
  if (backfillCount + f127Count + gapCount + skipCount !== files.length) {
    console.error('  [FAIL] 计数不等于总数，请检查');
  } else {
    console.log('  [OK] 计数闭合');
  }
  // 三池回填逐位对拍
  let mismatch = 0;
  for (const r of rows) {
    if (r.source.endsWith('回填')) {
      const expect = backfill[r.code]?.industry;
      if (expect && r.industry !== expect) { mismatch++; console.error(`  [MISMATCH] ${r.code} 期望「${expect}」实际「${r.industry}」`); }
    }
  }
  console.log(mismatch ? `  [FAIL] 三池回填对拍不一致 ${mismatch} 只` : '  [OK] 三池回填逐位一致');
}

main();
