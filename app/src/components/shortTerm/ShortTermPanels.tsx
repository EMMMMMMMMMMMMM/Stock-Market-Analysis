import { Alert, Card, Col, Descriptions, Row, Space, Statistic, Table, Tag, Typography } from 'antd';
import type { CoverageData, CandidatesResponseData } from '../../api/shortTerm';
import type {
  ShortTermAccountDetail,
  ShortTermCandidateItem,
  ShortTermOrderItem,
  ShortTermOutcomeItem,
  ShortTermReportLatest,
  ShortTermStatusData,
} from '../../core/shortTerm/types';

const { Text } = Typography;

export function DataStatusSection({
  status,
  coverage,
}: {
  status: ShortTermStatusData | null;
  coverage: CoverageData | null;
}) {
  return (
    <Card size="small" title="1. 数据底座与闸门状态（隔离试点模式）">
      <Row gutter={[16, 12]}>
        <Col xs={12} sm={6}>
          <Statistic title="股票池覆盖" value={status?.marketPoolStocks ?? 0} suffix="只" />
        </Col>
        <Col xs={12} sm={6}>
          <Statistic title="最新行情日期" value={status?.latestMarketDate || '-'} />
        </Col>
        <Col xs={12} sm={6}>
          <Statistic title="当日日线覆盖" value={coverage?.dailyStocks ?? 0} suffix="只" />
        </Col>
        <Col xs={12} sm={6}>
          <Statistic title="公告证据累计" value={coverage?.eventsUpToDate ?? 0} suffix="条" />
        </Col>
      </Row>
      <div style={{ marginTop: 12, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <Tag color={status?.marketPilotConnected ? 'green' : 'red'}>
          试点市场库：{status?.marketPilotConnected ? '已连接' : '未连接'}
        </Tag>
        <Tag color="blue">1m 实盘执行：未放行 (试点研究)</Tag>
        <Tag color={coverage?.quality === 'complete' ? 'green' : 'orange'}>
          当日质量：{coverage?.quality || 'unknown'}
        </Tag>
        <Tag color="default">G0/G1/G2：{status?.gates.g0} / {status?.gates.g1} / {status?.gates.g2}</Tag>
      </div>
      {coverage?.missingReasons?.length ? (
        <Alert
          type="info"
          showIcon
          style={{ marginTop: 10 }}
          message={coverage.missingReasons.join('；')}
        />
      ) : null}
    </Card>
  );
}

export function CandidatesAndEvidenceSection({
  candidates,
  onSelectStock,
}: {
  candidates: CandidatesResponseData | null;
  onSelectStock: (code6: string) => void;
}) {
  const columns = [
    {
      title: '标的',
      dataIndex: 'name',
      render: (_: unknown, r: ShortTermCandidateItem) => {
        const code6 = r.securityId.replace(/^(SH|SZ)\./, '');
        return (
          <Space size={6}>
            <a onClick={() => onSelectStock(code6)}>{r.name}</a>
            <Text type="secondary" style={{ fontSize: 12 }}>{r.securityId}</Text>
          </Space>
        );
      },
    },
    {
      title: '入选',
      dataIndex: 'eligible',
      width: 90,
      render: (v: boolean, r: ShortTermCandidateItem) =>
        v ? <Tag color="green">#{r.rank} 入选</Tag> : <Tag>排除</Tag>,
    },
    {
      title: 'MA20趋势',
      dataIndex: 'ma20Pass',
      width: 115,
      render: (v: boolean | null | undefined, r: ShortTermCandidateItem) => {
        if (v === null || v === undefined) return <Tag>-</Tag>;
        return (
          <div>
            <Tag color={v ? 'green' : 'volcano'}>{v ? '通过' : '走弱'}</Tag>
            {r.ma20Yuan ? <div style={{ fontSize: 11, color: 'var(--text-faint)' }}>MA20: {r.ma20Yuan}</div> : null}
          </div>
        );
      },
    },
    { title: '收盘(元)', dataIndex: 'closeYuan', width: 90 },
    {
      title: '3日涨跌',
      dataIndex: 'ret3dPct',
      width: 95,
      render: (v: number) => <Text type={v >= 0 ? 'danger' : 'success'}>{v.toFixed(2)}%</Text>,
    },
    { title: '量比', dataIndex: 'volRatio', width: 75 },
    { title: '振幅位置', dataIndex: 'closeInRangePos', width: 90 },
    {
      title: '板块与公告证据',
      dataIndex: 'latestNoticeTitle',
      render: (_: unknown, r: ShortTermCandidateItem) => (
        <div>
          {r.boardName && <Tag color="cyan">{r.boardName}</Tag>}
          {r.eventCount > 0 && <Tag color="purple">公告 {r.eventCount} 条</Tag>}
          <div style={{ fontSize: 12, color: 'var(--text-faint)' }}>
            {r.latestNoticeTitle || r.reasons.join('；')}
          </div>
        </div>
      ),
    },
  ];

  return (
    <Card
      size="small"
      title={`2. 每日候选与消息证据（快照：${candidates?.snapshotId || '未生成'}，入选 ${candidates?.eligibleCount ?? 0} / ${candidates?.totalCount ?? 0}）`}
    >
      <Table
        rowKey={(r) => `${r.snapshotId}_${r.securityId}`}
        size="small"
        dataSource={candidates?.items || []}
        columns={columns}
        pagination={{ pageSize: 8 }}
        scroll={{ x: 760 }}
      />
    </Card>
  );
}

export function AccountAndOrdersSection({
  account,
  orders,
}: {
  account: ShortTermAccountDetail | null;
  orders: ShortTermOrderItem[];
}) {
  return (
    <Row gutter={[16, 16]}>
      <Col xs={24} lg={10}>
        <Card size="small" title="3. 模拟账户与 T+1 库存状态">
          {account ? (
            <>
              <Descriptions size="small" column={2} bordered>
                <Descriptions.Item label="账户净值">{account.navYuan.toLocaleString()} 元</Descriptions.Item>
                <Descriptions.Item label="可用现金">{account.availableCashYuan.toLocaleString()} 元</Descriptions.Item>
                <Descriptions.Item label="持仓市值">{account.marketValueYuan.toLocaleString()} 元</Descriptions.Item>
                <Descriptions.Item label="高水位回撤">
                  <Tag color={account.paused ? 'red' : 'blue'}>
                    {account.drawdownPct}% {account.paused ? '(已触发5%熔断)' : ''}
                  </Tag>
                </Descriptions.Item>
                <Descriptions.Item label="MA20大势过滤">
                  <Tag color={account.enableMa20Filter ? 'green' : 'default'}>
                    {account.enableMa20Filter ? '已开启' : '未开启'}
                  </Tag>
                </Descriptions.Item>
                <Descriptions.Item label="单笔止损阈值">
                  <Tag color={account.stopLossPct ? 'purple' : 'default'}>
                    {account.stopLossPct ? `-${account.stopLossPct}%` : '未设置'}
                  </Tag>
                </Descriptions.Item>
              </Descriptions>
              <Table
                style={{ marginTop: 12 }}
                rowKey="lotId"
                size="small"
                pagination={false}
                dataSource={account.lots}
                locale={{ emptyText: '当前期末空仓（已全部按期限平仓）' }}
                columns={[
                  { title: '标的', dataIndex: 'name' },
                  { title: '买入日', dataIndex: 'acquiredTradeDate' },
                  { title: '持仓/可卖', render: (_, r) => `${r.qty} / ${r.sellableQty}` },
                  { title: '浮盈(元)', dataIndex: 'unrealizedPnlYuan' },
                ]}
              />
            </>
          ) : (
            <Text type="secondary">暂无选中模拟运行账户</Text>
          )}
        </Card>
      </Col>
      <Col xs={24} lg={14}>
        <Card size="small" title={`4. 模拟委托与成交流水（最近 ${orders.length} 笔）`}>
          <Table
            rowKey="orderId"
            size="small"
            dataSource={orders}
            pagination={{ pageSize: 6 }}
            scroll={{ x: 640 }}
            columns={[
              { title: '提交时间', dataIndex: 'submittedAt', width: 155, render: (v: string) => v.slice(0, 16).replace('T', ' ') },
              { title: '标的', dataIndex: 'name', width: 90 },
              {
                title: '方向',
                dataIndex: 'side',
                width: 70,
                render: (s: string) => <Tag color={s === 'BUY' ? 'red' : 'green'}>{s === 'BUY' ? '买入' : '卖出'}</Tag>,
              },
              { title: '数量', dataIndex: 'filledQty', width: 75 },
              { title: '成交价', dataIndex: 'avgFillPriceYuan', width: 85 },
              { title: '税费(元)', dataIndex: 'feeYuan', width: 80 },
              { title: '原因', dataIndex: 'reason' },
            ]}
          />
        </Card>
      </Col>
    </Row>
  );
}

export function OutcomesAndVerdictSection({
  outcomes,
  report,
}: {
  outcomes: ShortTermOutcomeItem[];
  report: ShortTermReportLatest | null;
}) {
  return (
    <Card size="small" title="5. 研究评估结果与自动裁定">
      {report ? (
        <Row gutter={[16, 12]} style={{ marginBottom: 12 }}>
          <Col xs={12} sm={4}><Statistic title="总成交笔数" value={report.summary.totalTrades} /></Col>
          <Col xs={12} sm={4}><Statistic title="胜率" value={report.summary.winRatePct} suffix="%" /></Col>
          <Col xs={12} sm={4}><Statistic title="盈亏比(PF)" value={report.summary.profitFactor} /></Col>
          <Col xs={12} sm={6}><Statistic title="扣费净盈亏" value={report.summary.totalNetPnlYuan} suffix="元" /></Col>
          <Col xs={24} sm={6}>
            <div style={{ fontSize: 12, color: 'var(--text-faint)', marginBottom: 4 }}>研究裁定结论</div>
            <Tag color={report.verdict === 'candidate' ? 'green' : 'orange'} style={{ fontSize: 14, padding: '2px 10px' }}>
              {report.verdict}
            </Tag>
          </Col>
        </Row>
      ) : null}
      {report?.checks?.length ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
          {report.checks.map((c) => (
            <Tag key={c.key} color={c.passed ? 'green' : 'volcano'}>
              {c.passed ? '✓' : '✗'} {c.label}：{c.detail}
            </Tag>
          ))}
        </div>
      ) : null}
      <Table
        rowKey="outcomeId"
        size="small"
        dataSource={outcomes}
        pagination={{ pageSize: 6 }}
        columns={[
          { title: '平仓日', dataIndex: 'tradeDate', width: 110 },
          { title: '标的', dataIndex: 'securityId', width: 110 },
          { title: '期限', dataIndex: 'horizon', width: 70, render: (h: number) => `T+${h}` },
          { title: '口径', dataIndex: 'basis', width: 130 },
          {
            title: '净收益率',
            dataIndex: 'netReturnPct',
            width: 100,
            render: (v: number | null) => v === null ? '-' : <Text type={v > 0 ? 'danger' : 'success'}>{v.toFixed(2)}%</Text>,
          },
          { title: '净盈亏(元)', dataIndex: 'netPnlYuan', width: 110 },
          { title: '状态', dataIndex: 'status', width: 90 },
        ]}
      />
    </Card>
  );
}
