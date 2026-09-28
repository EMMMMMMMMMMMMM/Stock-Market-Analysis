import { useEffect, useMemo, useState } from 'react';
import { Modal, Form, Input, InputNumber, Select, Switch, Popconfirm, Button } from 'antd';
import { PlusOutlined, ThunderboltOutlined, CheckOutlined, SendOutlined, ReloadOutlined } from '@ant-design/icons';
import { antd } from '../antd-static';
import { useAlerts, type AlertEvent } from '../stores/alerts';
import { useWatchlist } from '../stores/watchlist';
import { fetchPushConfig, savePushConfig, testPush, type PushConfig } from '../api/push';
import { fetchEngineStatus, engineScan, fmtScanTime, type EngineStatus } from '../api/engine';

const CONDITIONS = [
  '价格上穿', '价格跌破', '涨跌幅超', 'MACD 金叉', 'MACD 死叉',
  'KDJ 金叉', 'KDJ 死叉', 'RSI 超买', 'RSI 超卖', '量比异常', '涨停开板',
];

/** 扫描类型文案 */
const SCAN_LABEL: Record<string, string> = {
  intraday: '盘中扫描',
  close: '收盘扫描',
  report: '盘后日报',
  all: '全量扫描',
};

/**
 * 服务端引擎状态卡（P3-1d）：运行状态 / 上次扫描 / 今日推送 / 手动触发扫描
 * 引擎与浏览器页面解耦：页面关闭时由 server 端 60s 轮询继续盯盘
 */
function EngineCard() {
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [scanning, setScanning] = useState<string | null>(null);

  const load = () => {
    fetchEngineStatus().then(setStatus).catch(() => setStatus(null));
  };

  useEffect(() => {
    load();
    const timer = setInterval(load, 30_000);
    return () => clearInterval(timer);
  }, []);

  const onScan = async (type: 'intraday' | 'close' | 'report' | 'all') => {
    setScanning(type);
    try {
      await engineScan(type);
      antd.message.success(`${SCAN_LABEL[type]}完成（结果已写入事件流/日报）`);
      load();
    } catch (e) {
      antd.message.error(`${SCAN_LABEL[type]}失败：${(e as Error).message}`);
    } finally {
      setScanning(null);
    }
  };

  const ok = status?.available === true;
  return (
    <section className="panel sec" style={{ marginBottom: 16 }}>
      <div className="sec-title" style={{ justifyContent: 'space-between' }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          服务端常驻引擎
          <span className={`tag ${ok ? (status?.started ? 'tag-up' : 'tag-warn') : 'tag-warn'}`}>
            {ok ? (status?.started ? '运行中' : '已加载未启动') : '不可用'}
          </span>
          {ok && <span className="tag tag-accent">{status?.marketOpen ? '盘中 · 60s 轮询' : '盘外待命'}</span>}
        </span>
        <span style={{ display: 'flex', gap: 8 }}>
          <button className="ghost-btn" style={{ padding: '2px 10px', fontSize: 12 }} onClick={load}>
            <ReloadOutlined /> 刷新
          </button>
          {(['intraday', 'close', 'report'] as const).map((t) => (
            <button
              key={t}
              className="ghost-btn"
              style={{ padding: '2px 10px', fontSize: 12 }}
              disabled={!ok || scanning != null}
              onClick={() => onScan(t)}
            >
              {scanning === t ? '扫描中…' : `手动${SCAN_LABEL[t]}`}
            </button>
          ))}
        </span>
      </div>
      {!ok ? (
        <div className="placeholder-box" style={{ padding: 16 }}>
          <p>{status ? status.reason : '本地数据服务未启动（cd server && npm start），引擎状态不可查'}</p>
          <p className="ph-sub">引擎需 Node ≥23.6（原生 TS 剥离加载前端指标源码）；不可用时预警仍由浏览器引擎评估</p>
        </div>
      ) : (
        <div className="alert-stats" style={{ marginBottom: 0 }}>
          <div className="panel stat-card"><div className="stat-label">上次盘中扫描</div><div className="num stat-value" style={{ fontSize: 18 }}>{fmtScanTime(status?.lastScan?.intraday)}</div></div>
          <div className="panel stat-card"><div className="stat-label">上次收盘扫描</div><div className="num stat-value" style={{ fontSize: 18 }}>{fmtScanTime(status?.lastScan?.close)}</div></div>
          <div className="panel stat-card"><div className="stat-label">今日引擎推送</div><div className="num stat-value up">{status?.pushedToday ?? 0}</div></div>
          <div className="panel stat-card"><div className="stat-label">交易日 / Node</div><div className="num stat-value" style={{ fontSize: 18 }}>{status?.tradingDay ? '是' : '否'} · {status?.node}</div></div>
        </div>
      )}
      {ok && status?.lastError && (
        <p style={{ fontSize: 12, color: 'var(--text-faint)', margin: '8px 0 0' }}>
          最近异常：{status.lastError}（扫描统计：盘中 {status.stats?.intradayScans ?? 0} 次 · 收盘 {status.stats?.closeScans ?? 0} 次 · 日报 {status.stats?.reports ?? 0} 期）
        </p>
      )}
    </section>
  );
}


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

  /* ---- 推送设置（P2-5：Server酱微信 / SMTP 邮件，配置存服务端 data/push.json） ---- */
  const [pushOpen, setPushOpen] = useState(false);
  const [pushCfg, setPushCfg] = useState<PushConfig | null>(null);
  const [pushSaving, setPushSaving] = useState(false);
  const [pushTesting, setPushTesting] = useState(false);
  const [pushForm] = Form.useForm();
  const pushChannel = Form.useWatch('channel', pushForm);

  // 挂载即读取推送状态（服务未启动时保持 null，按钮仍可点开并提示）
  useEffect(() => {
    fetchPushConfig().then(setPushCfg).catch(() => setPushCfg(null));
  }, []);

  const openPushModal = async () => {
    setPushOpen(true);
    try {
      const cfg = pushCfg ?? (await fetchPushConfig());
      setPushCfg(cfg);
      pushForm.setFieldsValue({
        enabled: cfg.enabled,
        channel: cfg.channel,
        key: cfg.serverchan.key,
        host: cfg.smtp.host,
        port: cfg.smtp.port,
        user: cfg.smtp.user,
        pass: cfg.smtp.pass,
        from: cfg.smtp.from,
        to: cfg.smtp.to,
      });
    } catch {
      antd.message.error('本地数据服务未启动，无法读取推送配置');
    }
  };

  /** 表单值 → PushConfig（端口缺省 465） */
  const buildConfig = (v: Record<string, unknown>): PushConfig => ({
    enabled: v.enabled === true,
    channel: (v.channel as PushConfig['channel']) ?? 'serverchan',
    serverchan: { key: String(v.key ?? '') },
    smtp: {
      host: String(v.host ?? ''), port: Number(v.port) || 465,
      user: String(v.user ?? ''), pass: String(v.pass ?? ''),
      from: String(v.from ?? ''), to: String(v.to ?? ''),
    },
  });

  const onSavePush = async () => {
    const v = await pushForm.validateFields();
    setPushSaving(true);
    try {
      const cfg = await savePushConfig(buildConfig(v));
      setPushCfg(cfg);
      antd.message.success(cfg.enabled ? '推送设置已保存，预警触发时会推送' : '推送设置已保存（当前未开启）');
      setPushOpen(false);
    } catch (e) {
      antd.message.error(`保存失败：${(e as Error).message}`);
    } finally {
      setPushSaving(false);
    }
  };

  /** 测试发送：先保存当前表单，再调用服务端测试接口（其读取已保存配置） */
  const onTestPush = async () => {
    const v = await pushForm.validateFields().catch(() => null);
    if (!v) return;
    setPushTesting(true);
    try {
      const cfg = await savePushConfig(buildConfig(v));
      setPushCfg(cfg);
      await testPush();
      antd.message.success('测试推送已发出，请到微信服务号 / 收件箱查收');
    } catch (e) {
      antd.message.error(`测试失败：${(e as Error).message}`);
    } finally {
      setPushTesting(false);
    }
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
          <button className="ghost-btn" onClick={openPushModal}>
            <SendOutlined /> 推送设置{pushCfg?.enabled ? <span style={{ color: 'var(--up)' }}>·已开启</span> : null}
          </button>
          <button className="ghost-btn" onClick={() => setOpen(true)}>
            <PlusOutlined /> 新建规则
          </button>
        </div>
      </div>

      {/* 服务端常驻引擎状态卡（P3-1d）：页面关闭后引擎仍在服务端盯盘 */}
      <EngineCard />

      {/* 统计概览 */}
      <div className="alert-stats">
        <div className="panel stat-card"><div className="stat-label">今日触发</div><div className="num stat-value up">{todayCount}</div></div>
        <div className="panel stat-card"><div className="stat-label">未读事件</div><div className="num stat-value" style={{ color: 'var(--accent)' }}>{unread}</div></div>
        <div className="panel stat-card"><div className="stat-label">启用规则</div><div className="num stat-value">{rules.filter((r) => r.enabled).length}</div></div>
        <div className="panel stat-card"><div className="stat-label">规则总数</div><div className="num stat-value">{rules.length}</div></div>
      </div>

      <div className="dash-grid-2 alert-list-grid">
        {/* 规则列表 */}
        <section className="panel sec">
          <div className="sec-title">预警规则</div>
          <div className="alert-scroll" role="region" aria-label="预警规则列表" tabIndex={0}>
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
          </div>
        </section>

        {/* 触发时间线 */}
        <section className="panel sec">
          <div className="sec-title" style={{ justifyContent: 'space-between' }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>触发记录时间线</span>
            <button className="ghost-btn" style={{ padding: '2px 10px', fontSize: 12 }} onClick={markAllRead}>
              <CheckOutlined /> 全部已读
            </button>
          </div>
          <div className="alert-scroll" role="region" aria-label="触发记录列表" tabIndex={0}>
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
          </div>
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

      {/* 推送设置：Server酱（微信）/ SMTP（邮件），配置由本地服务持久化 */}
      <Modal
        title="推送设置（微信 / 邮件）"
        open={pushOpen}
        onOk={onSavePush}
        onCancel={() => setPushOpen(false)}
        okText="保存"
        cancelText="取消"
        confirmLoading={pushSaving}
      >
        <Form form={pushForm} layout="vertical" initialValues={{ enabled: false, channel: 'serverchan', port: 465 }}>
          <Form.Item name="enabled" label="开启推送" valuePropName="checked" extra="开启后，预警引擎触发规则时会向所选渠道推送（应用内通知不受影响）">
            <Switch />
          </Form.Item>
          <Form.Item name="channel" label="推送渠道" rules={[{ required: true, message: '请选择渠道' }]}>
            <Select
              options={[
                { value: 'serverchan', label: 'Server酱（推送到微信服务号）' },
                { value: 'smtp', label: '邮件（SMTP）' },
              ]}
            />
          </Form.Item>
          {pushChannel === 'smtp' ? (
            <>
              <Form.Item name="host" label="SMTP 服务器" rules={[{ required: true, message: '请填写服务器地址' }]}>
                <Input placeholder="如 smtp.qq.com / smtp.163.com" />
              </Form.Item>
              <Form.Item name="port" label="端口（465 走 SSL）">
                <InputNumber style={{ width: '100%' }} placeholder="465" min={1} max={65535} />
              </Form.Item>
              <Form.Item name="user" label="账号" rules={[{ required: true, message: '请填写发件账号' }]}>
                <Input placeholder="发件邮箱账号" />
              </Form.Item>
              <Form.Item name="pass" label="密码 / 授权码" rules={[{ required: true, message: '请填写密码或授权码' }]}>
                <Input.Password placeholder="QQ/163 等须使用 SMTP 授权码而非登录密码" />
              </Form.Item>
              <Form.Item name="from" label="发件人（可留空，默认用账号）">
                <Input placeholder="如 StockRadar <you@qq.com>" />
              </Form.Item>
              <Form.Item name="to" label="收件人邮箱" rules={[{ required: true, message: '请填写收件邮箱' }]}>
                <Input placeholder="接收预警的邮箱" />
              </Form.Item>
            </>
          ) : (
            <Form.Item
              name="key"
              label="Server酱 SendKey"
              rules={[{ required: true, message: '请填写 SendKey' }]}
              extra="在 sct.ftqq.com 免费申请；消息将推送到微信「方糖」服务号"
            >
              <Input placeholder="SCT..." />
            </Form.Item>
          )}
        </Form>
        <Button loading={pushTesting} onClick={onTestPush} block>
          测试发送（先保存当前填写，再发送一条测试消息）
        </Button>
      </Modal>
    </div>
  );
}
