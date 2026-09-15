/**
 * 筹码松动 effectiveN 调用点骨架（5D-4）。
 *
 * 只复用 csi500Research.mjs 的股票×年份双向 Bayesian 簇重采样，不复制算法；
 * 5D-4 仅冻结调用契约和阻塞状态，不提前运行 7C-3，也不写伪 effectiveN。
 */
import path from 'node:path';
import { twoWayClusterMean } from './csi500Research.mjs';
import { writePrettyJson, MAX_JSON_BYTES } from './chipScreen.mjs';

export const EFFECTIVE_N_FILE = 'effective_n_plan.json';
export const CLUSTER_CONFIG = Object.freeze({ reps: 1000, seed: 500 });

export const EFFECTIVE_N_ENDPOINTS = Object.freeze([
  {
    id: 'pairedRet20',
    differenceField: 'retDiff20',
    definition: '事件未来20日收益 - 配对对照日未来20日收益',
    adverseWhen: 'retDiff20 < 0',
  },
  {
    id: 'pairedDd20',
    differenceField: 'ddDiff20',
    definition: '事件未来20日最大回撤 - 配对对照日未来20日最大回撤',
    adverseWhen: 'ddDiff20 < 0',
  },
]);

export const EFFECTIVE_N_SCOPES = Object.freeze({
  total: 'warning/confirmed 合并事件全池',
  datasets: ['csi500Pit', 'techSector', 'bankSector', 'retailSector'],
  sectors: '沿用 by_sector.json 的子行业/一级行业标签；标签缺失单列 unmapped',
  splits: ['development', 'validation', 'recentEvaluation'],
  enso: 'ENSO 另需 eventId 事件簇；不得仅用股票×年份结果冒充独立事件功效',
});

/**
 * 7C-3 的真实调用入口：校验 code/asOf/端点值后调用权威 twoWayClusterMean。
 * 空数组返回权威函数的零样本结构；非空但缺键时直接阻塞，禁止静默少算。
 */
export function estimateEndpoint(rows, differenceField, config = CLUSTER_CONFIG) {
  if (!Array.isArray(rows)) throw new Error('effectiveN 输入必须为数组');
  if (!EFFECTIVE_N_ENDPOINTS.some((e) => e.differenceField === differenceField)) {
    throw new Error(`未登记的 effectiveN 端点：${differenceField}`);
  }
  for (const [i, row] of rows.entries()) {
    if (!/^\d{6}$/.test(row?.code ?? '')) throw new Error(`effectiveN 第 ${i} 行缺少合法 code`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row?.asOf ?? '')) throw new Error(`effectiveN 第 ${i} 行缺少合法 asOf`);
    if (!Number.isFinite(row?.[differenceField])) throw new Error(`effectiveN 第 ${i} 行 ${differenceField} 非有限数`);
  }
  const difference = twoWayClusterMean(rows, (row) => row[differenceField], config.reps, config.seed);
  const adverse = twoWayClusterMean(rows, (row) => row[differenceField] < 0 ? 1 : 0, config.reps, config.seed);
  return {
    meanDifference: difference.mean,
    differenceCi95: difference.ci95,
    adverseRate: adverse.mean,
    adverseRateCi95: adverse.ci95,
    effectiveN: adverse.effectiveN,
    stockN: adverse.stockN,
    yearN: adverse.yearN,
    method: adverse.method,
    effectiveNBasis: `${differenceField}<0 的二元不利方向率；连续差值只用于方向与区间，不套用二项方差`,
  };
}

/** 两个主端点分别估计；分组 effectiveN 取两端点较小值，避免择优报告。 */
export function estimatePrimaryPair(rows, config = CLUSTER_CONFIG) {
  const byEndpoint = Object.fromEntries(EFFECTIVE_N_ENDPOINTS.map(
    (endpoint) => [endpoint.id, estimateEndpoint(rows, endpoint.differenceField, config)],
  ));
  return {
    byEndpoint,
    effectiveN: Math.min(...Object.values(byEndpoint).map((v) => v.effectiveN)),
    aggregation: 'pairedRet20 与 pairedDd20 的 effectiveN 取较小值（保守口径，不按结果择优）',
  };
}

function callMatrix() {
  return [
    { scope: 'total', split: null, sector: null },
    ...EFFECTIVE_N_SCOPES.datasets.map((dataset) => ({ scope: 'dataset', dataset, split: null, sector: null })),
    { scope: 'sector', source: 'by_sector.json', split: null, sector: '逐标签展开' },
    ...EFFECTIVE_N_SCOPES.splits.map((split) => ({ scope: 'total', split, sector: null })),
    ...EFFECTIVE_N_SCOPES.splits.flatMap((split) => EFFECTIVE_N_SCOPES.datasets.map(
      (dataset) => ({ scope: 'dataset', dataset, split, sector: null }),
    )),
  ];
}

/** 5D-4 骨架落盘：数值恒为 null，直到 7A-3 配对行就绪并由 7C-3 显式运行。 */
export function writeEffectiveNPlan(outDir, metaParams) {
  const payload = {
    meta: {
      description: '筹码松动 effectiveN 调用点骨架（5D-4）：复用中证500权威股票×年份双向 Bayesian 簇重采样；冻结主端点、分组矩阵、输入契约与阻塞提示，不提前运行 7C-3',
      scriptVersion: metaParams.scriptVersion,
      algorithmVersion: metaParams.algorithmVersion,
      generatedAt: new Date().toISOString(),
      implementation: 'backtest/csi500Research.mjs::twoWayClusterMean（直接 import，零复制）',
      clusterConfig: CLUSTER_CONFIG,
      endpoints: EFFECTIVE_N_ENDPOINTS,
      scopes: EFFECTIVE_N_SCOPES,
      sampleFilter: "maxRawState in {'warning','confirmed'} 且事件与对照均有完整未来20日窗口；同一事件只以 detectedAt/asOf 计一次",
      inputContract: ['code', 'asOf', 'dataset', 'sector', 'split', 'retDiff20', 'ddDiff20'],
      groupingPolicy: '全池、四数据池、by_sector 子行业/一级行业及三段分别调用；每组同时保留两个端点的 meanDifference/differenceCi95/adverseRate/adverseRateCi95/effectiveN/stockN/yearN/method',
      aggregationPolicy: '每端点连续配对差值保留 meanDifference/differenceCi95；effectiveN 由“差值<0”的二元不利方向率及其 95% 区间半宽折算，避免连续收益均值落在 0~1 时误套二项方差；分组 effectiveN 取两端点较小值，不把估计值写成精确独立样本数',
      interpretation: { lt30: '仅案例', from30to99: '探索画像', from100to299: '方向初筛', from300to779: '仅筛查较大效应', gte780: '具备约10pp差异的基础功效，仍须稳健性检查' },
      noVerdict: true,
      maxFileSizeBytes: MAX_JSON_BYTES,
      csvAllowed: false,
    },
    state: 'blocked-awaiting-paired-controls',
    callable: true,
    computed: false,
    effectiveN: null,
    byEndpoint: Object.fromEntries(EFFECTIVE_N_ENDPOINTS.map((e) => [e.id, { meanDifference: null, differenceCi95: [null, null], adverseRate: null, adverseRateCi95: [null, null], effectiveN: null }])),
    callMatrix: callMatrix(),
    blockers: [
      { dependency: '7A-3', reason: '预注册对照日匹配尚未运行，retDiff20/ddDiff20 配对行不存在' },
      { dependency: '7A-2', reason: '事件级未来20日明细分册尚未物化；5C-3 目前只有汇总统计' },
      { dependency: '7C-3', reason: '簇区间实际运行尚未授权；本任务只建设调用点骨架' },
      { dependency: '9C-4', reason: 'ENSO eventId 切片尚未取样；完成后须追加事件簇重采样，不能只用股票×年份' },
    ],
    unblockWhen: '7A-2/7A-3 生成逐事件配对明细后，由 7C-3 按 callMatrix 调用 estimatePrimaryPair；任一必需字段缺失或非有限数即抛错，不允许填 0 或沿用 rawN',
  };
  const file = path.join(outDir, EFFECTIVE_N_FILE);
  const bytes = writePrettyJson(file, payload);
  return { file, bytes, state: payload.state, callable: payload.callable, computed: payload.computed, blockerN: payload.blockers.length, callN: payload.callMatrix.length };
}
