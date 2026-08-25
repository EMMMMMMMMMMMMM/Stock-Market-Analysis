import { useMemo, useState } from 'react';
import { Modal, Form, InputNumber, Select, Switch, Popconfirm } from 'antd';
import { PlusOutlined, ThunderboltOutlined, CheckOutlined } from '@ant-design/icons';
import { antd } from '../antd-static';
import { useAlerts, type AlertEvent } from '../stores/alerts';
import { useWatchlist } from '../stores/watchlist';

const CONDITIONS = [
  '价格上穿', '价格跌破', '涨跌幅超', 'MACD 金叉', 'MACD 死叉',
  'KDJ 金叉', 'KDJ 死叉', 'RSI 超买', 'RSI 超卖', '量比异常', '涨停开板',
];

/** 预警中心 · 全局规则 + 触发时间线 */
export default function Alerts() {
  const { rules, events, addRule, toggleRule, removeRule, addEvent, markRead, markAllRead } = useAlerts();
  const stocks = useWatchlist((s) => s.stocks);
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm();

  const todayCount = useMemo(() => {
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return events.filter((e) => e.time.startsWith(today)).length;
  }, [events]);
  const unread = events.filter((e) => !e.read).length;

  const onSubmit = async () => {
    const v = await form.validateFields();
    const stock = stocks.find((s) => s.code === v.code);
    addRule({
      id: `r${Date.now()}`,
      code: v.code,
      name: stock?.name ?? v.code,
      condition: v.condition,
      threshold: v.threshold,
      enabled: true,
    });
    antd.message.success(`已创建 ${stock?.name ?? v.code} 的预警规则`);
    form.resetFields();
    setOpen(false);
  };

  /** 模拟触发一条预警（验证通知链路） */
  const mockTrigger = () => {
    if (rules.length === 0) {
      antd.message.warning('请先创建一条规则');
      return;
    }
    const rule = rules[Math.floor(Math.random() * rules.length)];
    const now = new Date();
    const timeStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${now.toTimeString().slice(0, 5)}`;
    const ev: AlertEvent = {
      id: `e${Date.now()}`,
      time: timeStr,
      code: rule.code,
      name: rule.name,
      level: 'warn',
      message: `${rule.name} ${rule.condition}${rule.threshold ?? ''} 条件触发（模拟）`,
      read: false,
    };
    addEvent(ev);
    antd.notification.open({
      title: `预警触发 · ${rule.name}`,
      description: ev.message,
      duration: 4,
    });
    antd.message.success('已模拟触发一条预警（见右上通知与时间线）');
  };

  return (
    <div className="page-wrap">
      <div className="dash-head">
        <div>
          <div className="page-title">预警中心</div>
          <div className="page-sub">全局规则管理与触发记录</div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="ghost-btn" onClick={mockTrigger}>
            <ThunderboltOutlined /> 模拟触发
          </button>
          <button className="ghost-btn" onClick={() => setOpen(true)}>
            <PlusOutlined /> 新建规则
          </button>
        </div>
      </div>

      {/* 统计概览 */}
      <div className="alert-stats">
        <div className="panel stat-card"><div className="stat-label">今日触发</div><div className="num stat-value up">{todayCount}</div></div>
        <div className="panel stat-card"><div className="stat-label">未读事件</div><div className="num stat-value" style={{ color: 'var(--accent)' }}>{unread}</div></div>
        <div className="panel stat-card"><div className="stat-label">启用规则</div><div className="num stat-value">{rules.filter((r) => r.enabled).length}</div></div>
        <div className="panel stat-card"><div className="stat-label">规则总数</div><div className="num stat-value">{rules.length}</div></div>
      </div>

      <div className="dash-grid-2">
        {/* 规则列表 */}
        <section className="panel sec">
          <div className="sec-title">预警规则</div>
          {rules.length === 0 ? (
            <div className="placeholder-box" style={{ padding: 20 }}>
              <p>暂无规则，点击「新建规则」创建</p>
            </div>
          ) : (
            <table className="rule-table">
              <thead><tr><th>股票</th><th>条件</th><th>状态</th><th>操作</th></tr></thead>
              <tbody>
                {rules.map((r) => (
                  <tr key={r.id}>
                    <td>{r.name} <span className="num" style={{ color: 'var(--text-faint)' }}>{r.code}</span></td>
                    <td>{r.condition}{r.threshold != null ? <span className="num"> {r.threshold}</span> : ''}</td>
                    <td><Switch size="small" checked={r.enabled} onChange={() => toggleRule(r.id)} /></td>
                    <td>
                      <Popconfirm title="删除该规则？" onConfirm={() => { removeRule(r.id); antd.message.success('已删除'); }}>
                        <button className="link-danger">删除</button>
                      </Popconfirm>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        {/* 触发时间线 */}
        <section className="panel sec">
          <div className="sec-title" style={{ justifyContent: 'space-between' }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>触发记录时间线</span>
            <button className="ghost-btn" style={{ padding: '2px 10px', fontSize: 12 }} onClick={markAllRead}>
              <CheckOutlined /> 全部已读
            </button>
          </div>
          {events.length === 0 ? (
            <div className="placeholder-box" style={{ padding: 20 }}>
              <p>暂无触发记录</p>
              <p className="ph-sub">可点击「模拟触发」验证通知链路</p>
            </div>
          ) : (
            <ul className="timeline">
              {events.map((e) => (
                <li key={e.id}>
                  <span className={`tl-dot ${e.level === 'critical' ? 'critical' : ''} ${e.level === 'warn' ? 'warn' : ''} ${e.read ? '' : 'unread'}`} />
                  <div className="tl-body">
                    <div className="tl-time num">{e.time} · {e.name}({e.code})</div>
                    <div className="tl-msg">{e.message}</div>
                  </div>
                  {!e.read && (
                    <button className="ghost-btn" style={{ padding: '2px 10px', fontSize: 12 }} onClick={() => markRead(e.id)}>已读</button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <Modal title="新建预警规则" open={open} onOk={onSubmit} onCancel={() => setOpen(false)} okText="创建" cancelText="取消">
        <Form form={form} layout="vertical">
          <Form.Item name="code" label="选择股票" rules={[{ required: true, message: '请选择股票' }]}>
            <Select
              showSearch
              optionFilterProp="label"
              placeholder="从自选股选择"
              options={stocks.map((s) => ({ value: s.code, label: `${s.name} (${s.code})` }))}
            />
          </Form.Item>
          <Form.Item name="condition" label="条件类型" rules={[{ required: true, message: '请选择条件' }]}>
            <Select options={CONDITIONS.map((c) => ({ value: c, label: c }))} placeholder="选择条件" />
          </Form.Item>
          <Form.Item name="threshold" label="阈值（价格/百分比类条件需填）">
            <InputNumber style={{ width: '100%' }} placeholder="如 52.50 或 5(%)" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
