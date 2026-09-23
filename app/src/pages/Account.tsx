import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Modal, Form, Input, InputNumber, Select, Popconfirm, Tabs, Button, DatePicker, TimePicker } from 'antd';
import dayjs from 'dayjs';
import { PlusOutlined, SettingOutlined, ReloadOutlined, DownloadOutlined, UploadOutlined } from '@ant-design/icons';
import { useAccount, calcFees, computePositions, type TradeRecord } from '../stores/account';
import { useFeeConfig, DEFAULT_FEE, type FeeConfig } from '../stores/fees';
import { useWatchlist } from '../stores/watchlist';
import { useWorkbench } from '../stores/workbench';
import { fetchQuotes, isMarketOpen, type LiveQuote } from '../api/market';
import { todayStr } from '../api/workbench';
import { resolveBase, buildStructuredPlanClosurePatch } from '../core/executionLedger';
import { recordTelemetryMetric } from '../core/telemetry';
import { downloadTradesCsv, parseTradesCsv } from '../utils/csv';
import { antd } from '../antd-static';
import SideHedgePanel from '../components/SideHedgePanel';
import PortfolioRiskPanel from '../components/PortfolioRiskPanel';
import SurgeDayBadge from '../components/SurgeDayBadge';
import TradePlanSelect, { isExecutablePlan } from '../components/TradePlanSelect';
import ExecLedgerPanel from '../components/ExecLedgerPanel';

/** 账户与交易管理 */
export default function Account() {
  const { accounts, trades, loaded, loadAll, addAccount, removeAccount, addTrade, removeTrade } = useAccount();
  const { stocks } = useWatchlist();
  const { plans, loaded: wbLoaded, loadAll: wbLoadAll, reload: wbReload, updatePlan } = useWorkbench();

  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');
  const targetTab = tabParam === 'execLedger' ? 'execution' : (tabParam || 'trades');
  const [activeTab, setActiveTab] = useState(targetTab);

  useEffect(() => {
    const current = tabParam === 'execLedger' ? 'execution' : (tabParam || 'trades');
    if (current && current !== activeTab) {
      setActiveTab(current);
    }
  }, [tabParam, activeTab]);

  // 首次进入从本地数据服务拉取（数据存 data/account.json）；工作台计划并行拉取（P2 执行台账关联用）
  // 任一数据源失败记录失败态（执行偏差 Tab 显示重试），不再永久吞掉卡 loading
  const [accFailed, setAccFailed] = useState(false);
  const [wbFailed, setWbFailed] = useState(false);
  useEffect(() => {
    loadAll().catch(() => {
      antd.message.error('本地数据服务未启动：请先运行 cd server && npm install && npm start');
      setAccFailed(true);
    });
    wbLoadAll().catch(() => setWbFailed(true));   // 计划拉取失败仅影响台账 Tab 失败态，不弹全局错误
  }, [loadAll, wbLoadAll]);

  /** 执行偏差 Tab 失败重试：账户与工作台并行重拉（失败可能来自任一数据源） */
  const retryExecData = () => {
    setAccFailed(false);
    setWbFailed(false);
    loadAll().catch(() => setAccFailed(true));
    wbReload().catch(() => setWbFailed(true));
  };

  const [accOpen, setAccOpen] = useState(false);
  const [tradeOpen, setTradeOpen] = useState(false);
  const [feeOpen, setFeeOpen] = useState(false);
  const [accForm] = Form.useForm();
  const [tradeForm] = Form.useForm();
  const [feeForm] = Form.useForm();
  const { fee, setFee, resetFee } = useFeeConfig();

  /** 持仓涉及的股票代码集合（净数量 > 0），用于实时行情轮询 */
  const holdingCodes = useMemo(() => {
    const qtyMap = new Map<string, number>();
    for (const t of trades) {
      const cur = (qtyMap.get(t.code) ?? 0) + (t.direction === 'buy' ? t.qty : -t.qty);
      qtyMap.set(t.code, cur);
    }
    return [...qtyMap.entries()].filter(([, q]) => q > 0).map(([c]) => c);
  }, [trades]);
  /** 待执行引擎计划代码（P2 台账：录入成交时锁定执行日开盘价基准需要实时行情 open） */
  const execPlanCodes = useMemo(
    () => [...new Set(plans.filter(isExecutablePlan).map((p) => p.code).filter((c): c is string => !!c))],
    [plans],
  );
  const codesKey = useMemo(
    () => [...new Set([...holdingCodes, ...execPlanCodes])].join(','),
    [holdingCodes, execPlanCodes],
  );

  /** 持仓实时行情：挂载即拉一次，之后盘中 30s 轮询；失败保留上轮数据 */
  const [liveQuotes, setLiveQuotes] = useState<Record<string, LiveQuote>>({});
  const [quoteTime, setQuoteTime] = useState<Date | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  useEffect(() => {
    if (!codesKey) return;
    const codes = codesKey.split(',');
    let timer: number | undefined;
    const pull = () => {
      setQuoteLoading(true);
      fetchQuotes(codes)
        .then((q) => { setLiveQuotes(q); setQuoteTime(new Date()); })
        .catch(() => {/* 拉取失败保留上轮数据 */ })
        .finally(() => setQuoteLoading(false));
    };
    pull();
    timer = window.setInterval(() => { if (isMarketOpen()) pull(); }, 30_000);
    return () => window.clearInterval(timer);
  }, [codesKey]);

  /** 持仓汇总：共用聚合函数（含税费成本）；现价优先真实行情，缺失回退自选/兜底 */
  const positions = useMemo(
    () => computePositions(trades, stocks, liveQuotes, fee),
    [trades, stocks, liveQuotes, fee],
  );

  const totalMarket = positions.reduce((a, p) => a + p.market, 0);
  const totalPnl = positions.reduce((a, p) => a + p.pnl, 0);
  const realCount = positions.filter((p) => p.real).length;
  const fmtTime = quoteTime ? quoteTime.toLocaleTimeString('zh-CN', { hour12: false }) : null;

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
    const fees = calcFees(v.direction, v.price, v.qty, fee);
    const plan = plans.find((p) => p.id === v.planId);
    // 基准价当场锁定（开盘价闭环：当前行情 open 仅执行日当天可用，防事后回算历史开盘价）
    const liveOpen = plan && plan.execDate === todayStr() ? liveQuotes[v.code]?.open : undefined;
    const base = plan ? resolveBase(plan, { liveOpen, liveDate: todayStr() }) : null;
    const t: TradeRecord = {
      id: `t${Date.now()}`, accountId: v.accountId, code: v.code, name: v.name,
      direction: v.direction, price: v.price, qty: v.qty,
      time: `${v.date.format('YYYY-MM-DD')}${v.clock ? ` ${v.clock.format('HH:mm')}` : ''}`,
      stampTax: +fees.stampTax.toFixed(2), commission: +fees.commission.toFixed(2), transferFee: +fees.transferFee.toFixed(2),
      planId: plan?.id,
      planPrice: plan?.planPrice,
      basePrice: base?.basePrice,
      baseSource: base?.baseSource,
      baseDate: base?.baseDate,
    };
    try {
      await addTrade(t);
      // 关联计划闭环：同步标记 execStatus='filled'、done=true，执行日当天无 execOpen 时回写开盘价
      if (plan) {
        const patch = buildStructuredPlanClosurePatch('filled', {
          liveOpen: plan.execOpen == null && liveOpen != null && liveOpen > 0 ? liveOpen : undefined,
        });
        updatePlan(plan.id, patch).catch(() => {
          recordTelemetryMetric('closureActionFails');
          /* 回写失败不阻塞成交保存，引擎快照兜底 */
        });
      }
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
  const feeCalc = feePreview && feeQty ? calcFees(feeDir ?? 'buy', feePreview, feeQty, fee) : null;

  /** 打开费率设置弹窗：内部小数换算为界面展示单位（佣金/印花/过户按 %） */
  const openFeeModal = () => {
    feeForm.setFieldsValue({
      commissionRate: +(fee.commissionRate * 100).toFixed(5),
      commissionMin: fee.commissionMin,
      stampTaxRate: +(fee.stampTaxRate * 100).toFixed(5),
      transferRate: +(fee.transferRate * 100).toFixed(5),
    });
    setFeeOpen(true);
  };

  const onSaveFee = async () => {
    const v = await feeForm.validateFields();
    const next: FeeConfig = {
      commissionRate: v.commissionRate / 100,
      commissionMin: v.commissionMin ?? DEFAULT_FEE.commissionMin,
      stampTaxRate: v.stampTaxRate / 100,
      transferRate: v.transferRate / 100,
    };
    setFee(next);
    setFeeOpen(false);
    antd.message.success('费率已生效：新录入交易按新费率计算，历史记录与持仓成本不变');
  };

  const onResetFee = () => {
    resetFee();
    feeForm.setFieldsValue({
      commissionRate: +(DEFAULT_FEE.commissionRate * 100).toFixed(5),
      commissionMin: DEFAULT_FEE.commissionMin,
      stampTaxRate: +(DEFAULT_FEE.stampTaxRate * 100).toFixed(5),
      transferRate: +(DEFAULT_FEE.transferRate * 100).toFixed(5),
    });
    antd.message.success('已恢复 A 股现行默认费率');
  };

  /** 手动刷新持仓行情（与 30s 自动轮询同源） */
  const refreshQuotes = () => {
    if (!codesKey) return;
    setQuoteLoading(true);
    fetchQuotes(codesKey.split(','))
      .then((q) => { setLiveQuotes(q); setQuoteTime(new Date()); })
      .catch(() => antd.message.error('行情拉取失败，稍后自动重试'))
      .finally(() => setQuoteLoading(false));
  };

  /** 导入导出（P2-2）：CSV 与账户页同源，账户名缺失自动创建 */
  const fileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);

  const onExport = () => {
    if (trades.length === 0) {
      antd.message.info('暂无交易记录可导出');
      return;
    }
    downloadTradesCsv(trades, (id) => accounts.find((a) => a.id === id)?.name ?? '');
    antd.message.success(`已导出 ${trades.length} 笔交易记录（CSV）`);
  };

  const onImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // 允许重复选择同一文件
    if (!file) return;
    setImporting(true);
    try {
      const { trades: parsed, errors } = parseTradesCsv(await file.text());
      const fails = [...errors];
      if (parsed.length === 0) {
        antd.notification.error({ title: '导入失败', description: fails[0] ?? '文件中没有可识别的交易行' });
        return;
      }
      // 账户名 → id 映射；导入中出现新账户名则自动创建
      const nameToId = new Map(accounts.map((a) => [a.name, a.id] as const));
      let ok = 0;
      for (let i = 0; i < parsed.length; i++) {
        const p = parsed[i];
        let accId: string | undefined = nameToId.get(p.accountName);
        if (!accId) {
          if (!p.accountName) {
            if (accounts.length === 0 && nameToId.size === 0) {
              fails.push(`第 ${i + 1} 条（${p.code}）：账户为空且系统无账户`);
              continue;
            }
            accId = accounts[0]?.id ?? [...nameToId.values()][0];
          } else {
            const newAcc = { id: `a${Date.now()}_${i}`, name: p.accountName, total: 0, available: 0, frozen: 0 };
            try {
              await addAccount(newAcc);
              nameToId.set(p.accountName, newAcc.id);
              accId = newAcc.id;
            } catch {
              fails.push(`第 ${i + 1} 条（${p.code}）：账户「${p.accountName}」创建失败`);
              continue;
            }
          }
        }
        try {
          await addTrade({
            id: `t${Date.now()}_${i}`, accountId: accId, code: p.code, name: p.name,
            direction: p.direction, price: p.price, qty: p.qty, time: p.time,
            stampTax: p.stampTax, commission: p.commission, transferFee: p.transferFee,
          });
          ok += 1;
        } catch {
          fails.push(`第 ${i + 1} 条（${p.code} ${p.time}）：保存失败`);
        }
      }
      if (ok > 0) antd.message.success(`导入成功 ${ok} 笔交易记录`);
      if (fails.length > 0) {
        antd.notification.warning({
          title: `有 ${fails.length} 条未导入`,
          description: fails.slice(0, 8).join('\n') + (fails.length > 8 ? `\n…等 ${fails.length} 条` : ''),
        });
      }
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="page-wrap">
      <div className="dash-head">
        <div>
          <div className="page-title">账户与交易</div>
          <div className="page-sub">多账户资金 · 交易记录 · 税费自动计算 · 持仓实时行情联动（本地文件存储 · 自动同步）</div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="ghost-btn" onClick={() => setTradeOpen(true)}><PlusOutlined /> 录入交易</button>
          <button className="ghost-btn" onClick={() => setAccOpen(true)}><PlusOutlined /> 新增账户</button>
          <button className="ghost-btn" onClick={openFeeModal}><SettingOutlined /> 费率设置</button>
          <button className="ghost-btn" onClick={onExport}><DownloadOutlined /> 导出CSV</button>
          <button className="ghost-btn" onClick={() => fileRef.current?.click()} disabled={importing}>
            <UploadOutlined /> {importing ? '导入中…' : '导入CSV'}
          </button>
          <button className="ghost-btn" onClick={refreshQuotes} disabled={!codesKey || quoteLoading}>
            <ReloadOutlined spin={quoteLoading} /> {isMarketOpen() ? '刷新行情' : '刷新收盘价'}
          </button>
          <input ref={fileRef} type="file" accept=".csv,text/csv" style={{ display: 'none' }} onChange={onImportFile} />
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
          activeKey={activeTab}
          onChange={(k) => {
            setActiveTab(k);
            setSearchParams({ tab: k });
          }}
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
                          <td className="num" style={{ fontSize: 12 }}>{t.time}<SurgeDayBadge trade={t} /></td>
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
                    <thead><tr><th>股票</th><th className="num">数量</th><th className="num">成本价</th><th className="num">现价</th><th className="num">涨跌幅</th><th className="num">浮动盈亏</th><th className="num">市值</th><th className="num">占比</th></tr></thead>
                    <tbody>
                      {positions.map((p) => (
                        <tr key={p.code}>
                          <td>{p.name}</td>
                          <td className="num">{p.qty}</td>
                          <td className="num">{p.avgCost.toFixed(3)}</td>
                          <td className="num">
                            {p.price.toFixed(2)}
                            {!p.real && <span className="tag tag-warn" style={{ marginLeft: 6, fontSize: 10 }}>模拟</span>}
                          </td>
                          <td className={`num ${p.changePct == null ? '' : p.changePct >= 0 ? 'up' : 'down'}`}>
                            {p.changePct != null ? `${p.changePct >= 0 ? '+' : ''}${p.changePct.toFixed(2)}%` : '—'}
                          </td>
                          <td className={`num ${p.pnl >= 0 ? 'up' : 'down'}`}>{p.pnl >= 0 ? '+' : ''}{p.pnl.toFixed(2)}</td>
                          <td className="num">{p.market.toLocaleString()}</td>
                          <td className="num">{((p.market / totalMarket) * 100).toFixed(1)}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <p style={{ fontSize: 12, color: 'var(--text-faint)', marginTop: 10 }}>
                    现价来源：{realCount}/{positions.length} 实时行情{fmtTime ? `（更新于 ${fmtTime}${isMarketOpen() ? ' · 盘中 30s 自动轮询' : ''}）` : '（拉取失败，回退自选价）'}
                    <br />
                    税费标准：印花税卖出 {(fee.stampTaxRate * 100).toFixed(3)}% · 佣金 {(fee.commissionRate * 10000).toFixed(2)} 万分之（最低 {fee.commissionMin} 元）· 过户费 {(fee.transferRate * 100).toFixed(3)}% · 可在「费率设置」自定义
                  </p>
                  {/* 风格轮动与对冲参考（方案②观察层，资产层信息非信号；无持仓不渲染由组件内控制） */}
                  <SideHedgePanel positions={positions} />
                  {/* 组合层监控（L0 观察层：并发/有效独立仓/行业分布与地位；无持仓不渲染由组件内控制） */}
                  <PortfolioRiskPanel positions={positions} />
                </>
              ),
            },
            {
              key: 'execution',
              label: '执行偏差',
              children: (
                <ExecLedgerPanel
                  plans={plans}
                  trades={trades}
                  loading={!loaded || !wbLoaded}
                  failed={accFailed || wbFailed}
                  onRetry={retryExecData}
                />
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
      <Modal title="录入交易" open={tradeOpen} onOk={onAddTrade} onCancel={() => setTradeOpen(false)} okText="保存" cancelText="取消" destroyOnHidden>
        <Form form={tradeForm} layout="vertical" initialValues={{ direction: 'buy', date: dayjs() }}>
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
          {/* 关联引擎计划（P2 执行偏差台账：提交时锁定基准价，记录滑点/完成度/延迟） */}
          <TradePlanSelect plans={plans} />
          <div style={{ display: 'flex', gap: 12 }}>
            <Form.Item name="date" label="成交日期" rules={[{ required: true, message: '请选择日期' }]} style={{ flex: 1 }}>
              <DatePicker style={{ width: '100%' }} format="YYYY-MM-DD" allowClear={false} />
            </Form.Item>
            <Form.Item name="clock" label="成交时刻（选填）" extra="填后分时图标记精确落位该分钟，留空按开盘位示意" style={{ flex: 1 }}>
              <TimePicker style={{ width: '100%' }} format="HH:mm" placeholder="如 14:00" />
            </Form.Item>
          </div>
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
      {/* 费率设置弹窗：界面按 % 展示，内部存储小数；仅影响新录入交易 */}
      <Modal
        title="税费费率设置"
        open={feeOpen}
        onOk={onSaveFee}
        onCancel={() => setFeeOpen(false)}
        okText="保存"
        cancelText="取消"
        footer={[
          <Button key="reset" onClick={onResetFee}>恢复默认</Button>,
          <Button key="cancel" onClick={() => setFeeOpen(false)}>取消</Button>,
          <Button key="ok" type="primary" onClick={onSaveFee}>保存</Button>,
        ]}
      >
        <Form form={feeForm} layout="vertical">
          <Form.Item
            name="commissionRate" label="佣金率（%）" extra={`当前：万 ${(fee.commissionRate * 10000).toFixed(2)}`}
            rules={[{ required: true, message: '请输入佣金率' }, { type: 'number', min: 0, max: 1, message: '0 ~ 1 之间' }]}
          >
            <InputNumber min={0} max={1} step={0.005} style={{ width: '100%' }} placeholder="万 2.5 填 0.025" />
          </Form.Item>
          <Form.Item
            name="commissionMin" label="最低佣金（元）"
            rules={[{ type: 'number', min: 0, message: '不能为负' }]}
          >
            <InputNumber min={0} step={1} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item
            name="stampTaxRate" label="印花税率（%）· 仅卖出" extra="A 股现行 0.05%（2023-08 减半后）"
            rules={[{ required: true, message: '请输入印花税率' }, { type: 'number', min: 0, max: 1, message: '0 ~ 1 之间' }]}
          >
            <InputNumber min={0} max={1} step={0.01} style={{ width: '100%' }} placeholder="0.05" />
          </Form.Item>
          <Form.Item
            name="transferRate" label="过户费率（%）" extra="A 股现行 0.001%（双边收取）"
            rules={[{ required: true, message: '请输入过户费率' }, { type: 'number', min: 0, max: 1, message: '0 ~ 1 之间' }]}
          >
            <InputNumber min={0} max={1} step={0.001} style={{ width: '100%' }} placeholder="0.001" />
          </Form.Item>
        </Form>
        <p style={{ fontSize: 12, color: 'var(--text-faint)', margin: 0 }}>
          修改保存后即时生效：新录入交易的税费预估与记录按新费率计算；历史交易明细与其持仓成本保持成交时费率不变（锁定不重算）。
        </p>
      </Modal>
    </div>
  );
}
