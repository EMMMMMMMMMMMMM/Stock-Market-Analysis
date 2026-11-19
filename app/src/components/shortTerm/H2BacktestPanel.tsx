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
  Alert, Button, Card, Col, Radio, Row, Select, Space, Spin, Table, Tag, Typography, message,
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

const { Text } = Typography;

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
          const first = data.latestSignals[0];
          setSelectedTrade({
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

  // 3. 点击最新买点记录联动 K 线
  const handleSelectLatestSignal = (sig: H2LatestSignal) => {
    setSelectedTrade({
      sigId: `${sig.code}|${sig.signalDate}`,
      code: sig.code,
      name: sig.name,
      entryDate: sig.signalDate,
      exitDate: '',
      entryPrice: sig.close,
      exitPrice: 0,
      shares: 0,
      pnlYuan: 0,
      netReturn: 0,
      heldDays: 0,
      reason: `最新研究买点 · ${sig.triggerReason}`,
    });
  };

  // 4. 点击排行榜个股联动 K 线
  const handleSelectRankStock = (rank: H2StockRanking) => {
    const matchingTrade = overview?.trades?.find((t) => t.code === rank.code);
    if (matchingTrade) {
      setSelectedTrade(matchingTrade);
    } else {
      setSelectedTrade({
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
      });
    }
  };

  // 5. 在线同步东财日线并重跑回测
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
      <Card size="small" style={{ background: '#1f1f1f', borderColor: '#303030' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <Space wrap>
            <span style={{ color: '#aaa', fontSize: 13 }}>行业池:</span>
            <Radio.Group
              value={filter.sector}
              onChange={(e) => setFilter({ sector: e.target.value, variantKey: null })}
              buttonStyle="solid"
            >
              <Radio.Button value="tech">科技池 (动量优于埋伏)</Radio.Button>
              <Radio.Button value="bank">银行池 (低位埋伏跑赢)</Radio.Button>
              <Radio.Button value="retail">零售池 (负期望警示)</Radio.Button>
            </Radio.Group>

            <span style={{ color: '#aaa', fontSize: 13, marginLeft: 8 }}>策略变体:</span>
            <Select
              value={filter.variantKey || overview?.currentVariantKey}
              onChange={(val) => setFilter((prev) => ({ ...prev, variantKey: val }))}
              style={{ minWidth: 220 }}
              options={overview?.summaryTable?.map((s) => ({
                value: s.variantKey,
                label: `${s.variantKey} (净利:${s.netPnlYuan >= 0 ? '+' : ''}${s.netPnlYuan}元|PF:${s.profitFactor})`,
              }))}
            />
          </Space>

          <Space>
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

      {/* 机器裁定与组合核心指标卡 */}
      <H2MetricsCards
        sector={filter.sector}
        sectorName={overview?.sectorName}
        summary={currentSummary}
        verdict={overview?.verdict}
      />

      {/* 最新交易日研究买点扫描 & 个股盈亏排行 */}
      <H2LatestSignalsCard
        latestSignals={overview?.latestSignals || []}
        stockRankings={overview?.stockRankings || []}
        dataEndDate={overview?.dataEndDate}
        variantKey={filter.variantKey || overview?.currentVariantKey}
        selectedCode={selectedTrade?.code}
        onSelectLatestSignal={handleSelectLatestSignal}
        onSelectRankStock={handleSelectRankStock}
      />

      {/* 主体联动区：个股买点明细 (左) + K 线复盘图 (右) */}
      <Row gutter={16}>
        <Col xs={24} lg={11}>
          <H2TradesTable
            trades={overview?.trades || []}
            selectedTrade={selectedTrade}
            onSelectTrade={setSelectedTrade}
          />
        </Col>

        {/* 右侧：纯 SVG K 线买卖点复盘图 */}
        <Col xs={24} lg={13}>
          <Card
            title={
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>个股 K 线复盘 · 研究买点 (B) 与退出卖点 (S)</span>
                {selectedTrade && (
                  <Tag color="geekblue" style={{ margin: 0 }}>
                    {selectedTrade.name} ({selectedTrade.code})
                  </Tag>
                )}
              </div>
            }
            size="small"
            style={{ background: '#1f1f1f', borderColor: '#303030' }}
          >
            <Spin spinning={chartLoading}>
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
                <div style={{ color: '#888', padding: 48, textAlign: 'center' }}>
                  请在上方最新买点或左侧交易列表选择记录查看 K 线复盘
                </div>
              )}
            </Spin>
          </Card>
        </Col>
      </Row>

      {/* 组合整体回测效果汇总区 */}
      <Row gutter={16}>
        <Col xs={24} lg={12}>
          <Card
            title={<span style={{ fontSize: 13, fontWeight: 600 }}>组合按日净值曲线（所选策略 vs 基准追强）</span>}
            size="small"
            style={{ background: '#1f1f1f', borderColor: '#303030' }}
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
            title={<span style={{ fontSize: 13, fontWeight: 600 }}>{overview?.sectorName || ''} · 6 组策略变体横向对比</span>}
            size="small"
            style={{ background: '#1f1f1f', borderColor: '#303030' }}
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
                  title: '策略变体',
                  dataIndex: 'variantKey',
                  key: 'variantKey',
                  render: (k: string) => (
                    <Text strong style={{ color: k === (filter.variantKey || overview?.currentVariantKey) ? '#1890ff' : '#ddd', fontSize: 11 }}>
                      {k}
                    </Text>
                  ),
                },
                { title: '笔数', dataIndex: 'trades', key: 'trades', align: 'right', width: 60 },
                { title: '胜率', dataIndex: 'winRatePct', key: 'winRatePct', align: 'right', width: 65, render: (v: number) => `${v}%` },
                { title: 'PF', dataIndex: 'profitFactor', key: 'profitFactor', align: 'right', width: 55 },
                {
                  title: '10bps净利',
                  dataIndex: 'netPnlYuan',
                  key: 'netPnlYuan',
                  align: 'right',
                  render: (v: number) => (
                    <span style={{ color: v >= 0 ? '#ff4d4f' : '#52c41a', fontWeight: 600 }}>
                      {v >= 0 ? `+${v}` : v}
                    </span>
                  ),
                },
                {
                  title: '稳健性',
                  dataIndex: 'robustnessPassed',
                  key: 'robustnessPassed',
                  align: 'center',
                  width: 70,
                  render: (pass: boolean) => (
                    <Tag color={pass ? 'green' : 'red'} style={{ margin: 0, fontSize: 10 }}>
                      {pass ? 'PASS' : 'FAIL'}
                    </Tag>
                  ),
                },
              ]}
            />
          </Card>
        </Col>
      </Row>
    </div>
  );
};
