import { useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Button, Modal, Form, InputNumber, Select } from 'antd';
import { ArrowLeftOutlined, BellOutlined } from '@ant-design/icons';
import KLineChart from '../components/KLineChart';
import { genKLine, genSignals, aggregateKLine, type Period } from '../mock/data';
import { lookupName } from '../mock/dict';
import { useWatchlist } from '../stores/watchlist';
import { indicatorReadouts } from '../mock/indicators';
import { getSector, getChain, getStockNews } from '../mock/sector';
import { useAlerts } from '../stores/alerts';
import { antd } from '../antd-static';

const PERIODS: { key: Period; label: string }[] = [
  { key: 'day', label: '日K' },
  { key: 'week', label: '周K' },
  { key: 'month', label: '月K' },
  { key: 'year', label: '年K' },
];

/** 个股详情 · 全景视图 */
export default function StockDetail() {
  const { code = '' } = useParams();
  const navigate = useNavigate();
  const { addRule } = useAlerts();
  const [period, setPeriod] = useState<Period>('day');
  const [alertOpen, setAlertOpen] = useState(false);
  const [form] = Form.useForm();

  const { stocks } = useWatchlist();
  const info = stocks.find((s) => s.code === code);
  const name = info?.name ?? lookupName(code) ?? code;
  const daily = useMemo(() => genKLine(code || '000000', 160, 50), [code]);
  const kline = useMemo(() => aggregateKLine(daily, period), [daily, period]);
  const signals = useMemo(() => genSignals(daily), [daily]);
  const readouts = useMemo(() => indicatorReadouts(daily), [daily]);
  const sector = getSector(code);
  const chain = getChain(sector.concepts);
  const news = getStockNews(code, name);
  const allEvents = useAlerts((s) => s.events);
  const stockEvents = allEvents.filter((e) => e.code === code);

  const addAlert = async () => {
    const v = await form.validateFields();
    addRule({
      id: `r${Date.now()}`,
      code, name,
      condition: v.condition,
      threshold: v.threshold,
      enabled: true,
    });
    antd.message.success(`已创建 ${name} 的预警规则`);
    setAlertOpen(false);
    form.resetFields();
  };

  return (
    <div className="page-wrap">
      {/* 头部：返回 + 股票信息 + 预警按钮 */}
      <div className="detail-head">
        <Button type="text" icon={<ArrowLeftOutlined />} onClick={() => navigate('/stock')} />
        <div>
          <div className="detail-title">
            {name} <span className="num detail-code">{code}</span>
            {info && (
              <span className={`num detail-price ${info.changePct >= 0 ? 'up' : 'down'}`}>
                {info.price.toFixed(2)}
                {' '}
                {info.changePct >= 0 ? '+' : ''}{info.changePct.toFixed(2)}%
              </span>
            )}
          </div>
          <div className="page-sub">{sector.index} · {sector.concepts.join(' / ')}</div>
        </div>
        <Button icon={<BellOutlined />} onClick={() => setAlertOpen(true)}>设预警</Button>
      </div>

      {/* K 线区 + 周期切换 */}
      <section className="panel sec" style={{ marginBottom: 16 }}>
        <div className="kline-head">
          <div className="sec-title" style={{ marginBottom: 0 }}>K 线走势 · B/S 信号</div>
          <div className="period-tabs">
            {PERIODS.map((p) => (
              <button
                key={p.key}
                className={`period-tab ${period === p.key ? 'active' : ''}`}
                onClick={() => setPeriod(p.key)}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>
        <div style={{ marginTop: 8 }}>
          <KLineChart key={period} data={kline} signals={signals} height={420} />
        </div>
      </section>

      {/* 指标解读 + 板块产业链 两栏 */}
      <div className="dash-grid-2">
        <section className="panel sec">
          <div className="sec-title">技术指标解读</div>
          <div className="ind-list">
            {readouts.map((r) => (
              <div className="ind-row" key={r.key}>
                <div className="ind-name">{r.name}</div>
                <div className="num ind-value">{r.value}</div>
                <span className={`tag ${r.tone === 'bull' ? 'tag-down' : r.tone === 'bear' ? 'tag-up' : 'tag-accent'}`}>
                  {r.state}
                </span>
              </div>
            ))}
          </div>
        </section>

        <section className="panel sec">
          <div className="sec-title">板块归属与上下游产业链</div>
          <div className="sector-badges">
            {sector.concepts.map((c) => (
              <span className="tag tag-accent" key={c}>{c}</span>
            ))}
            <span className={`num sector-pct ${sector.sectorChangePct >= 0 ? 'up' : 'down'}`}>
              板块今日 {sector.sectorChangePct >= 0 ? '+' : ''}{sector.sectorChangePct}%
            </span>
          </div>
          <div className="chain-flow">
            {chain.map((node, i) => (
              <div className="chain-node" key={node.stage}>
                <div className="chain-stage">{node.stage}</div>
                <div className="chain-title">{node.title}</div>
                <div className="chain-items">
                  {node.items.map((it) => <span key={it} className="chain-item">{it}</span>)}
                </div>
                {i < chain.length - 1 && <div className="chain-arrow">→</div>}
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* 消息面 + 该股预警记录 两栏 */}
      <div className="dash-grid-2" style={{ marginTop: 16 }}>
        <section className="panel sec">
          <div className="sec-title">个股消息面</div>
          <ul className="news-list">
            {news.map((n) => (
              <li key={n.time} className="news-item" style={{ alignItems: 'flex-start' }}>
                <span className="num news-time" style={{ width: 92 }}>{n.time}</span>
                <span className={`tag ${n.sentiment === 'bull' ? 'tag-up' : n.sentiment === 'bear' ? 'tag-down' : 'tag-accent'}`}>
                  {n.sentiment === 'bull' ? '利多' : n.sentiment === 'bear' ? '利空' : '中性'}
                </span>
                <span className="news-title">
                  {n.title}
                  <em className="news-src">{n.source}</em>
                </span>
              </li>
            ))}
          </ul>
        </section>

        <section className="panel sec">
          <div className="sec-title">该股预警与触发记录</div>
          {stockEvents.length === 0 ? (
            <div className="placeholder-box" style={{ padding: 20 }}>
              <p>暂无触发记录，点击右上角「设预警」创建规则</p>
            </div>
          ) : (
            <ul className="event-list">
              {stockEvents.map((e) => (
                <li key={e.id}>
                  <span className="num event-time">{e.time}</span>
                  <span className={`tag ${e.level === 'critical' ? 'tag-up' : e.level === 'warn' ? 'tag-warn' : 'tag-accent'}`}>
                    {e.level === 'critical' ? '重要' : e.level === 'warn' ? '警告' : '提示'}
                  </span>
                  <span>{e.message}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <Modal title={`设置预警 · ${name}`} open={alertOpen} onOk={addAlert} onCancel={() => setAlertOpen(false)} okText="创建" cancelText="取消">
        <Form form={form} layout="vertical">
          <Form.Item name="condition" label="条件类型" initialValue="价格上穿" rules={[{ required: true }]}>
            <Select options={['价格上穿', '价格跌破', '涨跌幅超', 'MACD 金叉', 'MACD 死叉', 'KDJ 金叉', 'KDJ 死叉', 'RSI 超买', 'RSI 超卖', '量比异常'].map((c) => ({ value: c, label: c }))} />
          </Form.Item>
          <Form.Item name="threshold" label="阈值（价格/百分比类条件需填）">
            <InputNumber style={{ width: '100%' }} placeholder="如 52.50" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
