/** 独立浏览器测试入口，只装配真实组件，不进入生产路由和数据服务。 */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ConfigProvider, theme } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { AIAnalysisDrawer } from '../../app/src/components/aiAnalysis/AIAnalysisDrawer';
import { baseMetrics, createSnapshot } from '../../app/src/components/aiAnalysis/__tests__/questionsFixture';
import type { AnalysisSnapshot, AIAnalysisRequest, DailyBar } from '../../app/src/core/quant';
import { retryBars } from './questions-data.mjs';

type Scenario = 'known-close' | 'known-intraday' | 'cross-close' | 'cross-intraday' | 'valid-close' | 'valid-intraday' | 'unknown' | 'loading' | 'error';
type VolumeOverrides = { volumeRatio5dClose: number | null; volumeRatioIntraday: number | null };
const request: AIAnalysisRequest = {
  trigger: 'stock', sourcePage: 'stock_detail', targetType: 'stock', targetId: '600519',
  analysisMode: 'realtime', parentContext: { sectorCode: 'BK0475', sectorName: '受控板块' },
};

function buildSnapshot(scenario: Scenario, version: number, volumes?: VolumeOverrides): AnalysisSnapshot {
  const session = scenario.endsWith('intraday') ? 'intraday' : 'close';
  return createSnapshot({
    snapshotId: `fixture_${scenario}_${version}`,
    session,
    stage: scenario === 'unknown' ? 'unknown' : 'strengthening',
    metrics: {
      ...baseMetrics, resonanceState: 'synchronous', sectorReturn5d: 3, sectorRs5d: 2,
      volumeRatioSource: session === 'intraday' ? 'intraday' : 'close',
      volumeRatio5dClose: scenario === 'cross-intraday' ? 2.2 : scenario === 'valid-close' ? 1.35 : null,
      volumeRatioIntraday: scenario === 'cross-close' ? 1.8 : scenario === 'valid-intraday' ? 1.35 : null,
      ...volumes,
    },
  });
}

function Fixture() {
  const [state, setState] = useState<{ scenario: Scenario; version: number; volumes?: VolumeOverrides }>({ scenario: 'known-close', version: 0 });
  const refreshVolumes = React.useRef<VolumeOverrides | undefined>(undefined);
  const [bars] = useState<DailyBar[]>([]);
  const isLive = state.scenario === 'loading' || state.scenario === 'error';
  const snapshot = React.useMemo(() => isLive ? null : buildSnapshot(state.scenario, state.version, state.volumes), [state, isLive]);

  // 只有测试入口提供控制接口；生产组件不增加测试专用属性或状态。
  (window as any).t001Fixture = {
    setScenario(scenario: Scenario) {
      bars.splice(0);
      setState({ scenario, version: state.version + 1 });
    },
    prepareRetry() { bars.splice(0, bars.length, ...retryBars); },
    setVolumeRatios(volumes: VolumeOverrides) {
      setState(current => ({ ...current, volumes, version: current.version + 1 }));
    },
    prepareRefresh(volumes: VolumeOverrides) { refreshVolumes.current = volumes; },
  };

  return <ConfigProvider theme={{ algorithm: theme.darkAlgorithm }}>
    <MemoryRouter>
      <h1>诊断组件隔离验收：{state.scenario}</h1>
      <AIAnalysisDrawer
        key={state.scenario}
        open request={isLive ? { ...request, parentContext: undefined } : request}
        onClose={() => {}} targetName="贵州茅台" currentPrice={1650}
        dailyBars={bars} dailyState={state.scenario === 'loading' ? 'loading' : 'ok'}
        sectorState="ok" sectorResolveStatus="success" industryName="受控板块"
        preloadedSnapshot={snapshot} refreshKey={state.version}
        onRefreshDiagnostic={() => {
          const volumes = refreshVolumes.current;
          refreshVolumes.current = undefined;
          setState(current => ({ ...current, volumes: volumes ?? current.volumes, version: current.version + 1 }));
          return true;
        }}
      />
    </MemoryRouter>
  </ConfigProvider>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
