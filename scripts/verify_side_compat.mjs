/**
 * 轮动分类链兼容性校验（设计方案「轮动分类自动归类」验收标准①）
 * 方法：36 只 SIDE_MAP 已收录股（15 年回测口径快照，与 sellProtocol.ts SIDE_MAP 同步维护）
 *       逐股断言 industry 缺失/反侧行业/未收录行业三态下判定与快照全等——
 *       即分类链改造（ETF 映射 → 代表表 → 行业归类）不改变任何已收录股的行为；
 *       附带 ETF 映射与行业归类层的抽查（与单测 side_classify.test.ts 同构，供命令行快速核对）
 * 用法：node --import ./scripts/register-ts.mjs scripts/verify_side_compat.mjs
 */
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const { sellSideOf, sideSourceOf } = await import(pathToFileURL(path.resolve('app/src/core/sellProtocol.ts')).href);

/** 36 只已收录股期望表（回测口径快照：银行 18 + 科技 18） */
const SNAPSHOT = {
  '601288': 'bank', '601398': 'bank', '600036': 'bank', '601658': 'bank', '601988': 'bank', '601939': 'bank',
  '601328': 'bank', '601818': 'bank', '600000': 'bank', '601166': 'bank', '600016': 'bank', '601998': 'bank',
  '601009': 'bank', '600919': 'bank', '601229': 'bank', '601838': 'bank', '600926': 'bank', '002936': 'bank',
  '688981': 'tech', '002049': 'tech', '002230': 'tech', '000063': 'tech', '002415': 'tech', '000725': 'tech',
  '300750': 'tech', '600438': 'tech', '601012': 'tech', '002371': 'tech', '688111': 'tech', '600584': 'tech',
  '603986': 'tech', '000977': 'tech', '603019': 'tech', '688041': 'tech', '002241': 'tech', '300124': 'tech',
};

let fail = 0;
const bad = [];

// ① 36 只已收录股三态全等校验（反侧行业验证优先级压倒性）
for (const [code, side] of Object.entries(SNAPSHOT)) {
  const opposite = side === 'bank' ? '半导体' : '银行';
  for (const [label, got] of [
    ['无 industry', sellSideOf(code)],
    [`反侧行业「${opposite}」`, sellSideOf(code, opposite)],
    ['未收录行业「汽车零部件」', sellSideOf(code, '汽车零部件')],
  ]) {
    if (got !== side) { fail++; bad.push(`${code} ${label}: 期望 ${side}，实得 ${got}`); }
  }
  if (sideSourceOf(code) !== 'side-map') { fail++; bad.push(`${code} 来源标注应为 side-map，实得 ${sideSourceOf(code)}`); }
}

// ② ETF 映射与行业归类抽查
const SPOT = [
  ['512800', undefined, 'bank', 'etf-map'],
  ['159242', undefined, 'tech', 'etf-map'],
  ['510300', '银行', null, null],       // 未收录 ETF 不走行业链
  ['601916', '银行', 'bank', 'industry'], // 未收录股经行业归类归侧
  ['600066', '汽车整车', null, null],     // 未收录行业落通用协议
];
for (const [code, ind, side, src] of SPOT) {
  const gotSide = sellSideOf(code, ind);
  const gotSrc = sideSourceOf(code, ind);
  if (gotSide !== side || gotSrc !== src) { fail++; bad.push(`抽查 ${code}+${ind ?? '无'}: 期望 ${side}/${src}，实得 ${gotSide}/${gotSrc}`); }
}

console.log(`兼容校验：36 只已收录股三态判定 ${fail === 0 ? '全等 ✓' : `${fail} 处不一致 ✗`}${SPOT.length} 项抽查`);
if (bad.length) {
  for (const b of bad) console.log(`  ✗ ${b}`);
  process.exitCode = 1;
}
