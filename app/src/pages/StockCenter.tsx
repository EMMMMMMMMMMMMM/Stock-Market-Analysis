import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Modal, Form, Input, Popconfirm, Button, Dropdown } from 'antd';
import { CheckOutlined, DownOutlined, ImportOutlined, PlusOutlined, SettingOutlined } from '@ant-design/icons';
import { useWatchlist, validateGroupName, MAX_GROUPS } from '../stores/watchlist';
import { antd } from '../antd-static';
import { lookupName } from '../core/dict';
import type { IntradayItem, StockInfo } from '../core/types';
import { emDelayed, fetchIntraday, fetchQuotes, isMarketOpen, queryStock, type LiveQuote } from '../api/market';
import { startFreshPoll } from '../utils/poll';
import Sparkline from '../components/Sparkline';
import IndexBar from '../components/IndexBar';
import GroupSelect from '../components/GroupSelect';
import ImportFromRadarModal from '../components/ImportFromRadarModal';
import StockResonanceBadge from '../components/StockResonanceBadge';

/** 代码查询结果：ok 已识别 / notfound 接口未收录 / offline 接口不可达 */
type QueryResult = { status: 'ok'; quote: LiveQuote } | { status: 'notfound' } | { status: 'offline' };

/** 代码查询状态：idle 未满 6 位 / loading 查询中 / 其余为接口结果 */
type QueryState = { status: 'idle' } | { status: 'loading' } | QueryResult;

/** 行情数字安全格式化：缺失、失效或非有限报价显示 — 占位，旧自选记录中的静态行情不得回退展示 */
export function fmtNum(v: number | undefined, suffix = ''): string {
  return typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(2)}${suffix}` : '—';
}

/** 个股中心 · 自选股列表入口 */
export default function StockCenter() {
  const navigate = useNavigate();
  const { stocks, groups, addStock, removeStock, addGroup, removeGroup, moveStock } = useWatchlist();
  const [group, setGroup] = useState('全部');
  const [open, setOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [code, setCode] = useState('');
  const [form] = Form.useForm();
  // 分组管理弹窗 + 行内「新增分组」弹窗（newGroupTarget 记录待分入的个股代码）
  const [manageOpen, setManageOpen] = useState(false);
  const [mgName, setMgName] = useState('');
  const [mgErr, setMgErr] = useState<string | null>(null);
  const [newGroupTarget, setNewGroupTarget] = useState<string | null>(null);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupErr, setNewGroupErr] = useState<string | null>(null);
  // 实时行情快照（3s 轮询 + 新鲜度保底，全部股票拼一个批量请求；急剧行情下行内价格/涨跌幅第一时间跟随）
  const [live, setLive] = useState<Record<string, LiveQuote>>({});
  const [liveOk, setLiveOk] = useState(false);
  // 实时源被网络拦截时自动回退 15 分钟延迟源，标签如实标注
  const [delayed, setDelayed] = useState(false);
  // 行内迷你分时走势数据（全部列表股票；null = 拉取失败显示占位线）
  const [spark, setSpark] = useState<Record<string, IntradayItem[] | null>>({});

  const codes = useMemo(() => stocks.map((s) => s.code), [stocks]);

  useEffect(() => {
    if (codes.length === 0) return;
    return startFreshPoll(async (signal) => {
      try {
        const q = await fetchQuotes(codes, signal);
        if (signal.aborted) return;
        setLive(q);
        setLiveOk(true);
        setDelayed(emDelayed());
      } catch {
        if (!signal.aborted) setLiveOk(false);
      }
    }, 3_000, { immediate: true });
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

  // 盘中迷你走势刷新：10s 节奏 + 新鲜度保底（整轮超时取消重发；分时数据源为分钟粒度聚合，
  // 一轮 = 全部股票按 5 只分批刷新，批间检测取消及时终止整轮），休市跳过保留快照
  useEffect(() => {
    if (codes.length === 0) return;
    return startFreshPoll(async (signal) => {
      for (let i = 0; i < codes.length && !signal.aborted; i += 5) {
        await Promise.all(codes.slice(i, i + 5).map(async (c) => {
          try {
            const d = await fetchIntraday(c, signal);
            if (!signal.aborted) setSpark((prev) => ({ ...prev, [c]: d }));
          } catch {
            /* 盘中偶发失败保留旧走势，下轮重试 */
          }
        }));
      }
    }, 10_000, { active: isMarketOpen });
  }, [codes]);

  /** 实时行情覆盖展示字段（名称/分组等保留用户配置） */
  const rowOf = (s: StockInfo): StockInfo => {
    const q = liveOk ? live[s.code] : undefined;
    return q
      ? { ...s, price: q.price, changePct: q.changePct, volumeRatio: q.volumeRatio, turnover: q.turnover }
      : { ...s, price: undefined, changePct: undefined, volumeRatio: undefined, turnover: undefined };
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
    // 行情数字不入库：列表 3s 轮询实时拉取，接口不可达时显示 — 占位
    addStock({
      code: v.code,
      name,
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
            共 {stocks.length} 只 · 行内迷你分时走势（盘中 10s 刷新）· 点击行跳转详情页查看完整分时图
            <span className={`tag ${liveOk ? 'tag-accent' : 'tag-warn'}`} style={{ marginLeft: 8 }}>
              {liveOk ? (delayed ? '延迟行情 L15 · 3s 自动刷新' : '实时行情 · 3s 自动刷新') : '行情接口不可达'}
            </span>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="ghost-btn" onClick={() => setImportOpen(true)}>
            <ImportOutlined /> 从雷达导入候选
          </button>
          <button className="ghost-btn" onClick={() => setOpen(true)}>
            <PlusOutlined /> 添加自选
          </button>
        </div>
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
              <th className="num">涨跌幅</th><th>板块/身位</th><th>共振</th><th className="num">量比</th>
              <th className="num">换手率</th><th>信号</th><th>分组</th><th>操作</th>
            </tr>
          </thead>
          <tbody>
            {list.map((raw) => {
              const s = rowOf(raw);
              // 行情缺失时 changePct 无 up/down 着色（灰占位与 — 一致）
              const pctCls = typeof s.changePct === 'number' ? (s.changePct >= 0 ? 'up' : 'down') : '';
              return (
                <tr
                  key={s.code}
                  className="row-click"
                  onClick={() => navigate(`/stock/${s.code}`)}
                >
                  <td className="num">{s.code}</td>
                  <td>{s.name}</td>
                  {/* 行内迷你分时（同花顺自选样式）：纯现价走势，红涨绿跌；加载中/失败画灰占位线 */}
                  <td className="spark-cell">
                    {spark[s.code] ? <Sparkline data={spark[s.code] as IntradayItem[]} /> : <Sparkline data={[]} />}
                  </td>
                  <td className={`num ${pctCls}`}>{fmtNum(s.price)}</td>
                  <td className={`num ${pctCls}`}>
                    {typeof s.changePct === 'number' ? `${s.changePct >= 0 ? '+' : ''}${s.changePct.toFixed(2)}%` : '—'}
                  </td>
                  {/* 板块/身位角色与共振状态增强展示 */}
                  <StockResonanceBadge stockCode={s.code} changePct={s.changePct} volumeRatio={s.volumeRatio} />
                  <td className="num">{fmtNum(s.volumeRatio)}</td>
                  <td className="num">{fmtNum(s.turnover, '%')}</td>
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
              );
            })}
            {list.length === 0 && (
              <tr><td colSpan={12} className="empty-cell">该分组暂无股票，点击右上角添加</td></tr>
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

      {/* 从强势板块雷达导入候选弹窗 */}
      <ImportFromRadarModal open={importOpen} onCancel={() => setImportOpen(false)} />
    </div>
  );
}
