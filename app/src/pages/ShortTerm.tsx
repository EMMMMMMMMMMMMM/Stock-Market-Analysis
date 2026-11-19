import { Alert, Button, Card, Select, Space, Spin, Tabs, Typography } from 'antd';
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

const { Title, Text } = Typography;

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
          <Card size="small" style={{ marginBottom: 16 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div>
                <Title level={4} style={{ margin: 0 }}>1～5 日板块消息短线研究与模拟账本</Title>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  独立消费隔离市场试点库 · 10 万模拟资金 · 支持 MA20 大势过滤与单笔止损 · 严格 T+1 与 5% 回撤熔断
                </Text>
              </div>
              <Space wrap>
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
                  style={{ width: 170 }}
                  options={[
                    { value: 'STRAT_C_REBOUND', label: '策略C: 急跌探底反弹' },
                    { value: 'H1_MOMENTUM', label: 'H1: 均线放量突破' },
                    { value: 'B1_SECTOR', label: 'B1: 板块成分对照' },
                    { value: 'B0_LIQUIDITY', label: 'B0: 流动性对照' },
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
                  style={{ width: 135 }}
                  options={[
                    { value: 'on', label: 'MA20过滤: 开启' },
                    { value: 'off', label: 'MA20过滤: 关闭' },
                  ]}
                />
                <Select<string>
                  value={stopLossPct === null ? 'none' : String(stopLossPct)}
                  onChange={(val) => setStopLossPct(val === 'none' ? null : Number(val))}
                  style={{ width: 135 }}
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
                  style={{ width: 280 }}
                  options={runs.map((r) => {
                    const maBadge = r.enableMa20Filter ? 'MA20' : '无MA20';
                    const slBadge = r.stopLossPct ? `SL-${r.stopLossPct}%` : '无止损';
                    const returnBadge = r.released === false || r.totalReturnPct === null
                      ? '[封存未释放]'
                      : `${r.totalReturnPct >= 0 ? '+' : ''}${r.totalReturnPct}%`;
                    return {
                      value: r.runId,
                      label: `${r.variantId} (T+${r.horizon}|${maBadge}|${slBadge}) ${returnBadge}`,
                    };
                  })}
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
    <div style={{ padding: '20px 24px', maxWidth: 1440, margin: '0 auto' }}>
      <Tabs defaultActiveKey="shadow" items={tabItems} size="middle" />
    </div>
  );
}
