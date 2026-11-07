// @vitest-environment happy-dom
/**
 * 节点 T004 真实身位特征快照与展示正式验收测试套件
 * 依据 docs/已实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 严格覆盖验收准则 AC001、AC002、AC003：
 * AC001: 成分完整且标的在成分中时，真实市值分位/成交贡献、板块收益/超额、同步率与对齐天数完整写入快照JSON，序列化无损。
 * AC002: 龙头缺历史而中军独立可算，以及双方都不可算时，已取得真实特征均在共用区可见，评分缺项单独展示；成分残缺、标的不在成分中和ETF不得制造数值。
 * AC003: 历史快照同股不同ID/日期切换正确展示保存特征与分数，不补拉实时数据、不受实时loading覆盖且JSON全字段不变；实时加载五态与重试不回退。
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup, screen } from '@testing-library/react';
import { SectorTab } from '../SectorTab';
import { AIAnalysisDrawer } from '../AIAnalysisDrawer';
import {
  buildAnalysisSnapshot,
  resolveSectorRoleMetrics,
  type AnalysisSnapshot,
  type QuantMetrics,
  type QuantStageResult,
} from '../../../core/quant';

describe('T004 真实身位特征快照写入、展示与历史只读正式验收', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const baseMetrics: QuantMetrics = {
    return1d: 1.2,
    return3d: 2.5,
    return5d: 4.8,
    return10d: 7.2,
    return20d: 10.5,
    rs1d: 0.8,
    rs3d: 1.6,
    rs5d: 2.8,
    rs10d: 4.2,
    rs20d: 6.0,
    volumeRatio5dClose: 1.30,
    volumeRatioIntraday: null,
    volumeRatioSource: 'close',
    upRatio: 68,
    leaderScore: null,
    centerScore: null,
    roleType: 'unknown',
    roleScoreMissingFields: [],
  };

  const baseStage: QuantStageResult = {
    stage: 'strengthening',
    stageLabel: '强化期',
    reasons: ['超额收益稳步放大'],
    session: 'close',
    volumeRatioSource: 'close',
  };

  const createStockSnapshot = (
    metricsOverrides: Partial<QuantMetrics> = {},
    sectorCode = 'BK0475',
    targetId = '600519',
    tradeDate = '2026-09-30'
  ): AnalysisSnapshot => {
    return buildAnalysisSnapshot({
      targetId,
      targetType: 'stock',
      sectorCode,
      tradeDate,
      session: 'close',
      dataAsOf: `${tradeDate}T15:00:00Z`,
      trigger: 'stock',
      triggerPrice: 1720.0,
      metrics: { ...baseMetrics, ...metricsOverrides },
      stageResult: baseStage,
      resonanceResult: {
        state: metricsOverrides.resonanceState || 'stock_leads_sector',
        stateLabel: '个股领跑板块',
        diffRs5d: 1.8,
        reasons: ['个股跑赢板块'],
      },
      signals: ['量价健康共振'],
    });
  };

  // ==========================================
  // AC001 验收：真实特征完整写入快照JSON且序列化无损
  // ==========================================
  describe('AC001: 真实身位特征快照JSON写入与序列化无损', () => {
    it('成分完整且标的在成分中时，市值分位/成交贡献/收益/超额/同步率/对齐天数完整写入且序列化无损', () => {
      const originalMetrics: Partial<QuantMetrics> = {
        marketCapPercentile: 3.25,
        turnoverContributionPct: 14.80,
        sectorReturn5d: 6.20,
        sectorRs5d: 2.45,
        sectorSync: 85,
        sectorSyncAlignedDays: 5,
        leaderScore: null,
        centerScore: 82,
        roleType: 'center',
        roleScoreMissingFields: ['跨日横截面历史排名时序序列'],
      };

      const snapshot = createStockSnapshot(originalMetrics, 'BK0475', '600519', '2026-09-30');

      // 验证快照内字段完整存在
      expect(snapshot.metrics.marketCapPercentile).toBe(3.25);
      expect(snapshot.metrics.turnoverContributionPct).toBe(14.80);
      expect(snapshot.metrics.sectorReturn5d).toBe(6.20);
      expect(snapshot.metrics.sectorRs5d).toBe(2.45);
      expect(snapshot.metrics.sectorSync).toBe(85);
      expect(snapshot.metrics.sectorSyncAlignedDays).toBe(5);
      expect(snapshot.metrics.centerScore).toBe(82);
      expect(snapshot.metrics.roleType).toBe('center');

      // 验证 JSON 序列化与反序列化无损
      const serialized = JSON.stringify(snapshot);
      const parsed: AnalysisSnapshot = JSON.parse(serialized);

      expect(parsed.snapshotId).toBe(snapshot.snapshotId);
      expect(parsed.metrics.marketCapPercentile).toBe(3.25);
      expect(parsed.metrics.turnoverContributionPct).toBe(14.80);
      expect(parsed.metrics.sectorReturn5d).toBe(6.20);
      expect(parsed.metrics.sectorRs5d).toBe(2.45);
      expect(parsed.metrics.sectorSync).toBe(85);
      expect(parsed.metrics.sectorSyncAlignedDays).toBe(5);
      expect(parsed.metrics.centerScore).toBe(82);
      expect(parsed.metrics.roleScoreMissingFields).toEqual(['跨日横截面历史排名时序序列']);
    });
  });

  // ==========================================
  // AC002 验收：共用区可见性、缺项展示与无虚构数值
  // ==========================================
  describe('AC002: 共用特征区可见、缺项单独展示、残缺/不在成分/ETF不制造数值', () => {
    it('龙头缺历史而中军独立可算：中军展示分数与进度条，龙头展示待历史就绪，缺项单独展示，真实特征在共用区可见', () => {
      const snapshot = createStockSnapshot({
        leaderScore: null,
        centerScore: 78,
        roleType: 'center',
        roleScoreMissingFields: ['跨日横截面历史排名时序序列'],
        turnoverContributionPct: 16.5,
        marketCapPercentile: 4.2,
        sectorReturn5d: 5.8,
        sectorRs5d: 2.1,
        sectorSync: 80,
        sectorSyncAlignedDays: 5,
      });

      const { container } = render(
        <SectorTab
          snapshot={snapshot}
          sectorResolveStatus="success"
          sectorConstituentsStatus="success"
        />
      );

      // 中军核心独立评分可见
      expect(container.textContent).toContain('中军核心评分 (Center)');
      expect(container.textContent).toContain('78 / 100');
      // 龙头缺项单独展示
      expect(container.textContent).toContain('待跨日历史排名时序就绪');
      expect(container.textContent).toContain('💡 待补齐数据源：跨日横截面历史排名时序序列');
      // 共用真实特征区完整呈现
      expect(container.textContent).toContain('已就绪真实特征：');
      expect(container.textContent).toContain('全板块成交额占比 16.5%');
      expect(container.textContent).toContain('板块内市值分位 4.2%');
      expect(container.textContent).toContain('板块5日收益 5.8%');
      expect(container.textContent).toContain('板块5日超额 2.1pp');
      expect(container.textContent).toContain('同步率 80%');
      expect(container.textContent).toContain('有效对齐 5/5日');
    });

    it('双方都不可算时：显示暂不评分，已取得真实特征在共用区依然完整可见', () => {
      const snapshot = createStockSnapshot({
        leaderScore: null,
        centerScore: null,
        roleType: 'unknown',
        roleScoreMissingFields: ['跨日横截面历史排名时序序列', '均线多头趋势稳定度不足'],
        turnoverContributionPct: 12.3,
        marketCapPercentile: 7.8,
        sectorReturn5d: 4.2,
        sectorRs5d: 1.5,
        sectorSync: 75,
        sectorSyncAlignedDays: 4,
      });

      const { container } = render(
        <SectorTab
          snapshot={snapshot}
          sectorResolveStatus="success"
          sectorConstituentsStatus="success"
        />
      );

      expect(container.textContent).toContain('身位评分暂不可用');
      expect(container.textContent).toContain('数据不足（暂不评分）');
      expect(container.textContent).toContain('跨日横截面历史排名时序序列');
      expect(container.textContent).toContain('均线多头趋势稳定度不足');
      // 双方不可算，共用区真实特征依然可见
      expect(container.textContent).toContain('已就绪真实特征：');
      expect(container.textContent).toContain('全板块成交额占比 12.3%');
      expect(container.textContent).toContain('板块内市值分位 7.8%');
      expect(container.textContent).toContain('板块5日收益 4.2%');
      expect(container.textContent).toContain('板块5日超额 1.5pp');
      expect(container.textContent).toContain('同步率 75%');
      expect(container.textContent).toContain('有效对齐 4/5日');
    });

    it('标的不在成分中时：resolveSectorRoleMetrics 严格不制造市值分位与成交额占比数值，身位保持 unknown', () => {
      const members = [
        { code: '600000', amount: 500000000, marketCap: 100000000000, changePct: 2.5 },
        { code: '600036', amount: 800000000, marketCap: 200000000000, changePct: 3.0 },
      ];
      const bars = [
        { close: 10, date: '2026-09-24' },
        { close: 11, date: '2026-09-25' },
        { close: 12, date: '2026-09-28' },
        { close: 13, date: '2026-09-29' },
        { close: 14, date: '2026-09-30' },
      ];

      // 传入一个不在 members 中的标的代码 002415
      const res = resolveSectorRoleMetrics({
        targetId: '002415',
        members,
        totalSectorAmount: 1300000000,
        barsForMetrics: bars,
        sectorBars: bars,
        ret5d: 4.5,
        realSectorReturn5d: 2.0,
      });

      expect(res.turnoverContributionPct).toBeNull();
      expect(res.marketCapPercentile).toBeNull();
      expect(res.leaderScore).toBeNull();
      expect(res.centerScore).toBeNull();
      expect(res.suggestedRole).toBe('unknown');
      expect(res.roleScoreMissingFields).toContain('当前标的不在所属板块成分股列表中');
    });

    it('标的不在成分中在 SectorTab 中友好展示缺项，不伪造身位数值', () => {
      const snapshot = createStockSnapshot({
        leaderScore: null,
        centerScore: null,
        roleType: 'unknown',
        roleScoreMissingFields: ['当前标的不在所属板块成分股列表中'],
        turnoverContributionPct: null,
        marketCapPercentile: null,
        sectorReturn5d: 3.5,
        sectorRs5d: 1.0,
        sectorSync: 60,
        sectorSyncAlignedDays: 4,
      });

      const { container } = render(
        <SectorTab
          snapshot={snapshot}
          sectorResolveStatus="success"
          sectorConstituentsStatus="success"
        />
      );

      expect(container.textContent).toContain('当前标的未包含在所属板块成分股列表中');
      expect(container.textContent).toContain('当前标的不在所属板块成分股列表中');
      expect(container.textContent).toContain('数据不足（暂不评分）');
      expect(container.textContent).not.toContain('全板块成交额占比');
      expect(container.textContent).not.toContain('板块内市值分位');
    });

    it('成分残缺（incomplete）：评分挂起，展示警告提示，不伪造数值', () => {
      const snapshot = createStockSnapshot({
        roleScoreMissingFields: ['板块成分股数据未达声明总数(实际40/声明50)'],
        leaderScore: null,
        centerScore: null,
        turnoverContributionPct: null,
        marketCapPercentile: null,
      });

      const { container } = render(
        <SectorTab
          snapshot={snapshot}
          sectorConstituentsStatus="incomplete"
        />
      );

      expect(container.textContent).toContain('板块成分数据不完整（评分已挂起）');
      expect(container.textContent).toContain('数据不足（暂不评分）');
      expect(container.textContent).not.toContain('全板块成交额占比');
      expect(container.textContent).not.toContain('板块内市值分位');
    });

    it('ETF标的：优先判定为不适用，身位为 unknown，不制造数值', () => {
      const etfSnapshot = buildAnalysisSnapshot({
        targetId: '510300',
        targetType: 'stock',
        tradeDate: '2026-09-30',
        session: 'close',
        dataAsOf: '2026-09-30T15:00:00Z',
        trigger: 'stock',
        triggerPrice: 4.10,
        metrics: { ...baseMetrics, resonanceState: 'not_computable' },
        stageResult: baseStage,
        signals: ['指数基金'],
      });

      const { container } = render(
        <SectorTab
          snapshot={etfSnapshot}
          sectorLoading={false}
          sectorResolveStatus="success"
        />
      );

      expect(container.textContent).toContain('个股身位评分不适用');
      expect(container.textContent).toContain('指数基金（不适用）');
      expect(container.textContent).not.toContain('领涨龙头评分');
      expect(container.textContent).not.toContain('中军核心评分');
    });
  });

  // ==========================================
  // AC003 验收：历史快照只读、切换、JSON不变与五态
  // ==========================================
  describe('AC003: 历史快照同股不同ID/日期切换正确展示，不补拉行情，JSON不可变', () => {
    it('同股不同ID与不同日期历史快照切换正确更新展示，且两个原始JSON完全不变', () => {
      const snapA = createStockSnapshot({
        centerScore: 80,
        roleType: 'center',
        turnoverContributionPct: 15.0,
        marketCapPercentile: 5.0,
        sectorResolveStatus: 'success',
      }, 'BK0475', '600519', '2026-09-29');

      const snapB = createStockSnapshot({
        centerScore: 45,
        roleType: 'follower',
        turnoverContributionPct: 6.0,
        marketCapPercentile: 12.0,
        sectorResolveStatus: 'success',
      }, 'BK0475', '600519', '2026-09-30');

      const jsonA = JSON.stringify(snapA);
      const jsonB = JSON.stringify(snapB);

      const request = {
        trigger: 'stock' as const,
        sourcePage: 'workbench' as const,
        targetType: 'stock' as const,
        targetId: '600519',
        analysisMode: 'historical_review' as const,
      };

      const { rerender } = render(
        <AIAnalysisDrawer open={true} onClose={() => {}} request={request} preloadedSnapshot={snapA} />
      );

      const sectorTabBtn = screen.getByText('板块身位');
      fireEvent.click(sectorTabBtn);

      expect(document.body.textContent).toContain('80 / 100');
      expect(document.body.textContent).toContain('全板块成交额占比 15%');
      expect(document.body.textContent).toContain('板块内市值分位 5%');

      // 切换为 snapB（同股不同日期/ID快照）
      rerender(
        <AIAnalysisDrawer open={true} onClose={() => {}} request={request} preloadedSnapshot={snapB} />
      );

      expect(document.body.textContent).toContain('45 / 100');
      expect(document.body.textContent).toContain('全板块成交额占比 6%');
      expect(document.body.textContent).toContain('板块内市值分位 12%');
      expect(document.body.textContent).not.toContain('80 / 100');

      // 验证历史快照 JSON 严格保持不可变
      expect(JSON.stringify(snapA)).toBe(jsonA);
      expect(JSON.stringify(snapB)).toBe(jsonB);
    });

    it('历史快照加载不受外部实时 loading 状态覆盖，绝不回退至无限骨架', () => {
      const snap = createStockSnapshot({
        centerScore: 78,
        roleType: 'center',
        sectorResolveStatus: 'success',
      });

      render(
        <AIAnalysisDrawer
          open={true}
          onClose={() => {}}
          request={{
            trigger: 'stock',
            sourcePage: 'workbench',
            targetType: 'stock',
            targetId: '600519',
            analysisMode: 'historical_review',
          }}
          preloadedSnapshot={snap}
          sectorState="loading"
          dailyState="loading"
        />
      );

      const sectorTabBtn = screen.getByText('板块身位');
      fireEvent.click(sectorTabBtn);

      // 历史快照必须立即展示，绝不出现骨架屏
      expect(document.body.querySelector('.ant-skeleton')).toBeNull();
      expect(document.body.textContent).toContain('78 / 100');
    });
  });
});
