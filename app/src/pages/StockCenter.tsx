import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Modal, Form, Input, Popconfirm, Button, Dropdown } from 'antd';
import { CheckOutlined, DownOutlined, PlusOutlined, RightOutlined, SettingOutlined } from '@ant-design/icons';
import { useWatchlist, validateGroupName, MAX_GROUPS } from '../stores/watchlist';
import { antd } from '../antd-static';
import { lookupName } from '../core/dict';
import type { IntradayItem, StockInfo } from '../core/types';
import { emDelayed, fetchIntraday, fetchOrderBook, fetchQuotes, isMarketOpen, queryStock, type LiveQuote, type OrderLevel } from '../api/market';
import { intradaySignals } from '../core/indicators';
import IntradayChartSVG from '../components/IntradayChartSVG';
import Sparkline from '../components/Sparkline';
import OrderBook from '../components/OrderBook';
import IndexBar from '../components/IndexBar';
import GroupSelect from '../components/GroupSelect';
import DataStateView from '../components/DataStateView';

/** 代码查询结果：ok 已识别 / notfound 接口未收录 / offline 接口不可达 */
type QueryResult = { status: 'ok'; quote: LiveQuote } | { status: 'notfound' } | { status: 'offline' };

/** 代码查询状态：idle 未满 6 位 / loading 查询中 / 其余为接口结果 */
type QueryState = { status: 'idle' } | { status: 'loading' } | QueryResult;

/** 个股中心 · 自选股列表入口 */
export default function StockCenter() {
  const navigate = useNavigate();
  const { stocks, groups, addStock, removeStock, addGroup, removeGroup, moveStock } = useWatchlist();
  const [group, setGroup] = useState('全部');
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [form] = Form.useForm();
  // 分组管理弹窗 + 行内「新增分组」弹窗（newGroupTarget 记录待分入的个股代码）
  const [manageOpen, setManageOpen] = useState(false);
  const [mgName, setMgName] = useState('');
  const [mgErr, setMgErr] = useState<string | null>(null);
  const [newGroupTarget, setNewGroupTarget] = useState<string | null>(null);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupErr, setNewGroupErr] = useState<string | null>(null);
  // 行内展开分时图的股票代码集合（可同时展开多个，点击行切换）
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // 实时行情快照（30s 轮询；拉取失败保持模拟数据）
  const [live, setLive] = useState<Record<string, LiveQuote>>({});
  const [liveOk, setLiveOk] = useState(false);
  // 实时源被网络拦截时自动回退 15 分钟延迟源，标签如实标注
  const [delayed, setDelayed] = useState(false);
  // 已展开股票的真实分时（null = 拉取失败，回退模拟）
  const [intraday, setIntraday] = useState<Record<string, IntradayItem[] | null>>({});
  // 已展开股票的五档买卖盘（null = 接口无数据，不渲染侧栏；与详情页同口径）
  const [orderBooks, setOrderBooks] = useState<Record<string, { bids: OrderLevel[]; asks: OrderLevel[] } | null>>({});
  // 行内迷你分时走势数据（全部列表股票，与展开行无关；null = 拉取失败显示占位线）
  const [spark, setSpark] = useState<Record<string, IntradayItem[] | null>>({});

  const codes = useMemo(() => stocks.map((s) => s.code), [stocks]);

  useEffect(() => {
    if (codes.length === 0) return;
    let alive = true;
    const load = async () => {
      try {
        const q = await fetchQuotes(codes);
        if (alive) {
          setLive(q);
          setLiveOk(true);
          setDelayed(emDelayed());
        }
      } catch {
        if (alive) setLiveOk(false);
      }
    };
    load();
    const id = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [codes]);

  // 行内迷你分时：列表股票全量懒加载（ref 镜像防重复拉取；每批 5 只限并发避免瞬间并发轰炸接口）
  const sparkRef = useRef(spark);
  useEffect(() => { sparkRef.current = spark; }, [spark]);
  useEffect(() => {
    if (codes.length === 0) return;
    const missing = codes.filter((c) => !(c in sparkRef.current));
    if (missing.length === 0) return;
    let alive = true;
    (async () => {
      for (let i = 0; i < missing.length; i += 5) {
        const batch = missing.slice(i, i + 5);
        await Promise.all(batch.map(async (c) => {
          try {
            const d = await fetchIntraday(c);
            if (alive) setSpark((prev) => ({ ...prev, [c]: d }));
          } catch {
            if (alive) setSpark((prev) => ({ ...prev, [c]: null }));
          }
        }));
      }
    })();
    return () => { alive = false; };
  }, [codes]);

  // 盘中迷你走势刷新：60s 节奏（走势形态变化慢于报价），休市跳过保留快照
  useEffect(() => {
    if (codes.length === 0) return;
    const id = setInterval(() => {
      if (!isMarketOpen()) return;
      codes.forEach(async (c) => {
        try {
          const d = await fetchIntraday(c);
          setSpark((prev) => ({ ...prev, [c]: d }));
        } catch {
          /* 盘中偶发失败保留旧走势，下轮重试 */
        }
      });
    }, 60_000);
    return () => clearInterval(id);
  }, [codes]);

  // 展开行懒加载真实分时（失败记 null 回退模拟；收起后再展开用缓存）
  // intraday 用 ref 镜像读取，避免其进入依赖导致 setState 后重复拉取
  const intradayRef = useRef(intraday);
  useEffect(() => {
    intradayRef.current = intraday;
  }, [intraday]);
  useEffect(() => {
    const missing = [...expanded].filter((c) => !(c in intradayRef.current));
    if (missing.length === 0) return;
    let alive = true;
    missing.forEach(async (c) => {
      try {
        const d = await fetchIntraday(c);
        if (alive) setIntraday((prev) => ({ ...prev, [c]: d }));
      } catch {
        if (alive) setIntraday((prev) => ({ ...prev, [c]: null }));
      }
    });
    return () => {
      alive = false;
    };
  }, [expanded]);

  // 盘中分时实时刷新：展开变化立即取一次，之后每 30s 轮询；
  // 休市时段 tick 直接跳过（保留缓存），跨午休/收盘无需重建定时器
  useEffect(() => {
    if (expanded.size === 0) return;
    const tick = () => {
      if (!isMarketOpen()) return;
      expanded.forEach(async (c) => {
        try {
          const d = await fetchIntraday(c);
          setIntraday((prev) => ({ ...prev, [c]: d }));
        } catch {
          /* 盘中偶发失败保留旧数据，下轮重试 */
        }
      });
    };
    tick();
    const id = setInterval(tick, 30_000);
    return () => clearInterval(id);
  }, [expanded]);

  // 展开行懒加载五档（首次展开即取一次，与详情页初始加载同口径；失败记 null 不渲染侧栏）
  const booksRef = useRef(orderBooks);
  useEffect(() => { booksRef.current = orderBooks; }, [orderBooks]);
  useEffect(() => {
    const missing = [...expanded].filter((c) => !(c in booksRef.current));
    if (missing.length === 0) return;
    let alive = true;
    missing.forEach(async (c) => {
      try {
        const ob = await fetchOrderBook(c);
        if (alive) setOrderBooks((prev) => ({ ...prev, [c]: ob }));
      } catch {
        if (alive) setOrderBooks((prev) => ({ ...prev, [c]: null }));
      }
    });
    return () => { alive = false; };
  }, [expanded]);

  // 五档高频轮询：盘中独立 5s 节奏（与详情页一致，腾讯单源），休市跳过保留快照
  useEffect(() => {
    if (expanded.size === 0) return;
    const id = setInterval(() => {
      if (!isMarketOpen()) return;
      expanded.forEach(async (c) => {
        try {
          const ob = await fetchOrderBook(c);
          if (ob) setOrderBooks((prev) => ({ ...prev, [c]: ob }));
        } catch {
          /* 盘中偶发失败保留旧数据，下轮重试 */
        }
      });
    }, 5_000);
    return () => clearInterval(id);
  }, [expanded]);

  const toggle = (c: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(c)) next.delete(c);
      else next.add(c);
      return next;
    });
  };

  /** 实时行情覆盖展示字段（名称/分组等保留用户配置） */
  const rowOf = (s: StockInfo): StockInfo => {
    const q = live[s.code];
    return q
      ? { ...s, price: q.price, changePct: q.changePct, volumeRatio: q.volumeRatio, turnover: q.turnover }
      : s;
  };

  // Tab 序列：全部 | 自定义分组（空分组也显示）| 未分组；未分组个股仅在「全部/未分组」出现
  const tabs = useMemo(() => ['全部', ...groups, '未分组'], [groups]);
  const countOf = (g: string) =>
    g === '全部' ? stocks.length
    : g === '未分组' ? stocks.filter((s) => !s.group).length
    : stocks.filter((s) => s.group === g).length;
  const list = group === '全部' ? stocks : group === '未分组' ? stocks.filter((s) => !s.group) : stocks.filter((s) => s.group === group);

  const fullGroups = groups.length >= MAX_GROUPS;

  const addFromManage = () => {
    const invalid = validateGroupName(mgName, groups);
    if (invalid) {
      setMgErr(invalid);
      return;
    }
    const g = mgName.trim();
    if (addGroup(g)) antd.message.success(`已创建分组「${g}」`);
    setMgName('');
    setMgErr(null);
  };

  /** 行内「新增分组」：创建后直接把目标个股分入 */
  const confirmRowNewGroup = () => {
    const invalid = validateGroupName(newGroupName, groups);
    if (invalid) {
      setNewGroupErr(invalid);
      return;
    }
    const g = newGroupName.trim();
    if (addGroup(g) && newGroupTarget) {
      moveStock(newGroupTarget, g);
      antd.message.success(`已创建分组「${g}」并分入`);
    }
    setNewGroupTarget(null);
    setNewGroupName('');
    setNewGroupErr(null);
  };

  const onRowMenuClick = (s: StockInfo, key: string) => {
    if (key === '__new__') {
      setNewGroupTarget(s.code);
      setNewGroupName('');
      setNewGroupErr(null);
      return;
    }
    moveStock(s.code, key);
    antd.message.success(key ? `已将 ${s.name} 移入「${key}」` : `已将 ${s.name} 移出分组`);
  };

  /** 代码输满 6 位后自动联网查询；结果与代码绑定，渲染期派生当前状态（alive 防竞态） */
  const [lookup, setLookup] = useState<{ code: string; result: QueryResult | null }>({ code: '', result: null });
  useEffect(() => {
    if (code.length !== 6) return;
    let alive = true;
    queryStock(code)
      .then((q) => { if (alive) setLookup({ code, result: q ? { status: 'ok', quote: q } : { status: 'notfound' } }); })
      .catch(() => { if (alive) setLookup({ code, result: { status: 'offline' } }); });
    return () => { alive = false; };
  }, [code]);

  const query: QueryState =
    code.length !== 6 ? { status: 'idle' }
    : lookup.code === code && lookup.result ? lookup.result
    : { status: 'loading' };

  /** 离线兜底：接口不可达时按内置字典识别 */
  const fallbackName = query.status === 'offline' ? lookupName(code) : undefined;
  const resolvedName = query.status === 'ok' ? query.quote.name : fallbackName;
  const needManualName = (code.length === 6 && query.status === 'notfound') || (query.status === 'offline' && !fallbackName);
  const canSubmit = code.length === 6 && (query.status === 'ok' || query.status === 'notfound' || query.status === 'offline');

  const onSubmit = async () => {
    const v = await form.validateFields();
    const name = (resolvedName ?? v.name) as string;
    // 行情优先取接口查询结果；接口失败才用占位值（列表 30s 轮询会随即覆盖为真实行情）
    const q = query.status === 'ok' ? query.quote : null;
    addStock({
      code: v.code,
      name,
      price: q?.price ?? 10,
      changePct: q?.changePct ?? 0,
      volumeRatio: q?.volumeRatio ?? 0,
      turnover: q?.turnover ?? 0,
      group: v.group ?? '',
      signal: null,
    });
    antd.message.success(`已添加 ${name}(${v.code})${v.group ? ` 到「${v.group}」` : ''}`);
    closeModal();
  };

  /** 关闭弹窗并复位表单与代码查询态：取消/X/遮罩/跳转/提交共用，避免再次打开残留上次选择 */
  const closeModal = () => {
    form.resetFields();
    setCode('');
    setOpen(false);
  };

  return (
    <div className="page-wrap">
      <div className="dash-head">
        <div>
          <div className="page-title">个股中心 · 自选股</div>
          <div className="page-sub">
            共 {stocks.length} 只 · 行内迷你分时走势（盘中 60s 刷新）· 点击行展开/收起分时与五档盘，可多只同时展开
            <span className={`tag ${liveOk ? 'tag-accent' : 'tag-warn'}`} style={{ marginLeft: 8 }}>
              {liveOk ? (delayed ? '延迟行情 L15 · 30s 自动刷新' : '实时行情 · 30s 自动刷新') : '模拟数据（行情接口不可达）'}
            </span>
          </div>
        </div>
        <button className="ghost-btn" onClick={() => setOpen(true)}>
          <PlusOutlined /> 添加自选
        </button>
      </div>

      {/* A 股指数栏：收起只显示简称+点位，展开显示完整涨跌 */}
      <IndexBar />

      {/* 分组切换 + 分组管理入口 */}
      <div className="group-tabs">
        {tabs.map((g) => (
          <button
            key={g}
            className={`group-tab ${g === group ? 'active' : ''}`}
            onClick={() => setGroup(g)}
          >
            {g}
            <span className="tab-count">
              {countOf(g)}
            </span>
          </button>
        ))}
        <span style={{ flex: 1 }} />
        <button className="ghost-btn" style={{ padding: '2px 10px', fontSize: 12 }} onClick={() => setManageOpen(true)}>
          <SettingOutlined /> 管理分组
        </button>
      </div>

      {/* 自选股表 */}
      <div className="panel">
        <table className="stock-table">
          <thead>
            <tr>
              <th>代码</th><th>名称</th><th>分时</th><th className="num">现价</th>
              <th className="num">涨跌幅</th><th className="num">量比</th>
              <th className="num">换手率</th><th>信号</th><th>分组</th><th>操作</th>
            </tr>
          </thead>
          <tbody>
            {list.map((raw) => {
              const s = rowOf(raw);
              return (
              <Fragment key={s.code}>
                <tr
                  className={`row-click ${expanded.has(s.code) ? 'row-active' : ''}`}
                  onClick={() => toggle(s.code)}
                >
                  <td className="num">{s.code}</td>
                  <td>{s.name}</td>
                  {/* 行内迷你分时（同花顺自选样式）：纯现价走势，红涨绿跌；加载中/失败画灰占位线 */}
                  <td className="spark-cell">
                    {spark[s.code] ? <Sparkline data={spark[s.code] as IntradayItem[]} /> : <Sparkline data={[]} />}
                  </td>
                  <td className={`num ${s.changePct >= 0 ? 'up' : 'down'}`}>{s.price.toFixed(2)}</td>
                  <td className={`num ${s.changePct >= 0 ? 'up' : 'down'}`}>
                    {s.changePct >= 0 ? '+' : ''}{s.changePct.toFixed(2)}%
                  </td>
                  <td className="num">{s.volumeRatio.toFixed(2)}</td>
                  <td className="num">{s.turnover.toFixed(2)}%</td>
                  <td>
                    {s.signal === 'B' && <span className="tag tag-down">B 买入</span>}
                    {s.signal === 'S' && <span className="tag tag-up">S 卖出</span>}
                    {!s.signal && <span style={{ color: 'var(--text-faint)' }}>—</span>}
                  </td>
                  {/* 分组列：点击 tag 弹菜单换组（stopPropagation 防触发行展开；勿用 op-cell——其 flex 布局会破坏表格单元格） */}
                  <td onClick={(e) => e.stopPropagation()}>
                    <Dropdown
                      trigger={['click']}
                      menu={{
                        items: [
                          { key: '', label: '不分组', icon: s.group ? undefined : <CheckOutlined /> },
                          ...groups.map((g) => ({ key: g, label: g, icon: g === s.group ? <CheckOutlined /> : undefined })),
                          { type: 'divider' },
                          { key: '__new__', disabled: fullGroups, label: fullGroups ? `已达 ${MAX_GROUPS} 个分组上限` : '新增分组…' },
                        ],
                        onClick: ({ key }) => onRowMenuClick(s, key),
                      }}
                    >
                      <span className={`tag ${s.group ? 'tag-accent' : ''}`} style={{ cursor: 'pointer' }}>
                        {s.group || '未分组'}
                        <DownOutlined style={{ fontSize: 10 }} />
                      </span>
                    </Dropdown>
                  </td>
                  <td className="op-cell" onClick={(e) => e.stopPropagation()}>
                    <button className="link-btn" onClick={() => navigate(`/stock/${s.code}`)}>详情</button>
                    <Popconfirm
                      title={`移除 ${s.name}？`}
                      onConfirm={() => { removeStock(s.code); antd.message.success('已移除'); }}
                    >
                      <button className="link-danger">移除</button>
                    </Popconfirm>
                  </td>
                </tr>
                {/* 行内分时图 + 五档盘：点击行展开（可多只同时展开），再点收起 */}
                {expanded.has(s.code) && (() => {
                  // undefined = 加载中 / null = 拉取失败 / 数组 = 实时分时（不再回退模拟数据）
                  const chartData = intraday[s.code];
                  // 分时 B/S 信号：与详情页同口径（MACD/KDJ/RSI 按分钟现价计算）
                  const sigs = chartData ? intradaySignals(chartData) : [];
                  const ob = orderBooks[s.code];
                  // 重试：删掉该股分时缓存键，缺失重拉 effect 会重新发起请求
                  const retryIntraday = () => setIntraday((m) => {
                    const next = { ...m };
                    delete next[s.code];
                    return next;
                  });
                  return (
                  <tr className="peek-row">
                    <td colSpan={10}>
                      <div className="kline-ob-wrap">
                        <div className="kline-chart-area" style={{ flex: 1, minWidth: 0 }}>
                          {/* 行情头部与图表同列同宽：右侧五档盘从顶部与图表列对齐（同详情页布局） */}
                          <div className="peek-quote">
                            <span className={`num peek-price ${s.changePct >= 0 ? 'up' : 'down'}`}>{s.price.toFixed(2)}</span>
                            <span className={`num ${s.changePct >= 0 ? 'up' : 'down'}`}>
                              {s.changePct >= 0 ? '+' : ''}{s.changePct.toFixed(2)}%
                            </span>
                            {s.group ? <span className="tag tag-accent">{s.group}</span> : <span className="tag">未分组</span>}
                            {s.signal && (
                              <span className={`tag ${s.signal === 'B' ? 'tag-down' : 'tag-up'}`}>
                                {s.signal === 'B' ? 'B 买入信号' : 'S 卖出信号'}
                              </span>
                            )}
                            {chartData ? (
                              <span className="tag tag-accent">实时分时</span>
                            ) : chartData === null ? (
                              <span className="tag tag-warn">分时获取失败</span>
                            ) : (
                              <span className="tag">分时加载中</span>
                            )}
                            {sigs.length > 0 && (
                              <span className="tag tag-warn">
                                分时信号 {sigs.filter((p) => p.type === 'B').length}B / {sigs.filter((p) => p.type === 'S').length}S
                              </span>
                            )}
                            <span style={{ color: 'var(--text-faint)', fontSize: 12 }}>今日分时</span>
                          </div>
                          {/* 高度 340：头部 38 + 图表 340 + 刻度 18 ≈ 五档盘列高，两列上下沿对齐 */}
                          {chartData ? (
                            <IntradayChartSVG data={chartData} height={340} code={s.code} signals={sigs} />
                          ) : (
                            <DataStateView
                              state={chartData === null ? 'fail' : 'loading'}
                              kind="chart"
                              height={340}
                              onRetry={retryIntraday}
                            />
                          )}
                        </div>
                        {ob && (
                          <div className="kline-ob-side">
                            <div className="ob-side-title">
                              五档买卖盘
                              <span className="tag tag-accent" style={{ marginLeft: 6 }}>实时 · 5s</span>
                            </div>
                            <OrderBook bids={ob.bids} asks={ob.asks} currentPrice={s.price} layout="vertical" />
                          </div>
                        )}
                      </div>
                      <div className="peek-foot">
                        <Button type="primary" icon={<RightOutlined />} onClick={() => navigate(`/stock/${s.code}`)}>
                          查看完整详情（K 线 / 指标 / 资金 / 消息面）
                        </Button>
                      </div>
                    </td>
                  </tr>
                  );
                })()}
              </Fragment>
              );
            })}
            {list.length === 0 && (
              <tr><td colSpan={10} className="empty-cell">该分组暂无股票，点击右上角添加</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <Modal
        title="添加自选股"
        open={open}
        onCancel={closeModal}
        footer={[
          <Button key="cancel" onClick={closeModal}>取消</Button>,
          <Button key="view" disabled={!canSubmit} onClick={() => { closeModal(); navigate(`/stock/${code}`); }}>
            跳转详情查看
          </Button>,
          <Button key="add" type="primary" disabled={!canSubmit} onClick={onSubmit}>
            添加
          </Button>,
        ]}
      >
        {/* group 不设初值：undefined 时显示 placeholder「默认全部」，选中「全部」/分组后存 '' 或分组名 */}
        <Form form={form} layout="vertical">
          <Form.Item
            name="code"
            label="股票代码"
            rules={[{ required: true, message: '请输入 6 位代码' }, { pattern: /^\d{6}$/, message: '代码为 6 位数字' }]}
            extra={
              query.status === 'loading' ? '正在联网查询行情接口…'
              : query.status === 'ok' ? `✓ 已识别：${query.quote.name} · 现价 ${query.quote.price.toFixed(2)}（${query.quote.changePct >= 0 ? '+' : ''}${query.quote.changePct.toFixed(2)}%）`
              : query.status === 'notfound' ? '行情接口未收录该代码，请核对是否输入正确'
              : query.status === 'offline' && fallbackName ? `行情接口不可达，已按内置字典识别：${fallbackName}`
              : '输入 6 位代码自动联网识别名称与行情'
            }
          >
            <Input
              placeholder="如 600519"
              maxLength={6}
              value={code}
              onChange={(e) => { setCode(e.target.value.replace(/\D/g, '')); form.setFieldValue('code', e.target.value.replace(/\D/g, '')); }}
            />
          </Form.Item>
          {needManualName && (
            <Form.Item name="name" label="股票名称（接口未能识别，需手填）" rules={[{ required: true, message: '请输入名称' }]}>
              <Input placeholder="如 贵州茅台" />
            </Form.Item>
          )}
          {query.status === 'ok' && (
            <Form.Item label="股票名称">
              <Input value={query.quote.name} disabled />
            </Form.Item>
          )}
          <Form.Item name="group" label="分组（可不选，默认全部）">
            <GroupSelect />
          </Form.Item>
        </Form>
      </Modal>

      {/* 分组管理：新增 + 删除（删除后组内个股变为未分组，不删个股） */}
      <Modal
        title="管理分组"
        open={manageOpen}
        onCancel={() => setManageOpen(false)}
        footer={<Button onClick={() => setManageOpen(false)}>关闭</Button>}
      >
        <div className="mg-add-row">
          <Input
            placeholder={fullGroups ? `已达 ${MAX_GROUPS} 个分组上限` : '输入新分组名，回车创建'}
            value={mgName}
            maxLength={10}
            disabled={fullGroups}
            status={mgErr ? 'error' : undefined}
            onChange={(e) => { setMgName(e.target.value); setMgErr(null); }}
            onPressEnter={addFromManage}
          />
          <Button type="primary" icon={<PlusOutlined />} disabled={fullGroups} onClick={addFromManage}>新增</Button>
        </div>
        {mgErr && <div className="gs-add-err" style={{ margin: '-2px 0 8px' }}>{mgErr}</div>}
        {groups.map((g) => {
          const n = stocks.filter((x) => x.group === g).length;
          return (
            <div key={g} className="mg-item">
              <span className="tag tag-accent">{g}</span>
              <span className="mg-count">{n} 只个股</span>
              <Popconfirm
                title={`删除分组「${g}」？`}
                description={`组内 ${n} 只个股将变为未分组`}
                onConfirm={() => { removeGroup(g); if (group === g) setGroup('全部'); antd.message.success(`已删除分组「${g}」`); }}
              >
                <button className="link-danger">删除</button>
              </Popconfirm>
            </div>
          );
        })}
        {groups.length === 0 && (
          <div style={{ color: 'var(--text-faint)', padding: '8px 0' }}>暂无分组，输入名称即可创建（上限 {MAX_GROUPS} 个）</div>
        )}
      </Modal>

      {/* 行内「新增分组」：创建后直接把该个股分入新分组 */}
      <Modal
        title={`新增分组 · ${stocks.find((x) => x.code === newGroupTarget)?.name ?? ''}`}
        open={newGroupTarget !== null}
        onOk={confirmRowNewGroup}
        onCancel={() => setNewGroupTarget(null)}
        okText="创建并分入"
        cancelText="取消"
      >
        <Input
          placeholder="输入新分组名"
          value={newGroupName}
          maxLength={10}
          status={newGroupErr ? 'error' : undefined}
          onChange={(e) => { setNewGroupName(e.target.value); setNewGroupErr(null); }}
          onPressEnter={confirmRowNewGroup}
        />
        {newGroupErr && <div className="gs-add-err" style={{ marginTop: 6 }}>{newGroupErr}</div>}
      </Modal>
    </div>
  );
}
