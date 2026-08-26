import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Modal, Form, Input, Select, Popconfirm, Button } from 'antd';
import { PlusOutlined, RightOutlined } from '@ant-design/icons';
import { useWatchlist } from '../stores/watchlist';
import { antd } from '../antd-static';
import { lookupName } from '../mock/dict';
import { genIntraday, type IntradayItem, type StockInfo } from '../mock/data';
import { emDelayed, fetchIntraday, fetchQuotes, isMarketOpen, queryStock, type LiveQuote } from '../api/market';
import IntradayChart from '../components/IntradayChart';
import IndexBar from '../components/IndexBar';

/** 代码查询结果：ok 已识别 / notfound 接口未收录 / offline 接口不可达 */
type QueryResult = { status: 'ok'; quote: LiveQuote } | { status: 'notfound' } | { status: 'offline' };

/** 代码查询状态：idle 未满 6 位 / loading 查询中 / 其余为接口结果 */
type QueryState = { status: 'idle' } | { status: 'loading' } | QueryResult;

/** 个股中心 · 自选股列表入口 */
export default function StockCenter() {
  const navigate = useNavigate();
  const { stocks, addStock, removeStock } = useWatchlist();
  const [group, setGroup] = useState('全部');
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [form] = Form.useForm();
  // 行内展开分时图的股票代码集合（可同时展开多个，点击行切换）
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // 实时行情快照（30s 轮询；拉取失败保持模拟数据）
  const [live, setLive] = useState<Record<string, LiveQuote>>({});
  const [liveOk, setLiveOk] = useState(false);
  // 实时源被网络拦截时自动回退 15 分钟延迟源，标签如实标注
  const [delayed, setDelayed] = useState(false);
  // 已展开股票的真实分时（null = 拉取失败，回退模拟）
  const [intraday, setIntraday] = useState<Record<string, IntradayItem[] | null>>({});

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

  const groups = useMemo(
    () => ['全部', ...new Set(stocks.map((s) => s.group))],
    [stocks],
  );
  const list = group === '全部' ? stocks : stocks.filter((s) => s.group === group);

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
      group: v.group,
      signal: null,
    });
    antd.message.success(`已添加 ${name}(${v.code})`);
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
            共 {stocks.length} 只 · 点击行展开/收起分时图，可多只同时展开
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

      {/* 分组切换 */}
      <div className="group-tabs">
        {groups.map((g) => (
          <button
            key={g}
            className={`group-tab ${g === group ? 'active' : ''}`}
            onClick={() => setGroup(g)}
          >
            {g}
            <span className="tab-count">
              {g === '全部' ? stocks.length : stocks.filter((s) => s.group === g).length}
            </span>
          </button>
        ))}
      </div>

      {/* 自选股表 */}
      <div className="panel">
        <table className="stock-table">
          <thead>
            <tr>
              <th>代码</th><th>名称</th><th className="num">现价</th>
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
                  <td><span className="tag tag-accent">{s.group}</span></td>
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
                {/* 行内分时图：点击行展开（可多只同时展开），再点收起 */}
                {expanded.has(s.code) && (
                  <tr className="peek-row">
                    <td colSpan={9}>
                      <div className="peek-quote">
                        <span className={`num peek-price ${s.changePct >= 0 ? 'up' : 'down'}`}>{s.price.toFixed(2)}</span>
                        <span className={`num ${s.changePct >= 0 ? 'up' : 'down'}`}>
                          {s.changePct >= 0 ? '+' : ''}{s.changePct.toFixed(2)}%
                        </span>
                        <span className="tag tag-accent">{s.group}</span>
                        {s.signal && (
                          <span className={`tag ${s.signal === 'B' ? 'tag-down' : 'tag-up'}`}>
                            {s.signal === 'B' ? 'B 买入信号' : 'S 卖出信号'}
                          </span>
                        )}
                        {intraday[s.code] ? (
                          <span className="tag tag-accent">实时分时</span>
                        ) : (
                          <span className="tag">模拟分时</span>
                        )}
                        <span style={{ color: 'var(--text-faint)', fontSize: 12 }}>今日分时</span>
                      </div>
                      <IntradayChart data={intraday[s.code] ?? genIntraday(s.code, s.price)} height={280} code={s.code} />
                      <div className="peek-foot">
                        <Button type="primary" icon={<RightOutlined />} onClick={() => navigate(`/stock/${s.code}`)}>
                          查看完整详情（K 线 / 指标 / 资金 / 消息面）
                        </Button>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
              );
            })}
            {list.length === 0 && (
              <tr><td colSpan={9} className="empty-cell">该分组暂无股票，点击右上角添加</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <Modal
        title="添加自选股"
        open={open}
        onOk={onSubmit}
        onCancel={() => setOpen(false)}
        okText="添加"
        cancelText="取消"
        okButtonProps={{ disabled: !canSubmit }}
      >
        <Form form={form} layout="vertical" initialValues={{ group: '观察仓' }}>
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
          <Form.Item name="group" label="分组">
            <Select options={['核心持仓', '观察仓', '打板池'].map((g) => ({ value: g, label: g }))} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
