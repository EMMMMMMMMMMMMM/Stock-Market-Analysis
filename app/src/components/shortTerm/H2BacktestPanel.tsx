/**
 * H2「科技 / 零售 / 银行」三行业短线回测与复盘面板（单文件 <= 400 行，纯中文注释）
 * 架构组成：
 * 1. 顶部控制栏（行业/策略切换、东财在线增量同步与回测重算）；
 * 2. 核心指标与裁定横幅（H2MetricsCards）；
 * 3. 最新交易日研究买点与个股排行卡片（H2LatestSignalsCard）；
 * 4. 主体联动区（个股逐笔买点清单 H2TradesTable → 联动右侧纯 SVG K 线 B/S 点复盘）；
 * 5. 组合效果汇总区（纯 SVG 净值曲线与 6 组变体横向对比表）；
 * 6. 防竞态保护：单状态对象消除切行业二次请求，AbortController 取消防重。
 */

import React, { useState, useEffect, useCallback } from 'react';
import {
  Alert, Button, Card, Col, Radio, Row, Select, Space, Spin, Table, message,
} from 'antd';
import { ReloadOutlined, CloudSyncOutlined } from '@ant-design/icons';
import {
  fetchH2Overview,
  fetchH2StockChart,
  postH2Refresh,
  type H2OverviewData,
  type H2TradeItem,
  type H2StockChartData,
  type H2LatestSignal,
  type H2StockRanking,
} from '../../api/shortTermH2';
import { H2StockKLineChart, H2EquityComparisonChart } from './H2StockSignalChart';
import { H2TradesTable } from './H2TradesTable';
import { H2MetricsCards } from './H2MetricsCards';
import { H2LatestSignalsCard } from './H2LatestSignalsCard';
import { H2CatalystCalendarCard } from './H2CatalystCalendarCard';
import { formatH2VariantKey } from '../../core/shortTerm/strategyFormatter';

const createLatestSignalTrade = (first: H2LatestSignal): H2TradeItem => ({
  sigId: `${first.code}|${first.signalDate}`,
  code: first.code,
  name: first.name,
  entryDate: first.signalDate,
  exitDate: '',
  entryPrice: first.close,
  exitPrice: 0,
  shares: 0,
  pnlYuan: 0,
  netReturn: 0,
  heldDays: 0,
  reason: `最新研究买点 · ${first.triggerReason}`,
});

export const H2BacktestPanel: React.FC = () => {
  // 合并行业与策略为单一查询状态对象，杜绝分步更新触发二次请求
  const [filter, setFilter] = useState<{ sector: 'tech' | 'bank' | 'retail'; variantKey: string | null }>({
    sector: 'tech',
    variantKey: null,
  });

  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [overview, setOverview] = useState<H2OverviewData | null>(null);
  const [selectedTrade, setSelectedTrade] = useState<H2TradeItem | null>(null);
  const [chartData, setChartData] = useState<H2StockChartData | null>(null);
  const [chartLoading, setChartLoading] = useState(false);

  // 1. 加载行业概览（带 AbortController 竞态阻断）
  const doFetchOverview = useCallback((sec: 'tech' | 'bank' | 'retail', vKey: string | null, signal?: AbortSignal) => {
    setLoading(true);
    setError(null);

    return fetchH2Overview({ sector: sec, variantKey: vKey }, signal)
      .then((data) => {
        const sortedTrades = [...(data.trades || [])].sort((a, b) =>
          b.entryDate.localeCompare(a.entryDate) || b.exitDate.localeCompare(a.exitDate),
        );
        setOverview({ ...data, trades: sortedTrades });

        if (sortedTrades.length > 0) {
          setSelectedTrade(sortedTrades[0]);
        } else if (data.latestSignals && data.latestSignals.length > 0) {
          setSelectedTrade(createLatestSignalTrade(data.latestSignals[0]));
        } else {
          setSelectedTrade(null);
          setChartData(null);
        }
      })
      .catch((err: any) => {
        if (err?.name === 'AbortError' || err?.message?.includes('aborted')) return;
        setError(err?.message || '加载 H2 回测数据失败');
      })
      .finally(() => {
        if (!signal?.aborted) setLoading(false);
      });
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    doFetchOverview(filter.sector, filter.variantKey, ctrl.signal);
    return () => ctrl.abort();
  }, [filter.sector, filter.variantKey, doFetchOverview]);

  // 2. 选中交易或最新买点时联动加载 K 线复盘图（带 AbortController 竞态阻断）
  useEffect(() => {
    if (!selectedTrade) return;
    const ctrl = new AbortController();
    setChartLoading(true);

    fetchH2StockChart(
      {
        sector: filter.sector,
        code: selectedTrade.code,
        entryDate: selectedTrade.entryDate || undefined,
        exitDate: selectedTrade.exitDate || undefined,
      },
      ctrl.signal,
    )
      .then((res) => setChartData(res))
      .catch((err) => {
        if (err?.name === 'AbortError' || err?.message?.includes('aborted')) return;
        message.warning(`加载 ${selectedTrade.name} K 线失败: ${err.message}`);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setChartLoading(false);
      });

    return () => ctrl.abort();
  }, [selectedTrade, filter.sector]);

  // 3. 点击最新买点/榜单记录联动 K 线
  const handleSelectLatestSignal = (sig: H2LatestSignal) => setSelectedTrade(createLatestSignalTrade(sig));
  const handleSelectRankStock = (rank: H2StockRanking) => {
    const matching = overview?.trades?.find((t) => t.code === rank.code);
    setSelectedTrade(
      matching || {
        sigId: `${rank.code}|rank`,
        code: rank.code,
        name: rank.name,
        entryDate: '',
        exitDate: '',
        entryPrice: 0,
        exitPrice: 0,
        shares: 0,
        pnlYuan: rank.totalPnlYuan,
        netReturn: 0,
        heldDays: 0,
        reason: `个股排行联动 (${rank.tradeCount}笔 胜率${rank.winRatePct}%)`,
      },
    );
  };

  // 4. 在线同步东财日线并重跑回测
  const handleOnlineRefresh = async () => {
    setRefreshing(true);
    try {
      const res = await postH2Refresh();
      message.success(res.summary || '东财在线数据同步与回测重算成功！');
      await doFetchOverview(filter.sector, filter.variantKey);
    } catch (err: any) {
      message.error(err?.message || '同步重算失败');
    } finally {
      setRefreshing(false);
    }
  };

  const currentSummary = overview?.summary;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 顶部控制栏 */}
      <Card
        size="small"
        style={{
          background: 'var(--panel)',
          borderColor: 'var(--border-soft)',
          borderRadius: 'var(--radius)',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <Space wrap size={12}>
            <span style={{ color: 'var(--text-dim)', fontSize: 13 }}>行业池:</span>
            <Radio.Group
              value={filter.sector}
              onChange={(e) => setFilter({ sector: e.target.value, variantKey: null })}
              buttonStyle="solid"
              style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4 }}
            >
              <Radio.Button value="tech">科技池 (动量优于埋伏)</Radio.Button>
              <Radio.Button value="bank">银行池 (低位埋伏跑赢)</Radio.Button>
              <Radio.Button value="retail">零售池 (负期望警示)</Radio.Button>
            </Radio.Group>

            <span style={{ color: 'var(--text-dim)', fontSize: 13, marginLeft: 4 }}>策略变体:</span>
            <Select
              value={filter.variantKey || overview?.currentVariantKey}
              onChange={(val) => setFilter((prev) => ({ ...prev, variantKey: val }))}
              style={{ minWidth: 260, maxWidth: '100%' }}
              options={overview?.summaryTable?.map((s) => ({
                value: s.variantKey,
                label: formatH2VariantKey(s.variantKey),
              }))}
            />
          </Space>

          <Space size={8}>
            <Button icon={<ReloadOutlined />} onClick={() => doFetchOverview(filter.sector, filter.variantKey)} loading={loading}>
              刷新
            </Button>
            <Button type="primary" icon={<CloudSyncOutlined />} onClick={handleOnlineRefresh} loading={refreshing}>
              同步东财数据并重跑回测
            </Button>
          </Space>
        </div>
      </Card>

      {/* 错误提示 */}
      {error && (
        <Alert
          type="error"
          showIcon
          message="数据读取错误"
          description={error}
          action={<Button size="small" onClick={() => doFetchOverview(filter.sector, filter.variantKey)}>重试</Button>}
        />
      )}

      <Spin spinning={loading}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* 机器裁定与组合核心指标卡 */}
          <H2MetricsCards
            sector={filter.sector}
            sectorName={overview?.sectorName}
            summary={currentSummary}
            verdict={overview?.verdict}
          />

      {/* 趋势与埋伏轻量催化日历与板块生命周期身位 */}
      <H2CatalystCalendarCard sector={filter.sector} />

      {/* 个股 K 线复盘 · 研究买点 (B) 与退出卖点 (S)（通栏宽屏复盘，联动选股与明细） */}
      <Card
        title={
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 3, height: 13, background: 'var(--accent)', borderRadius: 2 }} />
              <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
                个股 K 线复盘 · 研究买点 (B) 与退出卖点 (S)
              </span>
            </div>
            {selectedTrade && (
              <span className="tag tag-accent" style={{ fontSize: 12 }}>
                <span style={{ fontWeight: 600 }}>{selectedTrade.name}</span>
                <span className="num" style={{ marginLeft: 4, opacity: 0.85 }}>{selectedTrade.code}</span>
              </span>
            )}
          </div>
        }
        size="small"
        style={{
          background: 'var(--panel)',
          borderColor: 'var(--border-soft)',
          borderRadius: 'var(--radius)',
        }}
      >
        <Spin spinning={chartLoading} wrapperClassName="h2-kline-spin">
          {chartData ? (
            <H2StockKLineChart
              bars={chartData.bars}
              code={selectedTrade?.code || chartData.code}
              name={selectedTrade?.name || chartData.name}
              entryDate={selectedTrade?.entryDate}
              exitDate={selectedTrade?.exitDate}
              entryPrice={selectedTrade?.entryPrice}
              exitPrice={selectedTrade?.exitPrice}
              pnlYuan={selectedTrade?.pnlYuan}
              netReturn={selectedTrade?.netReturn}
              reason={selectedTrade?.reason}
            />
          ) : (
            <div style={{ color: 'var(--text-dim)', padding: 48, textAlign: 'center' }}>
              请在下方最新买点或交易列表中选择记录查看 K 线复盘
            </div>
          )}
        </Spin>
      </Card>

      {/* 选股与交易明细双列对齐：左列为个股逐笔买卖点清单，右列为最新交易日买点与排行 */}
      <Row gutter={[16, 16]}>
        <Col xs={24} lg={12}>
          <H2TradesTable
            trades={overview?.trades || []}
            selectedTrade={selectedTrade}
            onSelectTrade={setSelectedTrade}
          />
        </Col>

        <Col xs={24} lg={12}>
          <H2LatestSignalsCard
            latestSignals={overview?.latestSignals || []}
            stockRankings={overview?.stockRankings || []}
            dataEndDate={overview?.dataEndDate}
            variantKey={filter.variantKey || overview?.currentVariantKey}
            selectedCode={selectedTrade?.code}
            onSelectLatestSignal={handleSelectLatestSignal}
            onSelectRankStock={handleSelectRankStock}
          />
        </Col>
      </Row>

      {/* 组合整体回测效果汇总区 (左 12 + 右 12 对称两列，与上方纵向中线严格对齐) */}
      <Row gutter={[16, 16]}>
        <Col xs={24} lg={12}>
          <Card
            title={
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ width: 3, height: 13, background: 'var(--accent)', borderRadius: 2 }} />
                <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
                  组合按日净值曲线（所选策略 vs 基准追强）
                </span>
              </div>
            }
            size="small"
            style={{
              background: 'var(--panel)',
              borderColor: 'var(--border-soft)',
              borderRadius: 'var(--radius)',
              height: '100%',
            }}
          >
            {overview?.equityCurves && (
              <H2EquityComparisonChart
                selectedCurve={overview.equityCurves.selectedVariant}
                benchmarkCurve={overview.equityCurves.benchmark}
                selectedLabel={overview.equityCurves.selectedVariantKey}
                benchmarkLabel={overview.equityCurves.benchmarkKey}
              />
            )}
          </Card>
        </Col>

        <Col xs={24} lg={12}>
          <Card
            title={
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ width: 3, height: 13, background: 'var(--accent)', borderRadius: 2 }} />
                <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
                  {overview?.sectorName || ''} · 6 组策略变体横向对比
                </span>
              </div>
            }
            size="small"
            style={{
              background: 'var(--panel)',
              borderColor: 'var(--border-soft)',
              borderRadius: 'var(--radius)',
              height: '100%',
            }}
          >
            <Table
              size="small"
              rowKey="variantKey"
              dataSource={overview?.summaryTable || []}
              pagination={false}
              scroll={{ x: 500 }}
              rowClassName={(record) => (record.variantKey === (filter.variantKey || overview?.currentVariantKey) ? 'ant-table-row-selected' : '')}
              columns={[
                {
                  title: '策略变体 (中英对照)',
                  dataIndex: 'variantKey',
                  key: 'variantKey',
                  render: (k: string) => (
                    <span style={{ color: k === (filter.variantKey || overview?.currentVariantKey) ? 'var(--accent)' : 'var(--text)', fontSize: 11, fontWeight: 600 }}>
                      {formatH2VariantKey(k)}
                    </span>
                  ),
                },
                { title: '笔数', dataIndex: 'trades', key: 'trades', align: 'right', width: 55, render: (v: number) => <span className="num">{v}</span> },
                { title: '胜率', dataIndex: 'winRatePct', key: 'winRatePct', align: 'right', width: 60, render: (v: number) => <span className="num">{v}%</span> },
                { title: 'PF', dataIndex: 'profitFactor', key: 'profitFactor', align: 'right', width: 50, render: (v: number) => <span className="num">{v}</span> },
                {
                  title: '10bps净利',
                  dataIndex: 'netPnlYuan',
                  key: 'netPnlYuan',
                  align: 'right',
                  render: (v: number) => <span className="num" style={{ color: v >= 0 ? 'var(--up)' : 'var(--down)', fontWeight: 600 }}>{v >= 0 ? `+${v.toLocaleString('zh-CN')}` : v.toLocaleString('zh-CN')}</span>,
                },
                {
                  title: '稳健性',
                  dataIndex: 'robustnessPassed',
                  key: 'robustnessPassed',
                  align: 'center',
                  width: 65,
                  render: (pass: boolean) => <span className={`tag ${pass ? 'tag-pass' : 'tag-fail'}`} style={{ fontSize: 11 }}>{pass ? 'PASS' : 'FAIL'}</span>,
                },
              ]}
            />
          </Card>
        </Col>
      </Row>
      </div>
      </Spin>
    </div>
  );
};
