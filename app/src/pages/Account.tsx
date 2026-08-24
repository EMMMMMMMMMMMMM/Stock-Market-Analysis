import { useEffect, useMemo, useState } from 'react';
import { Modal, Form, Input, InputNumber, Select, Popconfirm, Tabs } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { useAccount, calcFees, type TradeRecord } from '../stores/account';
import { useWatchlist } from '../stores/watchlist';
import { antd } from '../antd-static';

/** 账户与交易管理 */
export default function Account() {
  const { accounts, trades, loaded, loadAll, addAccount, removeAccount, addTrade, removeTrade } = useAccount();
  const { stocks } = useWatchlist();

  // 首次进入从本地数据服务拉取（数据存 data/account.json）
  useEffect(() => {
    loadAll().catch(() => {
      antd.message.error('本地数据服务未启动：请先运行 cd server && npm install && npm start');
    });
  }, [loadAll]);
  const [accOpen, setAccOpen] = useState(false);
  const [tradeOpen, setTradeOpen] = useState(false);
  const [accForm] = Form.useForm();
  const [tradeForm] = Form.useForm();

  /** 持仓汇总：按股票聚合买卖（含税费成本） */
  const positions = useMemo(() => {
    const map = new Map<string, { code: string; name: string; qty: number; cost: number }>();
    for (const t of trades) {
      const cur = map.get(t.code) ?? { code: t.code, name: t.name, qty: 0, cost: 0 };
      const fees = calcFees(t.direction, t.price, t.qty);
      const totalFees = fees.commission + fees.stampTax + fees.transferFee;
      if (t.direction === 'buy') {
        cur.cost += fees.amount + totalFees;
        cur.qty += t.qty;
      } else {
        // 卖出按移动平均摊减成本
        if (cur.qty > 0) {
          const avg = cur.cost / cur.qty;
          cur.cost -= avg * t.qty;
          cur.qty -= t.qty;
        }
      }
      map.set(t.code, cur);
    }
    return [...map.values()]
      .filter((p) => p.qty > 0)
      .map((p) => {
        const mock = stocks.find((w) => w.code === p.code);
        const price = mock?.price ?? 10;
        const avgCost = p.cost / p.qty;
        const pnl = (price - avgCost) * p.qty;
        return { ...p, avgCost: +avgCost.toFixed(3), price, pnl: +pnl.toFixed(2), market: +(price * p.qty).toFixed(2) };
      });
  }, [trades, stocks]);

  const totalMarket = positions.reduce((a, p) => a + p.market, 0);
  const totalPnl = positions.reduce((a, p) => a + p.pnl, 0);

  const onAddAccount = async () => {
    const v = await accForm.validateFields();
    try {
      await addAccount({
        id: `a${Date.now()}`, name: v.name,
        total: v.total ?? 0, available: v.available ?? 0, frozen: v.frozen ?? 0,
      });
      antd.message.success(`账户「${v.name}」已创建`);
    } catch {
      antd.message.error('保存失败：本地数据服务未启动');
    }
    accForm.resetFields();
    setAccOpen(false);
  };

  const onAddTrade = async () => {
    const v = await tradeForm.validateFields();
    const fees = calcFees(v.direction, v.price, v.qty);
    const t: TradeRecord = {
      id: `t${Date.now()}`, accountId: v.accountId, code: v.code, name: v.name,
      direction: v.direction, price: v.price, qty: v.qty,
      time: v.time || new Date().toISOString().slice(0, 16).replace('T', ' '),
      stampTax: +fees.stampTax.toFixed(2), commission: +fees.commission.toFixed(2), transferFee: +fees.transferFee.toFixed(2),
    };
    try {
      await addTrade(t);
      const feeSum = fees.commission + fees.stampTax + fees.transferFee;
      antd.message.success(`${v.direction === 'buy' ? '买入' : '卖出'}记录已保存，税费合计 ${feeSum.toFixed(2)} 元`);
    } catch {
      antd.message.error('保存失败：本地数据服务未启动');
    }
    tradeForm.resetFields();
    setTradeOpen(false);
  };

  const feePreview = Form.useWatch(['price'], tradeForm);
  const feeQty = Form.useWatch(['qty'], tradeForm);
  const feeDir = Form.useWatch(['direction'], tradeForm);
  const feeCalc = feePreview && feeQty ? calcFees(feeDir ?? 'buy', feePreview, feeQty) : null;

  return (
    <div className="page-wrap">
      <div className="dash-head">
        <div>
          <div className="page-title">账户与交易</div>
          <div className="page-sub">多账户资金 · 交易记录 · 税费自动计算 · 持仓汇总（本地文件存储 · 自动同步）</div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="ghost-btn" onClick={() => setTradeOpen(true)}><PlusOutlined /> 录入交易</button>
          <button className="ghost-btn" onClick={() => setAccOpen(true)}><PlusOutlined /> 新增账户</button>
        </div>
      </div>

      {/* 账户卡片 */}
      <div className="account-grid">
        {!loaded && (
          <div className="placeholder-box" style={{ gridColumn: '1 / -1', padding: 20 }}>
            <p>正在连接本地数据服务（server/ · 端口 3210）…</p>
          </div>
        )}
        {loaded && accounts.length === 0 && (
          <div className="placeholder-box" style={{ gridColumn: '1 / -1', padding: 20 }}>
            <p>暂无账户，点击「新增账户」创建你的券商账户</p>
          </div>
        )}
        {accounts.map((a) => (
          <div className="account-card panel" key={a.id}>
            <div className="account-name">
              {a.name}
              <Popconfirm title={`删除账户「${a.name}」？`} onConfirm={async () => { await removeAccount(a.id).catch(() => antd.message.error('删除失败：本地数据服务未启动')); antd.message.success('已删除'); }}>
                <button className="link-danger">删除</button>
              </Popconfirm>
            </div>
            <div className="account-nums">
              <div className="an"><span className="an-label">总资金</span><span className="num an-value">{a.total.toLocaleString()}</span></div>
              <div className="an"><span className="an-label">可用</span><span className="num an-value">{a.available.toLocaleString()}</span></div>
              <div className="an"><span className="an-label">冻结</span><span className="num an-value" style={{ color: 'var(--warn)' }}>{a.frozen.toLocaleString()}</span></div>
            </div>
          </div>
        ))}
      </div>

      {/* 合并总览 */}
      <div className="stat-grid">
        <div className="panel stat-card"><div className="stat-label">持仓市值合计</div><div className="num stat-value">{totalMarket.toLocaleString()}</div></div>
        <div className="panel stat-card"><div className="stat-label">浮动盈亏合计</div><div className={`num stat-value ${totalPnl >= 0 ? 'up' : 'down'}`}>{totalPnl >= 0 ? '+' : ''}{totalPnl.toLocaleString()}</div></div>
        <div className="panel stat-card"><div className="stat-label">交易笔数</div><div className="num stat-value">{trades.length}</div></div>
        <div className="panel stat-card"><div className="stat-label">持仓只数</div><div className="num stat-value">{positions.length}</div></div>
      </div>

      {/* 交易记录 / 持仓汇总 分 Tab 呈现 */}
      <div className="panel sec">
        <Tabs
          defaultActiveKey="trades"
          items={[
            {
              key: 'trades',
              label: `交易记录（${trades.length}）`,
              children: trades.length === 0 ? (
                <div className="placeholder-box" style={{ padding: 20 }}><p>暂无交易，点击「录入交易」</p></div>
              ) : (
                <table className="pos-table">
                  <thead><tr><th>时间</th><th>股票</th><th>方向</th><th className="num">价格</th><th className="num">数量</th><th>税费明细</th><th></th></tr></thead>
                  <tbody>
                    {trades.map((t) => {
                      const acc = accounts.find((a) => a.id === t.accountId);
                      return (
                        <tr key={t.id}>
                          <td className="num" style={{ fontSize: 12 }}>{t.time}</td>
                          <td>{t.name}</td>
                          <td>
                            <span className={`tag ${t.direction === 'buy' ? 'tag-up' : 'tag-down'}`}>
                              {t.direction === 'buy' ? '买入' : '卖出'}
                            </span>
                          </td>
                          <td className="num">{t.price.toFixed(2)}</td>
                          <td className="num">{t.qty}</td>
                          <td>
                            <div className="fee-detail num">
                              <span>佣金 {(t.commission ?? 0).toFixed(2)}</span>
                              <span>印花 {(t.stampTax ?? 0).toFixed(2)}</span>
                              <span>过户 {(t.transferFee ?? 0).toFixed(2)}</span>
                            </div>
                          </td>
                          <td>
                            <Popconfirm title="删除该记录？" onConfirm={async () => { await removeTrade(t.id).catch(() => antd.message.error('删除失败：本地数据服务未启动')); antd.message.success('已删除'); }}>
                              <button className="link-danger">删</button>
                            </Popconfirm>
                            {acc && <div style={{ fontSize: 11, color: 'var(--text-faint)' }}>{acc.name}</div>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ),
            },
            {
              key: 'positions',
              label: `持仓汇总（${positions.length}）`,
              children: positions.length === 0 ? (
                <div className="placeholder-box" style={{ padding: 20 }}><p>暂无持仓</p></div>
              ) : (
                <>
                  <table className="pos-table">
                    <thead><tr><th>股票</th><th className="num">数量</th><th className="num">成本价</th><th className="num">现价</th><th className="num">浮动盈亏</th><th className="num">市值</th><th className="num">占比</th></tr></thead>
                    <tbody>
                      {positions.map((p) => (
                        <tr key={p.code}>
                          <td>{p.name}</td>
                          <td className="num">{p.qty}</td>
                          <td className="num">{p.avgCost.toFixed(3)}</td>
                          <td className="num">{p.price.toFixed(2)}</td>
                          <td className={`num ${p.pnl >= 0 ? 'up' : 'down'}`}>{p.pnl >= 0 ? '+' : ''}{p.pnl.toFixed(2)}</td>
                          <td className="num">{p.market.toLocaleString()}</td>
                          <td className="num">{((p.market / totalMarket) * 100).toFixed(1)}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p style={{ fontSize: 12, color: 'var(--text-faint)', marginTop: 10 }}>
                    税费标准：印花税卖出 0.05% · 佣金万 2.5（最低 5 元）· 过户费 0.001%
                  </p>
                </>
              ),
            },
          ]}
        />
      </div>

      {/* 新增账户弹窗 */}
      <Modal title="新增账户" open={accOpen} onOk={onAddAccount} onCancel={() => setAccOpen(false)} okText="创建" cancelText="取消">
        <Form form={accForm} layout="vertical">
          <Form.Item name="name" label="账户名称" rules={[{ required: true, message: '请输入名称' }]}>
            <Input placeholder="如 华泰证券主账户" />
          </Form.Item>
          <Form.Item name="total" label="总资金（元）" initialValue={100000}>
            <InputNumber style={{ width: '100%' }} min={0} />
          </Form.Item>
          <Form.Item name="available" label="可用资金（元）" initialValue={100000}>
            <InputNumber style={{ width: '100%' }} min={0} />
          </Form.Item>
          <Form.Item name="frozen" label="冻结资金（元）" initialValue={0}>
            <InputNumber style={{ width: '100%' }} min={0} />
          </Form.Item>
        </Form>
      </Modal>

      {/* 录入交易弹窗 */}
      <Modal title="录入交易" open={tradeOpen} onOk={onAddTrade} onCancel={() => setTradeOpen(false)} okText="保存" cancelText="取消">
        <Form form={tradeForm} layout="vertical" initialValues={{ direction: 'buy' }}>
          <Form.Item name="accountId" label="关联账户" rules={[{ required: true, message: '请选择账户' }]}>
            <Select options={accounts.map((a) => ({ value: a.id, label: a.name }))} placeholder={accounts.length ? '选择账户' : '请先创建账户'} />
          </Form.Item>
          <Form.Item name="code" label="选择股票" rules={[{ required: true, message: '请选择股票' }]}>
            <Select
              showSearch optionFilterProp="label"
              options={stocks.map((s) => ({ value: s.code, label: `${s.name} (${s.code})` }))}
              onSelect={(_, opt) => {
                const stock = stocks.find((s) => s.code === opt.value);
                if (stock) tradeForm.setFieldsValue({ name: stock.name, price: stock.price });
              }}
            />
          </Form.Item>
          <Form.Item name="name" hidden rules={[{ required: true }]}><Input /></Form.Item>
          <div style={{ display: 'flex', gap: 12 }}>
            <Form.Item name="direction" label="方向" rules={[{ required: true }]} style={{ width: 100 }}>
              <Select options={[{ value: 'buy', label: '买入' }, { value: 'sell', label: '卖出' }]} />
            </Form.Item>
            <Form.Item name="price" label="价格" rules={[{ required: true, message: '必填' }]} style={{ flex: 1 }}>
              <InputNumber style={{ width: '100%' }} min={0.01} step={0.01} />
            </Form.Item>
            <Form.Item name="qty" label="数量（股）" rules={[{ required: true, message: '必填' }]} style={{ flex: 1 }}>
              <InputNumber style={{ width: '100%' }} min={100} step={100} />
            </Form.Item>
          </div>
          <Form.Item name="time" label="成交时间" extra="留空则自动使用当前时间">
            <Input placeholder="如 2026-08-24 10:30" />
          </Form.Item>
          {feeCalc && (
            <div className="panel" style={{ padding: '8px 12px', fontSize: 12, color: 'var(--text-dim)' }}>
              税费预估：佣金 <span className="num">{feeCalc.commission.toFixed(2)}</span>
              {' '}+ 印花税 <span className="num">{feeCalc.stampTax.toFixed(2)}</span>
              {' '}+ 过户费 <span className="num">{feeCalc.transferFee.toFixed(2)}</span>
              {' '}= <span className="num" style={{ color: 'var(--warn)' }}>{(feeCalc.commission + feeCalc.stampTax + feeCalc.transferFee).toFixed(2)} 元</span>
            </div>
          )}
        </Form>
      </Modal>
    </div>
  );
}
