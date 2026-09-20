/**
 * 任务 E：backtest/data500pit 数据基建验收（阶段 1 收口）
 * 规格见 docs/已实现的计划/设计方案_中证500历史成分与假启动分类.md §十一 任务 E。
 * 验收项：
 *   1) membership.json 区间连续性/无重叠/无倒置/唯一代码数=1000
 *   2) 个股 JSON：meta.count===rows.length、日期严格递增、无 NaN/负 OHLC、rawRange 与首末一致
 *   3) 三池重合个股 TR 对拍：默认逐位相等；仅白名单股（000501 因子链差异）允许全序列恒定比率
 *   4) 抽查 3 个定期调整日成员进出（打印供人工对拍，结构性自检）
 * 运行：node --test backtest/verify_csi500_pit.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve('backtest');
const D500 = path.join(ROOT, 'data500pit');
const POOLS = ['data15tech', 'data15bank', 'data15retail'].map((p) => path.join(ROOT, p));

const stockFiles = () => fs.readdirSync(D500).filter((f) => /^\d{6}\.json$/.test(f)).sort();
const load = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// ---- 检查 1：membership 完整性 ----
test('1. membership.json 结构完整且唯一代码数=1000', () => {
  const m = load(path.join(D500, 'membership.json'));
  assert.equal(m.meta.uniqueCodes, 1000, 'meta.uniqueCodes 应为 1000');
  const codes = m.members.map((x) => x.code);
  assert.equal(new Set(codes).size, 1000, '成员唯一代码数应为 1000');
  assert.equal(m.members.length, 1097, '区间记录数应为 1097');
  for (const x of m.members) {
    assert.ok(x.code && /^\d{6}$/.test(x.code), `非法代码 ${x.code}`);
    assert.ok(x.effectiveFrom, `code ${x.code} 缺 effectiveFrom`);
    if (x.effectiveTo) assert.ok(x.effectiveFrom < x.effectiveTo, `code ${x.code} 区间倒置`);
  }
});

test('1b. 同代码区间无重叠', () => {
  const m = load(path.join(D500, 'membership.json'));
  const byCode = {};
  for (const x of m.members) (byCode[x.code] ||= []).push(x);
  for (const [code, list] of Object.entries(byCode)) {
    const iv = list
      .map((x) => [new Date(x.effectiveFrom), x.effectiveTo ? new Date(x.effectiveTo) : new Date('2999-12-31')])
      .sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < iv.length; i++) {
      assert.ok(iv[i][0] > iv[i - 1][1], `code ${code} 区间重叠 @${iv[i][0].toISOString().slice(0, 10)}`);
    }
  }
});

// ---- 检查 2：个股 JSON 完整性 ----
test('2. 个股 JSON 结构完整（count/日期/非负 OHLC/rawRange）', () => {
  for (const f of stockFiles()) {
    const o = load(path.join(D500, f));
    const code = f.replace('.json', '');
    assert.equal(o.meta.code, code, `${code} meta.code 不一致`);
    assert.equal(o.meta.count, o.rows.length, `${code} meta.count≠rows.length`);
    let prev = '';
    for (const r of o.rows) {
      assert.ok(r[0] > prev, `${code} 日期非严格递增 @${r[0]}`);
      prev = r[0];
      const [, o2, c, h, l, v, a] = r; // open,close,high,low,volume,amount
      for (const x of [o2, c, h, l, v, a]) assert.ok(Number.isFinite(x), `${code} 非有限值 @${r[0]}`);
      assert.ok(o2 > 0 && c > 0 && h > 0 && l > 0, `${code} 非正价 @${r[0]}`);
      assert.ok(h >= Math.max(o2, c) && l <= Math.min(o2, c), `${code} high/low 越界 @${r[0]}`);
    }
    const [first, last] = o.rows[0][0].split(' ~ ')[0] ? [o.rows[0][0], o.rows.at(-1)[0]] : [];
    const rr = o.meta.rawRange.split(' ~ ');
    assert.equal(first, rr[0], `${code} rawRange 起始不一致`);
    assert.equal(last, rr[1], `${code} rawRange 结束不一致`);
  }
});

// ---- 检查 3：三池重合 TR 对拍 ----
// 白名单：允许因子链差异的股票（须有登记依据，新增差异股禁止静默加入白名单）。
// 因子链差异的结构特征：价格列（1~4）全序列同一恒定比率；volume（5）除三池盘中快照尾 bar 外一致；
// amount（6）因价格折算近似同比率（整数取整容差）。
const RATIO_KNOWN = {
  '000501': 'data500pit 识别公司行动事件 14 个、三池 13 个（东财/新浪双源数据有差），价格恒定比率≈1.015373，已登记 pool.json meta.dataFixes',
};
test('3. 三池重合个股 TR 对拍（逐位相等；白名单股恒定比率）', () => {
  const poolMap = {};
  for (const dir of POOLS) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir).filter((x) => /^\d{6}\.json$/.test(x))) {
      poolMap[f] = path.join(dir, f);
    }
  }
  const TAIL = '2026-09-10'; // 三池数据集抓取日（盘中快照尾 bar）
  let compared = 0, exactStocks = 0;
  const ratioStocks = [];
  for (const f of stockFiles()) {
    const poolPath = poolMap[f];
    if (!poolPath) continue;
    const a = load(path.join(D500, f));
    const b = load(poolPath);
    const am = new Map(a.rows.map((r) => [r[0], r]));
    let diffDates = 0, priceRef = null, priceOk = true, volDiffNonTail = 0, amtRef = null, amtOk = true;
    for (const r of b.rows) {
      const x = am.get(r[0]);
      if (!x) continue;
      compared++;
      const isTail = r[0] === TAIL; // 三池尾 bar 为盘中快照，不参与比率结构校验
      let rowDiff = false;
      for (let k = 1; k <= 6; k++) {
        if (x[k] === r[k]) continue;
        rowDiff = true;
        if (isTail) continue; // 尾 bar 快照差异单独归类
        if (k <= 4) { // 价格列：须呈同一恒定比率（相对容差吸收 4 位小数取整波动）
          const ratio = x[k] / r[k];
          if (priceRef === null) priceRef = ratio;
          else if (Math.abs(ratio - priceRef) / priceRef > 1e-5) priceOk = false;
        } else if (k === 5) { // volume：非尾 bar 须一致
          volDiffNonTail++;
        } else { // amount：随价格近似恒定比率（整数取整容差放宽）
          const ratio = x[6] / r[6];
          if (amtRef === null) amtRef = ratio;
          else if (Math.abs(ratio - amtRef) / amtRef > 1e-4) amtOk = false;
        }
      }
      if (rowDiff) diffDates++;
    }
    if (diffDates === 0) { exactStocks++; continue; }
    const code = f.replace('.json', '');
    assert.ok(RATIO_KNOWN[code], `${f} 存在 ${diffDates} 个差异日期且不在因子链差异白名单（尾 bar 已按 pool.json meta.dataFixes 修复，此处应零差异）`);
    assert.ok(priceOk && priceRef !== null, `${f} 价格差异非全序列恒定比率`);
    assert.ok(volDiffNonTail === 0, `${f} volume 除尾 bar 外存在 ${volDiffNonTail} 个差异`);
    assert.ok(amtOk && amtRef !== null && Math.abs(amtRef - priceRef) / priceRef < 1e-3, `${f} amount 比率与价格比率不一致`);
    ratioStocks.push(`${code}(priceRatio=${priceRef.toFixed(6)}, ${diffDates} 日)`);
  }
  assert.ok(compared > 0, '未找到任何重合对拍样本');
  console.log(`  [info] 三池重合 ${exactStocks + ratioStocks.length} 只：${exactStocks} 只逐位一致，${ratioStocks.length} 只恒定比率——${ratioStocks.join('; ')}`);
});

// ---- 检查 4：调整边界自检 + 定期调整日进出名单打印（供人工对拍） ----
// 源数据语义：opt-in 与 opt-out 同日记为调整事件日，区间闭端点导致边界日新旧成分双计
// （成员数 = 500 + 当日调出数，共 22 个边界日）。非双计端点日应恰 500。
// 阶段 2 取样若落在边界日，须按 effectiveFrom > t（排除当日调入）取调整前名单。
test('4. 调整边界自检（非双计日恰 500）+ 定期调整日进出名单', () => {
  const m = load(path.join(D500, 'membership.json'));
  const froms = {}, tos = {};
  for (const x of m.members) {
    froms[x.effectiveFrom] = (froms[x.effectiveFrom] || 0) + 1;
    if (x.effectiveTo) tos[x.effectiveTo] = (tos[x.effectiveTo] || 0) + 1;
  }
  const countAt = (d) => m.members.filter((x) => x.effectiveFrom <= d && (!x.effectiveTo || x.effectiveTo >= d)).length;
  const allDates = [...new Set([...Object.keys(froms), ...Object.keys(tos)])].sort();
  let dualCount = 0;
  for (const d of allDates) {
    const f = froms[d] || 0, t = tos[d] || 0;
    const n = countAt(d);
    if (f > 0 && t > 0) {
      dualCount++;
      assert.equal(n, 500 + t, `${d} 双计边界日成员数应 = 500 + 调出数(${t})，实际 ${n}`);
    } else {
      assert.equal(n, 500, `${d} 非双计端点日成员数应恰 500（in=${f}, out=${t}），实际 ${n}`);
    }
    // 边界日次日（调出生效、调入已生效）恢复恰 500
    if (f > 0) {
      const next = new Date(d); next.setDate(next.getDate() + 1);
      const nd = next.toISOString().slice(0, 10);
      assert.equal(countAt(nd), 500, `${d} 次日 ${nd} 成员数应恢复恰 500`);
    }
  }
  console.log(`  [info] 端点日 ${allDates.length} 个全覆盖自检通过：双计边界日 ${dualCount} 个（源语义，已登记），其余恰 500`);

  // 打印 3 个定期调整日的进出名单（供人工对拍官方公告，验收项 4）
  for (const d of ['2023-12-08', '2024-06-14', '2024-12-13']) {
    const out = m.members.filter((x) => x.effectiveTo === d);
    const inn = m.members.filter((x) => x.effectiveFrom === d);
    console.log(`  [info] ${d} 定期调整：调出 ${out.length} 只（${out.slice(0, 3).map((x) => x.code + x.name).join('、')}…），调入 ${inn.length} 只（${inn.slice(0, 3).map((x) => x.code + x.name).join('、')}…）——供人工对拍官方名单`);
    assert.ok(out.length > 0 && inn.length > 0 && out.length === inn.length, `${d} 进出数量异常`);
  }
});
