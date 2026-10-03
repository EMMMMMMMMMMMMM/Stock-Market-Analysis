import type { AnalysisSnapshot } from './types';

/** 诊断内容的确定性去重键，排除每次生成的标识与时间，保留真实数据和质量变化。 */
export function analysisSnapshotContentKey(snapshot: AnalysisSnapshot): string {
  return JSON.stringify({
    targetId: snapshot.targetId,
    targetType: snapshot.targetType,
    sectorCode: snapshot.sectorCode,
    tradeDate: snapshot.tradeDate,
    session: snapshot.session,
    schemaVersion: snapshot.schemaVersion,
    ruleVersion: snapshot.ruleVersion,
    trigger: snapshot.trigger,
    dataAsOf: snapshot.dataAsOf,
    triggerPrice: snapshot.triggerPrice,
    triggerPriceType: snapshot.triggerPriceType,
    stage: snapshot.stage,
    signals: snapshot.signals,
    metrics: snapshot.metrics,
    keywords: snapshot.keywords,
    dataQuality: snapshot.dataQuality,
  });
}
