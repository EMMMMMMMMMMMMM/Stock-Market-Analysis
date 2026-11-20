/**
 * 轻量量化 + AI 分析闭环 v2.2 - 板块与身位 Tab (SectorTab)
 * 依据 11_上层：展示领涨/中军身位打分及板块共振关系
 */

import React from 'react';
import { Card, Progress, Typography, Space, Alert, Skeleton } from 'antd';
import { ApartmentOutlined, CrownOutlined } from '@ant-design/icons';
import { isEtfCode, type AnalysisSnapshot } from '../../core/quant';

const { Text } = Typography;

export interface SectorTabProps {
  snapshot: AnalysisSnapshot;
  onRetrySector?: () => void;
  sectorResolveStatus?: 'success' | 'source_failed' | 'no_sector' | 'loading';
  sectorResolveError?: string | null;
  sectorConstituentsStatus?: 'success' | 'source_failed' | 'incomplete' | 'empty' | 'loading' | null;
  sectorLoading?: boolean;
}

const RESONANCE_MAP: Record<string, { label: string; color: string; desc: string }> = {
  stock_leads_sector: { label: '个股领跑板块', color: 'volcano', desc: '个股超额收益跑赢板块，进攻主动性极强' },
  sector_drives_stock: { label: '板块带动个股', color: 'blue', desc: '板块整体强势上攻，个股跟随大势贝塔共振' },
  synchronous: { label: '健康同步共振', color: 'green', desc: '双方节奏高度吻合，量价良性匹配' },
  independent: { label: '个股独立走强', color: 'purple', desc: '所属板块偏弱但个股独立走强，谨防孤军深入' },
  divergent: { label: '走势明显背离', color: 'orange', desc: '个股与板块方向脱节或严重背离' },
  not_computable: { label: '不可判断', color: 'default', desc: '缺少对应所属板块基准表现数据，无法进行量化共振判定' },
};

export const SectorTab: React.FC<SectorTabProps> = ({
  snapshot,
  onRetrySector,
  sectorResolveStatus,
  sectorResolveError,
  sectorConstituentsStatus,
  sectorLoading,
}) => {
  const m = snapshot.metrics || {};
  const isEtf = isEtfCode(snapshot.stockCode || (snapshot as any).targetId || '');
  const leaderScore: number | null = typeof m.leaderScore === 'number' ? m.leaderScore : null;
  const centerScore: number | null = typeof m.centerScore === 'number' ? m.centerScore : null;
  const hasAnyScore = leaderScore !== null || centerScore !== null;
  const roleType = (m.roleType as string) || 'unknown';
  const resonance = (m.resonanceState as string) || 'not_computable';
  const resonanceConfig = RESONANCE_MAP[resonance] || RESONANCE_MAP.not_computable;
  const isSectorLoading =
    !isEtf &&
    sectorLoading !== false &&
    (
      sectorLoading === true ||
      sectorResolveStatus === 'loading' ||
      sectorConstituentsStatus === 'loading' ||
      (!sectorResolveStatus && m.sectorResolveStatus === 'loading') ||
      (!sectorConstituentsStatus && (m as any).sectorConstituentsStatus === 'loading') ||
      (!hasAnyScore && Array.isArray(m.roleScoreMissingFields) && m.roleScoreMissingFields.some((f) => f.includes('加载中')))
    );
  const readyFeatures = [
    typeof m.turnoverContributionPct === 'number' ? `全板块成交额占比 ${m.turnoverContributionPct}%` : null,
    typeof m.marketCapPercentile === 'number' ? `板块内市值分位 ${m.marketCapPercentile}%` : null,
    typeof m.sectorReturn5d === 'number' ? `板块5日收益 ${m.sectorReturn5d}%` : null,
    typeof m.sectorRs5d === 'number' ? `板块5日超额 ${m.sectorRs5d}pp` : null,
    typeof m.sectorSync === 'number' ? `同步率 ${m.sectorSync}%` : null,
    typeof m.sectorSyncAlignedDays === 'number' ? `有效对齐 ${m.sectorSyncAlignedDays}/5日` : null,
  ].filter((value): value is string => value !== null);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 板块联动与共振大卡片 */}
      <Card
        title={
          <Space>
            <ApartmentOutlined style={{ color: '#63b3ed' }} />
            <span style={{ color: '#e2e8f0', fontSize: 14 }}>板块联动与共振判定</span>
          </Space>
        }
        style={{ background: '#1a1f2c', borderColor: '#2d3748' }}
      >
        {isSectorLoading ? (
          <div aria-label="板块共振数据加载中">
            <Skeleton active paragraph={{ rows: 2 }} title={false} />
          </div>
        ) : (
          <>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
              <div>
                <Text style={{ color: '#a0aec0', fontSize: 12 }}>共振状态</Text>
                <div style={{ marginTop: 4 }}>
                  <span className="tag tag-accent" style={{ fontSize: 13, padding: '3px 10px' }}>
                    {resonanceConfig.label}
                  </span>
                </div>
              </div>
              {snapshot.sectorCode && (
                <div style={{ textAlign: 'right' }}>
                  <Text style={{ color: '#a0aec0', fontSize: 12 }}>归属主导板块</Text>
                  <div style={{ marginTop: 4 }}>
                    <Text style={{ color: '#63b3ed', fontWeight: 600 }}>
                      {m.sectorName ? `${m.sectorName} (${snapshot.sectorCode})` : snapshot.sectorCode}
                    </Text>
                  </div>
                </div>
              )}
            </div>
            <Alert
              title={resonanceConfig.desc}
              type="info"
              showIcon
              style={{ background: '#141824', borderColor: '#2d3748', color: '#cbd5e0' }}
            />
          </>
        )}
      </Card>

      {/* 身位识别与打分 */}
      <Card
        title={
          <Space>
            <CrownOutlined style={{ color: '#ecc94b' }} />
            <span style={{ color: '#e2e8f0', fontSize: 14 }}>身位识别与承载模型 (Role Score)</span>
          </Space>
        }
        style={{ background: '#1a1f2c', borderColor: '#2d3748' }}
      >
        {isEtf ? (
          <div style={{ padding: '8px 0' }}>
            <Alert
              type="info"
              showIcon
              title="个股身位评分不适用"
              description="ETF 为指数基金标的，跟踪一揽子成分股贝塔，不参与细分行业个股层面的领涨龙头/容量中军身位角逐。"
              style={{ background: '#141824', borderColor: '#2d3748', color: '#cbd5e0', textAlign: 'left' }}
            />
            <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Text style={{ color: '#a0aec0', fontSize: 12 }}>判定建议身位：</Text>
              <span className="tag tag-neutral" style={{ fontSize: 12, padding: '2px 8px' }}>
                指数基金（不适用）
              </span>
            </div>
          </div>
        ) : isSectorLoading ? (
          <div aria-label="板块身位数据加载中"><Skeleton active paragraph={{ rows: 3 }} title={false} /></div>
        ) : !hasAnyScore ? (
          <div style={{ padding: '8px 0' }}>
            {(() => {
              const rawResolveStatus = sectorResolveStatus || (m as any).sectorResolveStatus;
              const resolveStatus = rawResolveStatus === 'loading' ? 'source_failed' : rawResolveStatus;
              const rawConstStatus = sectorConstituentsStatus || (m as any).sectorConstituentsStatus;
              const constStatus = rawConstStatus === 'loading' ? 'incomplete' : rawConstStatus;
              const missing = Array.isArray(m.roleScoreMissingFields) ? m.roleScoreMissingFields : [];

              // 1. 成分数据不完整（已获取部分真实成分但数量不足或缺关键字段挂起评分）
              const isIncomplete =
                constStatus === 'incomplete' ||
                missing.some((f) => f.includes('不完整') || f.includes('数量不足') || f.includes('缺失关键字段'));

              // 2. 明确数据源失败：状态为 source_failed，或成分状态为 source_failed，或缺少字段指出接口/网络/为空/超时等
              const isExplicitSourceFailed =
                !isIncomplete &&
                (resolveStatus === 'source_failed' ||
                  constStatus === 'source_failed' ||
                  missing.some((f) =>
                    f.includes('接口异常') ||
                    f.includes('失败') ||
                    f.includes('数据源') ||
                    f.includes('超时') ||
                    f.includes('网络')
                  ));

              // 3. 明确无行业归属 / 暂无数据：仅当状态为 no_sector / empty，或者缺失字段明确指出确无所属行业 / 无成分股时成立
              const isExplicitNoSector =
                !isIncomplete &&
                !isExplicitSourceFailed &&
                (resolveStatus === 'no_sector' ||
                  constStatus === 'empty' ||
                  (!resolveStatus && !snapshot.sectorCode && missing.some((f) => f.includes('未关联确定所属行业板块') || f.includes('未关联确定行业板块'))) ||
                  missing.some((f) => f.includes('无成分股数据') || f.includes('所属板块无成分股')));

              // 4. 核心红线：严禁普通股票因板块数据未就绪被误报为“未关联行业”！
              // 只要不是明确无行业且无打分，未获取到 sectorCode 均归为数据源失败
              const isSourceError = isExplicitSourceFailed || (!isExplicitNoSector && !isIncomplete && !snapshot.sectorCode);
              const isNoSector = !isSourceError && !isIncomplete && isExplicitNoSector;

              const alertType = isSourceError ? 'error' : isIncomplete ? 'warning' : isNoSector ? 'info' : 'warning';
              const alertTitle = isSourceError
                ? '板块数据源失败'
                : isIncomplete
                ? '板块成分数据不完整（评分已挂起）'
                : isNoSector
                ? '暂无板块身位数据'
                : '身位评分暂不可用';

              const alertDesc = isSourceError
                ? (sectorResolveError || (missing.length > 0 ? missing[0] : '远程行情接口异常或板块数据暂未就绪，请稍后重试。'))
                : isIncomplete
                ? (missing.find((f: string) => f.includes('不完整') || f.includes('数量不足') || f.includes('缺失关键字段')) || '遵循严谨量化规范：板块成分股数据未达声明总数或关键字段缺失时挂起评分，绝不以局部样本或假数据伪造评分。')
                : isNoSector
                ? (constStatus === 'empty' || missing.some((f: string) => f.includes('无成分股数据') || f.includes('所属板块无成分股'))
                    ? '所属板块无成分股数据，无法构建横截面身位打分。'
                    : '当前标的未关联确定行业板块，无法构建横截面身位打分。')
                : missing.some((f: string) => f.includes('不在所属板块成分股') || f.includes('不在板块成分'))
                ? '当前标的未包含在所属板块成分股列表中，无法构建横截面市值分位与成交贡献，身位评分已挂起。'
                : '模型遵循严谨量化规范，未通过固定数值假凑评分。目前已接入真实成分数据，但尚缺少部分横截面与历史时序支撑：';

              return (
                <Alert
                  type={alertType}
                  showIcon
                  title={alertTitle}
                  description={
                    <div>
                      <div>{alertDesc}</div>
                      {missing.length > 0 && (
                        <div style={{ marginTop: 8 }}>
                          <Text style={{ color: '#cbd5e0', fontSize: 12 }}>详细状态/缺项：</Text>
                          <div style={{ marginTop: 4, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            {missing.map((f: string, i: number) => (
                              <span key={i} className={`tag tag-sm ${isSourceError ? 'tag-fail' : 'tag-warn'}`} style={{ margin: 0, fontSize: 11 }}>
                                {f}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                      {isSourceError && onRetrySector && (
                        <div style={{ marginTop: 10 }}>
                          <button
                            className="ghost-btn"
                            style={{
                              padding: '2px 10px',
                              fontSize: 12,
                              color: '#63b3ed',
                              border: '1px solid #4a5568',
                              background: 'transparent',
                              borderRadius: 4,
                              cursor: 'pointer',
                            }}
                            onClick={() => onRetrySector()}
                            aria-label="重试板块数据"
                          >
                            重试板块数据
                          </button>
                        </div>
                      )}
                    </div>
                  }
                  style={{ background: '#141824', borderColor: '#2d3748', color: '#cbd5e0', textAlign: 'left' }}
                />
              );
            })()}
            <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Text style={{ color: '#a0aec0', fontSize: 12 }}>判定建议身位：</Text>
              <span className="tag tag-neutral" style={{ fontSize: 12, padding: '2px 8px' }}>
                数据不足（暂不评分）
              </span>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {/* 领涨龙头 (Leader) */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                <Text style={{ color: '#e2e8f0' }}>领涨龙头评分 (Leader)</Text>
                {leaderScore !== null ? (
                  <Text style={{ color: '#e2e8f0', fontWeight: 600 }}>{leaderScore} / 100</Text>
                ) : (
                  <Text style={{ color: '#a0aec0', fontSize: 12 }}>待跨日历史排名时序就绪</Text>
                )}
              </div>
              {leaderScore !== null ? (
                <Progress
                  percent={leaderScore}
                  strokeColor={{ '0%': '#f56565', '100%': '#ed8936' }}
                  showInfo={false}
                />
              ) : (
                <div style={{ height: 8, background: '#2d3748', borderRadius: 100 }} />
              )}
              <Text style={{ color: '#718096', fontSize: 11 }}>超额RS、连贯性、新高突破与涨停连板综合加权</Text>
            </div>

            {/* 中军核心 (Center) */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                <Text style={{ color: '#e2e8f0' }}>中军核心评分 (Center)</Text>
                {centerScore !== null ? (
                  <Text style={{ color: '#e2e8f0', fontWeight: 600 }}>{centerScore} / 100</Text>
                ) : (
                  <Text style={{ color: '#a0aec0', fontSize: 12 }}>数据不足不可计算</Text>
                )}
              </div>
              {centerScore !== null ? (
                <Progress
                  percent={centerScore}
                  strokeColor={{ '0%': '#3182ce', '100%': '#63b3ed' }}
                  showInfo={false}
                />
              ) : (
                <div style={{ height: 8, background: '#2d3748', borderRadius: 100 }} />
              )}
              <Text style={{ color: '#718096', fontSize: 11 }}>
                大市值体量、成交额沉淀、趋势稳定性与板块同步率
                {typeof m.sectorSync === 'number' && ` · 同步率 ${m.sectorSync}%${typeof m.sectorSyncAlignedDays === 'number' && m.sectorSyncAlignedDays < 5 ? `(${m.sectorSyncAlignedDays}/5日对齐)` : ''}`}
              </Text>
            </div>

            {/* 缺项提示（若有） */}
            {Array.isArray(m.roleScoreMissingFields) && m.roleScoreMissingFields.length > 0 && (
              <div style={{ padding: '6px 10px', background: '#141824', borderRadius: 4 }}>
                <Text style={{ color: '#718096', fontSize: 11 }}>
                  💡 待补齐数据源：{m.roleScoreMissingFields.join('、')}
                </Text>
              </div>
            )}

            <div style={{ marginTop: 4, padding: 10, background: '#141824', borderRadius: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <Text style={{ color: '#a0aec0', fontSize: 12 }}>判定建议身位：</Text>
                <span
                  className={`tag ${
                    roleType === 'leader'
                      ? 'tag-fail'
                      : roleType === 'center'
                      ? 'tag-accent'
                      : roleType === 'independent'
                      ? 'tag-warn'
                      : roleType === 'follower'
                      ? 'tag-pass'
                      : 'tag-neutral'
                  }`}
                  style={{ fontSize: 12, padding: '2px 8px' }}
                >
                  {roleType === 'leader'
                    ? '领涨标杆 (Leader)'
                    : roleType === 'center'
                    ? '大容量中军 (Center)'
                    : roleType === 'independent'
                    ? '独立走强 (Independent)'
                    : roleType === 'follower'
                    ? '跟随梯队 (Follower)'
                    : '常规观察态'}
                </span>
              </div>
              <div style={{ marginTop: 6, fontSize: 12, color: '#718096' }}>
                {leaderScore !== null && leaderScore >= 70
                  ? '该股具备显著进攻爆发力，超额收益与连贯性突出，处于领涨龙头序列。'
                  : centerScore !== null && centerScore >= 70
                  ? '该股具备较强承载体量与趋势稳定性，成交活跃且与板块主升协同，属中军核心定位。'
                  : '目前量价与超额收益处于震荡蓄势或梯队跟随阶段，建议关注能否放量突破激活龙头属性。'}
              </div>
            </div>
          </div>
        )}
        {!isEtf && !isSectorLoading && readyFeatures.length > 0 && (
          <div style={{ marginTop: 12, padding: 10, background: '#141824', borderRadius: 6 }}>
            <Text style={{ color: '#a0aec0', fontSize: 12 }}>已就绪真实特征：{readyFeatures.join(' · ')}</Text>
          </div>
        )}
      </Card>
    </div>
  );
};
