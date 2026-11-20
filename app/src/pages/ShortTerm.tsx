import { Alert, Button, Card, Select, Space, Spin, Tabs } from 'antd';
import { ReloadOutlined, PlayCircleOutlined, LineChartOutlined, DashboardOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useShortTerm } from '../hooks/useShortTerm';
import {
  AccountAndOrdersSection,
  CandidatesAndEvidenceSection,
  DataStatusSection,
  OutcomesAndVerdictSection,
} from '../components/shortTerm/ShortTermPanels';
import { H2BacktestPanel } from '../components/shortTerm/H2BacktestPanel';
import type { ShortTermHorizon, ShortTermVariant } from '../core/shortTerm/types';
import { formatPaperRunLabel, formatShortTermVariant } from '../core/shortTerm/strategyFormatter';

export default function ShortTerm() {
  const navigate = useNavigate();
  const {
    tradeDate,
    setTradeDate,
    variantId,
    setVariantId,
    horizon,
    setHorizon,
    enableMa20Filter,
    setEnableMa20Filter,
    stopLossPct,
    setStopLossPct,
    selectedRunId,
    setSelectedRunId,
    loading,
    submitting,
    error,
    status,
    coverage,
    candidates,
    runs,
    account,
    orders,
    outcomes,
    report,
    refresh,
    runNewPaperSimulation,
  } = useShortTerm();

  const tabItems = [
    {
      key: 'shadow',
      label: (
        <span>
          <DashboardOutlined style={{ marginRight: 6 }} />
          短线影子监控
        </span>
      ),
      children: (
        <>
          <Card
            size="small"
            style={{
              marginBottom: 16,
              background: 'var(--panel)',
              borderColor: 'var(--border-soft)',
              borderRadius: 'var(--radius)',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div>
                <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text)' }}>
                  1～5 日板块消息短线研究与模拟账本
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-dim)', marginTop: 2 }}>
                  独立消费隔离市场试点库 · 10 万模拟资金 · 支持 MA20 大势过滤与单笔止损 · 严格 T+1 与 5% 回撤熔断
                </div>
              </div>
              <Space wrap size={8}>
                <Select
                  value={tradeDate}
                  onChange={setTradeDate}
                  style={{ width: 125 }}
                  options={[
                    { value: '2026-08-26', label: '2026-08-26' },
                    { value: '2026-08-25', label: '2026-08-25' },
                    { value: '2026-08-20', label: '2026-08-20' },
                    { value: '2026-07-30', label: '2026-07-30' },
                  ]}
                />
                <Select<ShortTermVariant>
                  value={variantId}
                  onChange={setVariantId}
                  style={{ width: 195 }}
                  options={[
                    { value: 'STRAT_C_REBOUND', label: formatShortTermVariant('STRAT_C_REBOUND') },
                    { value: 'H1_MOMENTUM', label: formatShortTermVariant('H1_MOMENTUM') },
                    { value: 'B1_SECTOR', label: formatShortTermVariant('B1_SECTOR') },
                    { value: 'B0_LIQUIDITY', label: formatShortTermVariant('B0_LIQUIDITY') },
                  ]}
                />
                <Select<ShortTermHorizon>
                  value={horizon}
                  onChange={setHorizon}
                  style={{ width: 85 }}
                  options={[
                    { value: 1, label: 'T+1' },
                    { value: 3, label: 'T+3' },
                    { value: 5, label: 'T+5' },
                  ]}
                />
                <Select<string>
                  value={enableMa20Filter ? 'on' : 'off'}
                  onChange={(val) => setEnableMa20Filter(val === 'on')}
                  style={{ width: 145 }}
                  options={[
                    { value: 'on', label: 'MA20过滤: 开启' },
                    { value: 'off', label: 'MA20过滤: 关闭' },
                  ]}
                />
                <Select<string>
                  value={stopLossPct === null ? 'none' : String(stopLossPct)}
                  onChange={(val) => setStopLossPct(val === 'none' ? null : Number(val))}
                  style={{ width: 140 }}
                  options={[
                    { value: 'none', label: '单笔止损: 关闭' },
                    { value: '3.5', label: '单笔止损: -3.5%' },
                    { value: '5', label: '单笔止损: -5.0%' },
                  ]}
                />
                <Select
                  value={selectedRunId || undefined}
                  placeholder="选择模拟运行"
                  onChange={setSelectedRunId}
                  style={{ width: 340, maxWidth: '100%' }}
                  options={runs.map((r) => ({
                    value: r.runId,
                    label: formatPaperRunLabel(r),
                  }))}
                />
                <Button icon={<ReloadOutlined />} onClick={refresh} loading={loading}>
                  刷新
                </Button>
                <Button
                  type="primary"
                  icon={<PlayCircleOutlined />}
                  onClick={runNewPaperSimulation}
                  loading={submitting}
                >
                  启动新模拟运行
                </Button>
              </Space>
            </div>
          </Card>

          {error ? (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 16 }}
              message="数据加载或模拟任务执行失败"
              description={error}
              action={<Button size="small" onClick={refresh}>重试</Button>}
            />
          ) : null}

          <Spin spinning={loading}>
            <Space direction="vertical" size={16} style={{ width: '100%' }}>
              <DataStatusSection status={status} coverage={coverage} />
              <CandidatesAndEvidenceSection
                candidates={candidates}
                onSelectStock={(code6) => navigate(`/stock/${code6}`)}
              />
              <AccountAndOrdersSection account={account} orders={orders} />
              <OutcomesAndVerdictSection outcomes={outcomes} report={report} />
            </Space>
          </Spin>
        </>
      ),
    },
    {
      key: 'h2_backtest',
      label: (
        <span>
          <LineChartOutlined style={{ marginRight: 6 }} />
          个股买点与回测复盘
        </span>
      ),
      children: <H2BacktestPanel />,
    },
  ];

  return (
    <div className="page-wrap">
      <div className="dash-head" style={{ marginBottom: 16 }}>
        <div>
          <div className="page-title">短线研究 · 趋势与埋伏工作台</div>
          <div className="page-sub">1～5 日超额收益探索 · 科技/银行/零售行业池回测 · 纯 SVG 日 K 信号复盘</div>
        </div>
      </div>
      <Tabs defaultActiveKey="h2_backtest" items={tabItems} size="middle" />
    </div>
  );
}
