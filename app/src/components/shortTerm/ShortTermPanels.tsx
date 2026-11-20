/**
 * 短线影子监控区块面板组件（单文件 <= 400 行，纯中文注释）
 * 全面接入全站设计系统：var(--panel) / var(--border-soft) / .tag / .num / 涨跌色
 * 包含：
 * 1. DataStatusSection: 数据底座与前向快照状态
 * 2. CandidatesAndEvidenceSection: 每日候选池与规则证据
 * 3. AccountAndOrdersSection: 模拟账户资金、T+1库存与委托流水
 * 4. OutcomesAndVerdictSection: 模拟回测评估结果与自动裁定
 */

import React from 'react';
import { Alert, Card, Col, Descriptions, Row, Space, Table } from 'antd';
import type { CoverageData, CandidatesResponseData } from '../../api/shortTerm';
import type {
  ShortTermAccountDetail,
  ShortTermCandidateItem,
  ShortTermOrderItem,
  ShortTermOutcomeItem,
  ShortTermReportLatest,
  ShortTermStatusData,
} from '../../core/shortTerm/types';

const panelCardStyle: React.CSSProperties = {
  background: 'var(--panel)',
  borderColor: 'var(--border-soft)',
  borderRadius: 'var(--radius)',
};

/** 1. 数据底座与闸门状态卡片 */
export function DataStatusSection({
  status,
  coverage,
}: {
  status: ShortTermStatusData | null;
  coverage: CoverageData | null;
}) {
  return (
    <Card
      size="small"
      style={panelCardStyle}
      title={
        <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
          1. 数据底座与闸门状态（隔离试点模式）
        </span>
      }
    >
      <Row gutter={[12, 12]}>
        <Col xs={12} sm={6}>
          <div className="panel stat-card" style={{ padding: '10px 12px', background: 'var(--panel-2)', border: '1px solid var(--border-soft)', borderRadius: 'var(--radius-sm)' }}>
            <div className="stat-label">股票池覆盖</div>
            <div className="num stat-value" style={{ fontSize: 18, marginTop: 2 }}>
              {status?.marketPoolStocks ?? 0} <span className="stat-unit">只</span>
            </div>
          </div>
        </Col>
        <Col xs={12} sm={6}>
          <div className="panel stat-card" style={{ padding: '10px 12px', background: 'var(--panel-2)', border: '1px solid var(--border-soft)', borderRadius: 'var(--radius-sm)' }}>
            <div className="stat-label">最新行情日期</div>
            <div className="num stat-value" style={{ fontSize: 18, marginTop: 2 }}>
              {status?.latestMarketDate || '-'}
            </div>
          </div>
        </Col>
        <Col xs={12} sm={6}>
          <div className="panel stat-card" style={{ padding: '10px 12px', background: 'var(--panel-2)', border: '1px solid var(--border-soft)', borderRadius: 'var(--radius-sm)' }}>
            <div className="stat-label">当日日线覆盖</div>
            <div className="num stat-value" style={{ fontSize: 18, marginTop: 2 }}>
              {coverage?.dailyStocks ?? 0} <span className="stat-unit">只</span>
            </div>
          </div>
        </Col>
        <Col xs={12} sm={6}>
          <div className="panel stat-card" style={{ padding: '10px 12px', background: 'var(--panel-2)', border: '1px solid var(--border-soft)', borderRadius: 'var(--radius-sm)' }}>
            <div className="stat-label">公告证据累计</div>
            <div className="num stat-value" style={{ fontSize: 18, marginTop: 2 }}>
              {coverage?.eventsUpToDate ?? 0} <span className="stat-unit">条</span>
            </div>
          </div>
        </Col>
      </Row>

      <div style={{ marginTop: 12, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        <span className={`tag ${status?.marketPilotConnected ? 'tag-pass' : 'tag-fail'}`}>
          试点市场库：{status?.marketPilotConnected ? '已连接' : '未连接'}
        </span>
        <span className="tag tag-accent">1m 实盘执行：未放行 (试点研究)</span>
        <span className={`tag ${coverage?.quality === 'complete' ? 'tag-pass' : 'tag-warn'}`}>
          当日质量：{coverage?.quality || 'unknown'}
        </span>
        <span
          className="tag tag-neutral"
          style={{ maxWidth: '100%', whiteSpace: 'normal', height: 'auto', lineHeight: 1.4, padding: '4px 8px' }}
        >
          G0/G1/G2：{status?.gates.g0} / {status?.gates.g1} / {status?.gates.g2}
        </span>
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

/** 2. 每日候选与消息证据卡片 */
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
            <a onClick={() => onSelectStock(code6)} style={{ fontWeight: 600 }}>{r.name}</a>
            <span className="num" style={{ fontSize: 11, color: 'var(--text-dim)' }}>{r.securityId}</span>
          </Space>
        );
      },
    },
    {
      title: '入选',
      dataIndex: 'eligible',
      width: 95,
      render: (v: boolean, r: ShortTermCandidateItem) =>
        v ? <span className="tag tag-pass">#{r.rank} 入选</span> : <span className="tag tag-neutral">排除</span>,
    },
    {
      title: 'MA20趋势',
      dataIndex: 'ma20Pass',
      width: 115,
      render: (v: boolean | null | undefined, r: ShortTermCandidateItem) => {
        if (v === null || v === undefined) return <span className="tag tag-neutral">-</span>;
        return (
          <div>
            <span className={`tag ${v ? 'tag-pass' : 'tag-fail'}`}>{v ? '通过' : '走弱'}</span>
            {r.ma20Yuan ? <div className="num" style={{ fontSize: 11, color: 'var(--text-faint)', marginTop: 2 }}>MA20: {r.ma20Yuan}</div> : null}
          </div>
        );
      },
    },
    {
      title: '收盘(元)',
      dataIndex: 'closeYuan',
      width: 85,
      render: (v: number) => <span className="num" style={{ fontWeight: 600 }}>¥{v}</span>,
    },
    {
      title: '3日涨跌',
      dataIndex: 'ret3dPct',
      width: 95,
      render: (v: number) => (
        <span className={`num ${v >= 0 ? 'up' : 'down'}`} style={{ fontWeight: 600 }}>
          {v >= 0 ? `+${v.toFixed(2)}` : v.toFixed(2)}%
        </span>
      ),
    },
    {
      title: '量比',
      dataIndex: 'volRatio',
      width: 75,
      render: (v: number) => <span className="num">{v}</span>,
    },
    {
      title: '振幅位置',
      dataIndex: 'closeInRangePos',
      width: 90,
      render: (v: number) => <span className="num">{v}</span>,
    },
    {
      title: '板块与公告证据',
      dataIndex: 'latestNoticeTitle',
      render: (_: unknown, r: ShortTermCandidateItem) => (
        <div>
          <Space size={4} style={{ marginBottom: 2 }}>
            {r.boardName && <span className="tag tag-accent">{r.boardName}</span>}
            {r.eventCount > 0 && <span className="tag tag-neutral">公告 {r.eventCount} 条</span>}
          </Space>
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
      style={panelCardStyle}
      title={
        <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)', whiteSpace: 'normal', wordBreak: 'break-all' }}>
          2. 每日候选与消息证据（快照：{candidates?.snapshotId || '未生成'}，入选 {candidates?.eligibleCount ?? 0} / {candidates?.totalCount ?? 0}）
        </div>
      }
    >
      <Table
        rowKey={(r) => `${r.snapshotId}_${r.securityId}`}
        size="small"
        dataSource={candidates?.items || []}
        columns={columns}
        pagination={{ pageSize: 8, size: 'small' }}
        scroll={{ x: 760 }}
      />
    </Card>
  );
}

/** 3. 模拟账户与委托流水卡片 */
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
        <Card
          size="small"
          style={{ ...panelCardStyle, height: '100%' }}
          title={
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
              3. 模拟账户与 T+1 库存状态
            </span>
          }
        >
          {account ? (
            <>
              <Descriptions size="small" column={{ xs: 1, sm: 2 }} bordered>
                <Descriptions.Item label="账户净值">
                  <span className="num" style={{ fontWeight: 600 }}>{account.navYuan.toLocaleString()} 元</span>
                </Descriptions.Item>
                <Descriptions.Item label="可用现金">
                  <span className="num">{account.availableCashYuan.toLocaleString()} 元</span>
                </Descriptions.Item>
                <Descriptions.Item label="持仓市值">
                  <span className="num">{account.marketValueYuan.toLocaleString()} 元</span>
                </Descriptions.Item>
                <Descriptions.Item label="高水位回撤">
                  <span className={`tag ${account.paused ? 'tag-fail' : 'tag-accent'}`}>
                    {account.drawdownPct}% {account.paused ? '(已触发5%熔断)' : ''}
                  </span>
                </Descriptions.Item>
                <Descriptions.Item label="MA20大势过滤">
                  <span className={`tag ${account.enableMa20Filter ? 'tag-pass' : 'tag-neutral'}`}>
                    {account.enableMa20Filter ? '已开启' : '未开启'}
                  </span>
                </Descriptions.Item>
                <Descriptions.Item label="单笔止损阈值">
                  <span className={`tag ${account.stopLossPct ? 'tag-warn' : 'tag-neutral'}`}>
                    {account.stopLossPct ? `-${account.stopLossPct}%` : '未设置'}
                  </span>
                </Descriptions.Item>
              </Descriptions>
              <Table
                style={{ marginTop: 12 }}
                rowKey="lotId"
                size="small"
                pagination={false}
                scroll={{ x: 340 }}
                dataSource={account.lots}
                locale={{ emptyText: '当前期末空仓（已全部按期限平仓）' }}
                columns={[
                  { title: '标的', dataIndex: 'name' },
                  { title: '买入日', dataIndex: 'acquiredTradeDate', render: (d: string) => <span className="num">{d}</span> },
                  { title: '持仓/可卖', render: (_, r) => <span className="num">{r.qty} / {r.sellableQty}</span> },
                  {
                    title: '浮盈(元)',
                    dataIndex: 'unrealizedPnlYuan',
                    render: (v: number) => (
                      <span className={`num ${v >= 0 ? 'up' : 'down'}`} style={{ fontWeight: 600 }}>
                        {v >= 0 ? `+${v}` : v}
                      </span>
                    ),
                  },
                ]}
              />
            </>
          ) : (
            <div style={{ color: 'var(--text-dim)', padding: 24, textAlign: 'center' }}>
              暂无选中模拟运行账户
            </div>
          )}
        </Card>
      </Col>
      <Col xs={24} lg={14}>
        <Card
          size="small"
          style={{ ...panelCardStyle, height: '100%' }}
          title={
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
              4. 模拟委托与成交流水（最近 {orders.length} 笔）
            </span>
          }
        >
          <Table
            rowKey="orderId"
            size="small"
            dataSource={orders}
            pagination={{ pageSize: 6, size: 'small' }}
            scroll={{ x: 640 }}
            columns={[
              { title: '提交时间', dataIndex: 'submittedAt', width: 140, render: (v: string) => <span className="num">{v.slice(0, 16).replace('T', ' ')}</span> },
              { title: '标的', dataIndex: 'name', width: 90 },
              {
                title: '方向',
                dataIndex: 'side',
                width: 70,
                render: (s: string) => <span className={`tag ${s === 'BUY' ? 'tag-up' : 'tag-down'}`}>{s === 'BUY' ? '买入' : '卖出'}</span>,
              },
              { title: '数量', dataIndex: 'filledQty', width: 75, render: (v: number) => <span className="num">{v}</span> },
              { title: '成交价', dataIndex: 'avgFillPriceYuan', width: 85, render: (v: number) => <span className="num">¥{v}</span> },
              { title: '税费(元)', dataIndex: 'feeYuan', width: 80, render: (v: number) => <span className="num">{v}</span> },
              { title: '原因', dataIndex: 'reason' },
            ]}
          />
        </Card>
      </Col>
    </Row>
  );
}

/** 4. 研究评估结果与自动裁定卡片 */
export function OutcomesAndVerdictSection({
  outcomes,
  report,
}: {
  outcomes: ShortTermOutcomeItem[];
  report: ShortTermReportLatest | null;
}) {
  return (
    <Card
      size="small"
      style={panelCardStyle}
      title={
        <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)' }}>
          5. 研究评估结果与自动裁定
        </span>
      }
    >
      {report ? (
        <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
          <Col xs={12} sm={4}>
            <div className="panel stat-card" style={{ padding: '10px 12px', background: 'var(--panel-2)', border: '1px solid var(--border-soft)', borderRadius: 'var(--radius-sm)' }}>
              <div className="stat-label">总成交笔数</div>
              <div className="num stat-value" style={{ fontSize: 18, marginTop: 2 }}>
                {report.summary.totalTrades} <span className="stat-unit">笔</span>
              </div>
            </div>
          </Col>
          <Col xs={12} sm={4}>
            <div className="panel stat-card" style={{ padding: '10px 12px', background: 'var(--panel-2)', border: '1px solid var(--border-soft)', borderRadius: 'var(--radius-sm)' }}>
              <div className="stat-label">胜率</div>
              <div className="num stat-value" style={{ fontSize: 18, marginTop: 2 }}>
                {report.summary.winRatePct.toFixed(1)}%
              </div>
            </div>
          </Col>
          <Col xs={12} sm={4}>
            <div className="panel stat-card" style={{ padding: '10px 12px', background: 'var(--panel-2)', border: '1px solid var(--border-soft)', borderRadius: 'var(--radius-sm)' }}>
              <div className="stat-label">盈亏比(PF)</div>
              <div className="num stat-value" style={{ fontSize: 18, marginTop: 2, color: 'var(--warn)' }}>
                {report.summary.profitFactor.toFixed(2)}
              </div>
            </div>
          </Col>
          <Col xs={12} sm={6}>
            <div className="panel stat-card" style={{ padding: '10px 12px', background: 'var(--panel-2)', border: '1px solid var(--border-soft)', borderRadius: 'var(--radius-sm)' }}>
              <div className="stat-label">扣费净盈亏</div>
              <div className={`num stat-value ${report.summary.totalNetPnlYuan >= 0 ? 'up' : 'down'}`} style={{ fontSize: 18, marginTop: 2 }}>
                {report.summary.totalNetPnlYuan >= 0 ? `+${report.summary.totalNetPnlYuan.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : report.summary.totalNetPnlYuan.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} <span className="stat-unit">元</span>
              </div>
            </div>
          </Col>
          <Col xs={24} sm={6}>
            <div className="panel stat-card" style={{ padding: '10px 12px', background: 'var(--panel-2)', border: '1px solid var(--border-soft)', borderRadius: 'var(--radius-sm)' }}>
              <div className="stat-label" style={{ marginBottom: 4 }}>研究裁定结论</div>
              <div>
                <span
                  className={`tag ${report.verdict === 'candidate' ? 'tag-pass' : 'tag-warn'}`}
                  style={{ fontSize: 12, padding: '3px 10px' }}
                >
                  {report.verdict}
                </span>
              </div>
            </div>
          </Col>
        </Row>
      ) : null}

      {report?.checks?.length ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
          {report.checks.map((c) => (
            <span
              key={c.key}
              className={`tag ${c.passed ? 'tag-pass' : 'tag-fail'}`}
              style={{ maxWidth: '100%', whiteSpace: 'normal', height: 'auto', lineHeight: 1.4, padding: '3px 8px' }}
            >
              {c.passed ? '✓' : '✗'} {c.label}：{c.detail}
            </span>
          ))}
        </div>
      ) : null}

      <Table
        rowKey="outcomeId"
        size="small"
        dataSource={outcomes}
        pagination={{ pageSize: 6, size: 'small' }}
        scroll={{ x: 680 }}
        columns={[
          { title: '平仓日', dataIndex: 'tradeDate', width: 105, render: (d: string) => <span className="num">{d}</span> },
          { title: '标的', dataIndex: 'securityId', width: 110, render: (s: string) => <span className="num">{s}</span> },
          { title: '期限', dataIndex: 'horizon', width: 65, render: (h: number) => <span className="num">T+{h}</span> },
          { title: '口径', dataIndex: 'basis', width: 120 },
          {
            title: '净收益率',
            dataIndex: 'netReturnPct',
            width: 95,
            render: (v: number | null) =>
              v === null ? (
                '-'
              ) : (
                <span className={`num ${v >= 0 ? 'up' : 'down'}`} style={{ fontWeight: 600 }}>
                  {v >= 0 ? `+${v.toFixed(2)}` : v.toFixed(2)}%
                </span>
              ),
          },
          {
            title: '净盈亏(元)',
            dataIndex: 'netPnlYuan',
            width: 105,
            render: (pnl: number) => (
              <span className={`num ${pnl >= 0 ? 'up' : 'down'}`} style={{ fontWeight: 600 }}>
                {pnl >= 0 ? `+${pnl}` : pnl}
              </span>
            ),
          },
          { title: '状态', dataIndex: 'status', width: 85 },
        ]}
      />
    </Card>
  );
}
