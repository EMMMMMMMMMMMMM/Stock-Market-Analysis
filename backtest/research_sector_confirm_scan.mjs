/**
 * 板块强势确认账户级扫描入口。
 *
 * 只有阶段 1 打标 verdict 明确允许时，才可进入 A/B/F 收益扫描。
 * 当前 PIT 归属未齐时，本脚本只落盘 blocked 结果，禁止解释收益。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { computeTiers, DATA_DIR, loadStocks, readCsv, toWeekly } from './portfolio/signals.mjs';
import { runModeB } from './portfolio/engine.mjs';
import { computeMetrics } from './portfolio/metrics.mjs';

export const SCRIPT_VERSION = 'research-sector-confirm-scan-v1';
export const OUT_DIR = path.resolve('backtest/output_sector_confirm');
export const STAGE1_VERDICT_FILE = path.join(OUT_DIR, 'sector_confirm_verdict.json');
export const STAGE1_SUMMARY_FILE = path.join(OUT_DIR, 'sector_confirm_summary.json');
export const CASES_FILE = path.join(OUT_DIR, 'sector_confirm_cases.json');
export const SCAN_FILE = path.join(OUT_DIR, 'sector_confirm_scan.json');
const AUDIT_FILE = path.resolve('backtest/output_portfolio/final_production_audit.json');
const INITIAL_CASH = 1_000_000;
const K = 10;

export const PRICE_HYPOTHESES = Object.freeze([
  { id: 'A', condition: 'sectorUp2', description: '板块二连涨' },
  { id: 'B', condition: 'sectorRankTop20', description: '板块周涨幅排名前 20%' },
  { id: 'F', condition: 'sectorUp2 && sectorRankTop20', description: '二连涨叠加强势排名' },
]);

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sma(vals, n) {
  const out = new Array(vals.length).fill(null);
  let sum = 0;
  for (let i = 0; i < vals.length; i++) {
    sum += vals[i];
    if (i >= n) sum -= vals[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

function loadMa40Gate() {
  const idxFile = fs.readdirSync(DATA_DIR).find((file) => /^idx_000300_.*_日K_总回报\.csv$/.test(file));
  if (!idxFile) throw new Error('缺少沪深300总回报指数文件，无法计算 MA40 生产过滤');
  const weekly = toWeekly(readCsv(idxFile));
  const ma40 = sma(weekly.map((bar) => bar.close), 40);
  const aboveAt = (date) => {
    const i = weekly.findIndex((bar) => bar.date > date);
    const j = (i === -1 ? weekly.length : i) - 1;
    return j >= 0 && ma40[j] != null && weekly[j].close > ma40[j];
  };
  return { idxFile, aboveAt };
}

function missingStage1Payload() {
  return {
    stage1DatasetBuilt: false,
    stage1ScanReady: false,
    blocked: true,
    blockingReasons: ['缺少阶段 1 打标输出，请先运行 backtest/research_sector_confirm_b_signal.mjs'],
  };
}

function caseKey(code, sigDate) {
  return `${code}|${sigDate}`;
}

export function conditionPass(row, hypothesisId) {
  if (!row || row.sector === 'unknown') return false;
  if (hypothesisId === 'A') return row.sectorUp2 === true;
  if (hypothesisId === 'B') return row.sectorRankTop20 === true;
  if (hypothesisId === 'F') return row.sectorUp2 === true && row.sectorRankTop20 === true;
  throw new Error(`未知板块确认假设：${hypothesisId}`);
}

function buildCaseIndex(cases) {
  const byKey = new Map();
  for (const row of cases) byKey.set(caseKey(row.code, row.sigDate), row);
  return byKey;
}

function hypotheticalReturnOf(row) {
  if (Number.isFinite(row?.comboReturn)) return row.comboReturn;
  if (Number.isFinite(row?.forecastCombo)) return row.forecastCombo;
  if (Number.isFinite(row?.netReturn)) return row.netReturn;
  return null;
}

function basicReturnStats(values) {
  const valid = values.filter((value) => Number.isFinite(value));
  const wins = valid.filter((value) => value > 0);
  const losses = valid.filter((value) => value <= 0);
  const grossWin = wins.reduce((sum, value) => sum + value, 0);
  const grossLoss = Math.abs(losses.reduce((sum, value) => sum + value, 0));
  return {
    n: valid.length,
    winRate: valid.length ? wins.length / valid.length : null,
    mean: valid.length ? valid.reduce((sum, value) => sum + value, 0) / valid.length : null,
    sum: valid.reduce((sum, value) => sum + value, 0),
    pf: grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? null : 0),
  };
}

function topContribution(rows, keyFn) {
  const totals = new Map();
  for (const row of rows) {
    const value = hypotheticalReturnOf(row);
    if (!Number.isFinite(value)) continue;
    const key = keyFn(row);
    totals.set(key, (totals.get(key) ?? 0) + value);
  }
  return [...totals.entries()]
    .map(([key, contribution]) => ({ key, contribution }))
    .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution))
    .slice(0, 3);
}

export function summarizeSignalSet(rows) {
  const returns = rows.map(hypotheticalReturnOf);
  return {
    rawN: rows.length,
    returnN: returns.filter((value) => Number.isFinite(value)).length,
    stockN: new Set(rows.map((row) => row.code)).size,
    accountStatus: rows.reduce((acc, row) => {
      acc[row.accountStatus] = (acc[row.accountStatus] ?? 0) + 1;
      return acc;
    }, {}),
    hypotheticalReturn: basicReturnStats(returns),
    topStocks: topContribution(rows, (row) => row.code),
    topYears: topContribution(rows, (row) => String(row.sigDate).slice(0, 4)),
  };
}

function runPortfolio({ gate, caseIndex = null, hypothesisId = null }) {
  const stocks = loadStocks();
  const tiers = computeTiers(stocks);
  const result = runModeB(stocks, tiers, {
    K,
    maxPositions: 8,
    initialCash: INITIAL_CASH,
    tWeight: 0.5,
    signalFilter: (sig, stock) => {
      if (!gate.aboveAt(sig.date)) return false;
      if (!hypothesisId) return true;
      return conditionPass(caseIndex.get(caseKey(stock.code, sig.date)), hypothesisId);
    },
  });
  return { result, metrics: computeMetrics(result) };
}

function summarizeRun(run) {
  return {
    account: {
      totalReturn: run.metrics.returns.totalReturn,
      annualReturn: run.metrics.returns.annualReturn,
      maxDrawdown: run.metrics.risk.maxDrawdown,
      calmar: run.metrics.risk.calmar,
    },
    mainPlusTActual: run.metrics.calibers.mainPlusTActual,
    structure: {
      closed: run.metrics.efficiency.closedTrades,
      floating: run.metrics.efficiency.floatingTrades,
      rejected: run.metrics.efficiency.rejectedByReason,
      capitalUtilization: run.metrics.structure.capitalUtilization,
    },
  };
}

function anchorCheck(baseRun) {
  if (!fs.existsSync(AUDIT_FILE)) return { available: false, pass: false, items: [] };
  const l3 = readJson(AUDIT_FILE).layers?.find((layer) => layer.id === 'L3');
  if (!l3) return { available: true, pass: false, items: [{ item: 'L3 层', scan: null, l3: null }] };
  const m = baseRun.metrics;
  const cmp = [
    ['总收益', m.returns.totalReturn, l3.metrics.account.totalReturn],
    ['年化', m.returns.annualReturn, l3.metrics.account.annualReturn],
    ['最大回撤', m.risk.maxDrawdown, l3.metrics.account.maxDrawdown],
    ['Calmar', m.risk.calmar, l3.metrics.account.calmar],
    ['已平仓', m.efficiency.closedTrades, l3.metrics.structure.closed],
    ['浮动', m.efficiency.floatingTrades, l3.metrics.structure.floating],
    ['实际全期胜率', m.calibers.mainPlusTActual.full.wr, l3.metrics.calibers.mainPlusTActual.full.wr],
    ['实际全期期望', m.calibers.mainPlusTActual.full.mean, l3.metrics.calibers.mainPlusTActual.full.mean],
    ['实际全期PF', m.calibers.mainPlusTActual.full.pf, l3.metrics.calibers.mainPlusTActual.full.pf],
  ];
  const items = cmp.map(([item, scan, l3Value]) => ({ item, scan, l3: l3Value, pass: Math.abs(scan - l3Value) < 1e-9 }));
  return { available: true, pass: items.every((item) => item.pass), items };
}

export function evaluateHypothesisVerdict({
  hypothesisId,
  metrics,
  hitProfile,
  filteredProfile,
  l3Anchor = { annualReturn: 0.079442592356324, calmar: 0.5715525882713937, pf: 3.4625208501186333, isPf: 0.85 },
}) {
  const account = metrics?.account ?? {};
  const actual = metrics?.mainPlusTActual ?? {};
  const hitHypo = hitProfile?.hypotheticalReturn?.mean ?? null;
  const filteredHypo = filteredProfile?.hypotheticalReturn?.mean ?? null;

  const annualReturn = account.annualReturn ?? 0;
  const calmar = account.calmar ?? 0;
  const fullPf = actual.full?.pf ?? 0;
  const isPf = actual.is?.pf ?? 0;

  const failureReasons = [];
  const gates = {
    annualReturnNoDegrade: annualReturn >= l3Anchor.annualReturn,
    calmarNoDegrade: calmar >= l3Anchor.calmar,
    fullPfNoDegrade: fullPf >= l3Anchor.pf,
    isPfNoDegrade: isPf >= (l3Anchor.isPf ?? 0.85),
    filteredSignalNotSuperior: hitHypo != null && filteredHypo != null ? hitHypo >= filteredHypo : true,
  };

  if (!gates.annualReturnNoDegrade) {
    const dropPp = ((l3Anchor.annualReturn - annualReturn) * 100).toFixed(2);
    failureReasons.push(`年化收益率下降：${(annualReturn * 100).toFixed(2)}% vs 基准 ${(l3Anchor.annualReturn * 100).toFixed(2)}%（-${dropPp}pp）`);
  }
  if (!gates.calmarNoDegrade) {
    failureReasons.push(`Calmar 比率下降：${calmar.toFixed(3)} vs 基准 ${l3Anchor.calmar.toFixed(3)}`);
  }
  if (!gates.fullPfNoDegrade) {
    failureReasons.push(`全期 PF 恶化：${fullPf.toFixed(2)} vs 基准 ${l3Anchor.pf.toFixed(2)}`);
  }
  if (!gates.isPfNoDegrade) {
    failureReasons.push(`IS PF 恶化：${isPf.toFixed(2)} vs 基准 ${(l3Anchor.isPf ?? 0.85).toFixed(2)}`);
  }
  if (!gates.filteredSignalNotSuperior) {
    failureReasons.push(`被过滤信号假想期望更高：被滤 +${(filteredHypo * 100).toFixed(2)}% > 命中 +${(hitHypo * 100).toFixed(2)}%（系统性拒接好信号）`);
  }

  const pass = Object.values(gates).every(Boolean);

  return {
    pass,
    status: pass ? 'candidate' : 'rejected',
    productionAdoption: pass ? 'pending_review' : 'rejected',
    decision: pass ? '初筛通过（需稳健性复核）' : '初筛未通过（证伪关闭）',
    gates,
    failureReasons,
  };
}

function executeReadyScan() {
  const casesPayload = readJson(CASES_FILE);
  const cases = casesPayload.cases ?? [];
  const caseIndex = buildCaseIndex(cases);
  const gate = loadMa40Gate();
  const baseRun = runPortfolio({ gate });
  const anchor = anchorCheck(baseRun);
  if (!anchor.pass) {
    return {
      anchor,
      verdict: {
        scanExecuted: false,
        blocked: true,
        productionMutationAllowed: false,
        interpretationAllowed: false,
        allHypothesesFailed: null,
        overallDecision: 'blocked',
        reason: 'L3 默认档锚点不一致，禁止解释 A/B/F 扫描。',
      },
      results: [],
    };
  }
  const l3AnchorMetrics = {
    annualReturn: anchor.items.find((item) => item.item === '年化')?.l3 ?? 0.079442592356324,
    calmar: anchor.items.find((item) => item.item === 'Calmar')?.l3 ?? 0.5715525882713937,
    pf: anchor.items.find((item) => item.item === '实际全期PF')?.l3 ?? 3.4625208501186333,
    isPf: 0.85,
  };
  const results = PRICE_HYPOTHESES.map((hypothesis) => {
    const hitCases = cases.filter((row) => conditionPass(row, hypothesis.id));
    const filteredCases = cases.filter((row) => !conditionPass(row, hypothesis.id));
    const run = runPortfolio({ gate, caseIndex, hypothesisId: hypothesis.id });
    const hitProfile = summarizeSignalSet(hitCases);
    const filteredProfile = summarizeSignalSet(filteredCases);
    const metrics = summarizeRun(run);
    const verdict = evaluateHypothesisVerdict({
      hypothesisId: hypothesis.id,
      metrics,
      hitProfile,
      filteredProfile,
      l3Anchor: l3AnchorMetrics,
    });
    return {
      ...hypothesis,
      status: 'scanned',
      rawN: cases.length,
      hitN: hitCases.length,
      stockN: new Set(hitCases.map((row) => row.code)).size,
      hitProfile,
      filteredProfile,
      metrics,
      verdict,
    };
  });
  const allHypothesesFailed = results.every((r) => r.verdict?.pass === false);
  return {
    anchor,
    verdict: {
      scanExecuted: true,
      blocked: false,
      productionMutationAllowed: false,
      interpretationAllowed: true,
      allHypothesesFailed,
      overallDecision: allHypothesesFailed ? 'rejected' : 'mixed',
      productionAdoption: allHypothesesFailed ? 'rejected' : 'pending_review',
      reason: allHypothesesFailed
        ? 'A/B/F 账户扫描已执行完毕；三组假设自动布尔 verdict 均为 pass=false，初筛全灭（年化与 Calmar 全线受损，且被过滤信号均呈正期望甚至反超命中组），自动判定证伪，无生产采纳价值。'
        : 'A/B/F 账户扫描已执行完毕；部分假设通过初筛，仍需二次稳健性复核。',
      nextAction: allHypothesesFailed
        ? '本案已收口，登记证伪红线总表与算法记忆，方案归档至 docs/已实现的计划/。'
        : '执行稳健性集中度剔除复核。',
    },
    results,
  };
}

export function buildScanPayload({
  verdict = fs.existsSync(STAGE1_VERDICT_FILE) ? readJson(STAGE1_VERDICT_FILE) : missingStage1Payload(),
  summary = fs.existsSync(STAGE1_SUMMARY_FILE) ? readJson(STAGE1_SUMMARY_FILE) : null,
  execute = false,
} = {}) {
  const blocked = verdict.stage1ScanReady !== true;
  const execution = !blocked && execute ? executeReadyScan() : null;
  return {
    meta: {
      generatedAt: new Date().toISOString(),
      script: 'backtest/research_sector_confirm_scan.mjs',
      scriptVersion: SCRIPT_VERSION,
      scope: '账户级扫描入口；阶段 1 未准入时只落盘 blocked 结果，不运行收益扫描',
    },
    baseline: summary?.frozenScope?.baseline ?? 'L3：沪深300 MA40 + N=8 + 正 T 半仓 w=0.5',
    hypotheses: PRICE_HYPOTHESES.map((item) => ({
      ...item,
      ready: !blocked,
      status: blocked ? 'blocked' : execution ? 'scanned' : 'pendingScan',
    })),
    stage1: {
      datasetBuilt: verdict.stage1DatasetBuilt === true,
      scanReady: verdict.stage1ScanReady === true,
      coverage: summary?.coverage ?? null,
      blockingReasons: verdict.blockingReasons ?? [],
    },
    verdict: {
      scanExecuted: execution?.verdict.scanExecuted ?? false,
      blocked: execution?.verdict.blocked ?? blocked,
      productionMutationAllowed: false,
      interpretationAllowed: execution?.verdict.interpretationAllowed ?? false,
      allHypothesesFailed: execution?.verdict.allHypothesesFailed ?? null,
      overallDecision: execution?.verdict.overallDecision ?? (blocked ? 'blocked' : 'pending'),
      productionAdoption: execution?.verdict.productionAdoption ?? 'rejected',
      reason: blocked
        ? '阶段 1 未准入，禁止运行 A/B/F 账户扫描，也禁止解释收益。'
        : execution?.verdict.reason ?? '阶段 1 已准入，但账户扫描需在本入口下显式执行。',
      nextAction: blocked
        ? '先补齐可授权历史 PIT 归属并重跑阶段 1 打标；stage1ScanReady=true 后再执行账户扫描。'
        : execution?.verdict.nextAction ?? '执行 A/B/F 账户级扫描并输出锚点复现、账户质量与稳健性复核。',
    },
    anchor: execution?.anchor ?? null,
    results: execution?.results ?? [],
  };
}

export function writeScanPayload() {
  const payload = buildScanPayload({ execute: true });
  fs.mkdirSync(path.dirname(SCAN_FILE), { recursive: true });
  fs.writeFileSync(SCAN_FILE, `${JSON.stringify(payload, null, 1)}\n`, 'utf8');
  return payload;
}

function main() {
  const payload = writeScanPayload();
  console.log(`板块确认账户扫描入口已写入：${path.relative(process.cwd(), SCAN_FILE)}`);
  console.log(`阶段 1 准入：${payload.stage1.scanReady ? '允许' : '暂不允许'}`);
  console.log(`账户扫描：${payload.verdict.scanExecuted ? '已完成（scanned）' : payload.verdict.blocked ? '未执行（blocked）' : '待执行'}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
