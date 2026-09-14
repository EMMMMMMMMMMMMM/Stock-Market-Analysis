/**
 * 中证500 L3 假启动标签与开发段错误路径画像。
 * 样本功效或新机制前提不成立时，自动停止在画像层。
 */
import fs from 'node:fs';
import path from 'node:path';
import { compactStat, groupReport, quantiles, sha256File, summarizeTrades } from './csi500Research.mjs';

const INPUT = path.resolve('backtest/output_csi500/l3_transfer.json');
const OUT = path.resolve('backtest/output_csi500/false_start.json');

function archetype(row) {
  if (!row.falseStart) return '真启动';
  if (row.exitReason === '时间退出') return row.mfeR >= 0.75 ? '临门未达1R' : '长期钝化';
  if (row.mfeR >= 0.75) return '临门未达1R';
  if (row.maeR >= 1 && row.mfeR < 0.25) return '快速反向';
  return '弱反弹后失败';
}

function profile(rows) {
  const closed = rows.filter((r) => r.status === 'closed');
  const failed = closed.filter((r) => r.falseStart);
  return {
    summary: summarizeTrades(rows),
    falsePath: {
      mfeR: quantiles(failed.map((r) => r.mfeR)),
      maeR: quantiles(failed.map((r) => r.maeR)),
      holdingWeeks: quantiles(failed.map((r) => r.holdingWeeks)),
      byArchetype: groupReport(failed, archetype),
      byExitReason: groupReport(failed, (r) => r.exitReason),
    },
    knownAtEntryObservations: {
      warning: '仅为 development 画像；ATR等级属于既有量价维度，行业为当前快照，不得据此生成新过滤规则。',
      byTier: groupReport(closed, (r) => r.tier),
      byIndustry: groupReport(closed, (r) => r.industry),
      returnsByArchetype: Object.fromEntries([...new Set(closed.map(archetype))].map((key) => [
        key, compactStat(closed.filter((r) => archetype(r) === key).map((r) => r.netReturn)),
      ])),
    },
  };
}

function validateLabels(signals, accounts) {
  const problems = [];
  for (const row of signals) {
    const key = `${row.code}|${row.sigDate}`;
    if (row.status === 'closed') {
      if (row.falseStart !== !row.touched1R) problems.push(`${key}:falseStart`);
      if ((row.mfeR >= 1 - 1e-12) !== row.touched1R) problems.push(`${key}:mfeR`);
      if (row.riskR !== 2.5 * row.atr14) problems.push(`${key}:R`);
      if (!row.labelKnownAt || row.labelKnownAt !== row.exitDate) problems.push(`${key}:knownAt`);
    } else if (row.falseStart != null || row.labelKnownAt != null) problems.push(`${key}:open`);
  }
  const signalByKey = new Map(signals.map((r) => [`${r.code}|${r.sigDate}`, r]));
  let accountCompared = 0;
  for (const row of accounts) {
    const src = signalByKey.get(`${row.code}|${row.sigDate}`);
    if (!src) continue;
    accountCompared++;
    if (src.touched1R !== row.touched1R || src.falseStart !== row.falseStart) problems.push(`${row.code}|${row.sigDate}:account`);
  }
  return {
    pass: problems.length === 0, checkedSignals: signals.length,
    checkedClosed: signals.filter((r) => r.status === 'closed').length,
    accountCompared, problems: problems.slice(0, 20),
  };
}

function blockedCheck(item, reason) { return { item, status: 'not_run', pass: false, reason }; }

function main() {
  const transfer = JSON.parse(fs.readFileSync(INPUT, 'utf8'));
  if (!transfer.anchor.pass) throw new Error('L3 锚点未通过，禁止生成假启动标签');
  const signals = transfer.detail.signalTrades;
  const accounts = transfer.detail.accountTrades;
  const development = signals.filter((r) => r.split === 'development');
  const labelValidation = validateLabels(signals, accounts);
  if (!labelValidation.pass) throw new Error(`标签一致性失败：${labelValidation.problems.join(', ')}`);
  const effectiveN = transfer.populations.signal.full.effectiveN;
  const reason = `信号总体 effectiveN=${effectiveN.toFixed(1)} < 780，且开发段只有既有量价维度、当前行业快照与入场后路径，没有可预注册的新独立机制。`;
  const checkNames = [
    'validation 与 sealed holdout 假启动率差同向、至少10pp且簇区间不跨0',
    '被放弃信号主仓反事实期望不为正',
    '保留样本胜率、期望、PF同向改善',
    '账户年化、PF、Calmar不低于基准且回撤不恶化',
    '去单股、去单年、去最大置换单、去Top3置换单后仍成立',
    '非单一行业、成员批次或牛市驱动',
    '安慰剂与标签打乱显著弱于真实候选',
  ];
  const payload = {
    meta: {
      generatedAt: new Date().toISOString(), trialFamily: 'csi500-false-start', trialCount: 0,
      input: path.relative(process.cwd(), INPUT), inputHash: sha256File(INPUT),
      split: transfer.meta.split, config: transfer.meta.config,
      label: 'falseStart = 已平仓且主仓退出前未触及 entryRaw + 2.5×ATR14',
      analysisScope: '只用 development 做错误路径画像；未用 validation/sealedHoldout 选择或调整候选。',
    },
    labelValidation,
    labels: signals.map((r) => ({
      code: r.code, asOf: r.asOf, sigDate: r.sigDate, execDate: r.execDate, split: r.split,
      status: r.status, entryRaw: r.entryRaw, atr14: r.atr14, R: r.riskR,
      touched1R: r.touched1R, falseStart: r.falseStart, mfeR: r.mfeR, maeR: r.maeR,
      weeksTo1R: r.weeksTo1R, labelKnownAt: r.labelKnownAt,
    })),
    developmentProfile: profile(development),
    candidateDecision: {
      prerequisites: { anchorPassed: true, effectiveNAtLeast780: effectiveN >= 780, newIndependentMechanismFound: false },
      enteredCandidateStage: false, preregisteredCandidates: [], validationRun: false,
      sealedHoldoutRunForCandidate: false, reason,
    },
    verdict: { pass: false, automaticStop: true, reason, checks: checkNames.map((x) => blockedCheck(x, reason)) },
    conclusion: {
      rawCalculation: '2.5ATR 标签逐笔生成，并通过标签不变量与账户交集对拍。',
      initialScreen: '仅完成 development 事后错误路径画像；未形成合格候选。',
      productionDecision: '样本功效与新机制双重前提失败，分类器不进生产，生产规则零改动。',
    },
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `${JSON.stringify(payload, null, 1)}\n`);
  console.log(`标签 ${signals.length} 笔，一致性通过；development ${development.length} 笔`);
  console.log(`候选阶段未进入：${reason}`);
  console.log(`已导出：${path.relative(process.cwd(), OUT)}`);
}

main();
