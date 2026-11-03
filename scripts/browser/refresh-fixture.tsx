/**
 * T002 刷新结束与诊断版本控制独立浏览器测试 Entry Fixture
 * 依据 T002 AC001～AC004 要求：
 * 装配真实 AIAnalysisDrawer 与 useCloseScanSync Hook
 * 仅用于受控浏览器端到端验证，不写入生产 SQLite 数据库或真实行情服务。
 */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ConfigProvider, theme } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { AIAnalysisDrawer } from '../../app/src/components/aiAnalysis/AIAnalysisDrawer';
import { useCloseScanSync, type RefreshDiagnosticResult } from '../../app/src/hooks/useCloseScanSync';
import type { DailyBar, AIAnalysisRequest } from '../../app/src/core/quant';
import { retryBars } from './questions-data.mjs';

// 受控时钟：默认固定在 2026-09-30 15:30:00（已确认收盘时段）
const OriginalDate = window.Date;
let mockedTime: number | null = new OriginalDate('2026-09-30T15:30:00+08:00').getTime();

class MockDate extends OriginalDate {
  constructor(...args: any[]) {
    if (args.length === 0 && mockedTime !== null) {
      super(mockedTime);
    } else {
      super(...(args as [any]));
    }
  }
  static now() {
    return mockedTime !== null ? mockedTime : OriginalDate.now();
  }
}
window.Date = MockDate as any;

export type T002Scenario =
  | 'unchanged-fingerprint'
  | 'updated-fingerprint'
  | 'lagging-response'
  | 'empty-daily-bars'
  | 'network-error'
  | 'concurrent-clicks'
  | 'switch-stock'
  | 'drawer-close';

// 完整的 35 根合法日K行情，末根交易日严格等于受控收盘日期 2026-09-30
const baseBars: DailyBar[] = retryBars;

function RefreshFixture() {
  const [scenario, setScenario] = useState<T002Scenario>('unchanged-fingerprint');
  const [code, setCode] = useState<string>('600519');
  const [open, setOpen] = useState<boolean>(true);
  const [bars, setBars] = useState<DailyBar[]>(baseBars);
  const [refreshCount, setRefreshCount] = useState<number>(0);

  // 可选的场景自定义刷新注入（用于独立测试特定异步 Promise，默认走真实 Hook）
  const customRefreshHandler = React.useRef<(() => Promise<RefreshDiagnosticResult | boolean>) | null>(null);

  const sync = useCloseScanSync({
    code,
    validCode: true,
    isOpen: open,
    onDailyBarsArrived: (newBars) => setBars(newBars as DailyBar[]),
  });

  const request: AIAnalysisRequest = {
    trigger: 'stock',
    sourcePage: 'stock_detail',
    targetType: 'stock',
    targetId: code,
    analysisMode: 'realtime',
    parentContext: { sectorCode: 'BK0475', sectorName: '受控板块' },
  };

  const currentPrice = bars.length > 0 ? bars[bars.length - 1].close : 100;

  // 暴露给 Puppeteer 控制的测试接口
  (window as any).t002Fixture = {
    setScenario(sc: T002Scenario) {
      setScenario(sc);
    },
    setCode(c: string) {
      setCode(c);
    },
    setOpen(o: boolean) {
      setOpen(o);
    },
    setBars(b: DailyBar[]) {
      setBars(b);
    },
    getRefreshCount() {
      return refreshCount;
    },
    getIsChecking() {
      return sync.isChecking;
    },
    setCustomRefresh(fn: () => Promise<RefreshDiagnosticResult | boolean>) {
      customRefreshHandler.current = fn;
    },
  };

  const handleRefresh = async (): Promise<RefreshDiagnosticResult> => {
    setRefreshCount((c) => c + 1);
    if (customRefreshHandler.current) {
      const res = await customRefreshHandler.current();
      return typeof res === 'boolean' ? (res ? { status: 'updated' } : { status: 'unchanged' }) : res;
    }
    return await sync.refreshDiagnostic();
  };

  return (
    <ConfigProvider theme={{ algorithm: theme.darkAlgorithm }}>
      <MemoryRouter>
        <div style={{ padding: 12, background: '#111', color: '#fff' }}>
          <h1 data-testid="fixture-title">T002刷新受控验收：{scenario}</h1>
          <div data-testid="debug-info" style={{ display: 'none' }}>
            <span data-testid="fixture-code">{code}</span>
            <span data-testid="fixture-price">{String(currentPrice)}</span>
            <span data-testid="fixture-refresh-key">{String(sync.refreshKey)}</span>
            <span data-testid="fixture-refresh-count">{String(refreshCount)}</span>
            <span data-testid="fixture-is-checking">{String(sync.isChecking)}</span>
            <span data-testid="fixture-sync-error">{sync.error || 'none'}</span>
          </div>
        </div>
        <AIAnalysisDrawer
          open={open}
          request={request}
          onClose={() => setOpen(false)}
          targetName={code === '600519' ? '贵州茅台' : '平安银行'}
          currentPrice={currentPrice}
          dailyBars={bars}
          dailyState={bars.length === 0 ? 'empty' : 'ok'}
          sectorState="ok"
          sectorResolveStatus="success"
          industryName="白酒"
          serverCloseScanDate={sync.engineCloseDate}
          refreshKey={sync.refreshKey}
          onRefreshDiagnostic={handleRefresh}
        />
      </MemoryRouter>
    </ConfigProvider>
  );
}

createRoot(document.getElementById('root')!).render(<RefreshFixture />);
