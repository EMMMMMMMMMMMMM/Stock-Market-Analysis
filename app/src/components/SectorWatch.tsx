import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Segmented, Modal, Input, Checkbox, Button } from 'antd';
import {
  fetchBoardQuotes, fetchBoardStocksBoth, fetchAllBoards,
  type BoardQuote, type BoardStock, type BoardStocksView, type SectorBoard,
} from '../api/dashboard';
import { useWatchlist } from '../stores/watchlist';

/** 板块行情轮询 60s / 成分股轮询 120s（仅交易时段轮询，收盘后定格） */
const QUOTES_MS = 60_000;
const STOCKS_MS = 120_000;
/** 每栏成分股拉取上限（大板块数百只，仅展示两端各前 50，栏内滚动） */
const STOCK_LIMIT = 50;
/** 首次进入的引导板块（按名称前缀在行业清单中定位，东财三级行业带 Ⅱ/Ⅲ 后缀） */
const SEED_NAMES = ['银行', '半导体', '白酒', '医药生物', '煤炭'];

const LS_CODES = 'sr-sectorwatch-codes';
const LS_OPEN = 'sr-sectorwatch-open';

/** 涨跌幅着色：红涨绿跌 */
function pctClass(v: number | null | undefined) {
  if (v == null || !Number.isFinite(v)) return '';
  return v >= 0 ? 'up' : 'down';
}
function pctText(v: number | null | undefined) {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function lsGet(key: string): string[] | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as string[]) : null;
  } catch { return null; }
}
function lsSet(key: string, val: string[]) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* 隐私模式忽略 */ }
}

/** 交易时段判断（周一至周五 09:10–15:05；节假日不做区分：非交易日数据不动，仅拉一次定格） */
function isMarketLive(): boolean {
  const d = new Date();
  const day = d.getDay();
  if (day === 0 || day === 6) return false;
  const m = d.getHours() * 60 + d.getMinutes();
  return m >= 9 * 60 + 10 && m <= 15 * 60 + 5;
}

/** 成分股缓存态：未加载 undefined / 失败 'fail' / 成功视图 */
type StocksState = BoardStocksView | 'fail';

/** 涨跌家数比例条（涨红 / 平盘灰 / 跌绿） */
function RatioBar({ up, down, flat }: { up: number; down: number; flat: number }) {
  const t = up + down + flat || 1;
  return (
    <div className="swt-ratio" title={`上涨 ${up} / 下跌 ${down}${flat > 0 ? ` / 平盘 ${flat}` : ''}`}>
      <i style={{ width: `${(up / t) * 100}%` }} />
      <i className="swt-r-flat" style={{ width: `${(flat / t) * 100}%` }} />
      <i className="swt-r-dn" style={{ width: `${(down / t) * 100}%` }} />
    </div>
  );
}

/** 成分股行：自选股带角标，点击跳个股详情；平盘涨幅显示灰色 0.00% */
function StockRow({ s, watch, onGo }: { s: BoardStock; watch: boolean; onGo: (e: React.MouseEvent, code: string) => void }) {
  return (
    <button className="swt-row" onClick={(e) => onGo(e, s.code)} title={`${s.name} ${s.code} · 点击查看详情`}>
      {watch && <span className="swt-badge">自选</span>}
      <span className="swt-name">{s.name}</span>
      <span className="num swt-code">{s.code}</span>
      <span className="num swt-price">{s.price.toFixed(2)}</span>
      <span className={`num swt-pct${s.changePct === 0 ? ' swt-flat' : ` ${pctClass(s.changePct)}`}`}>
        {s.changePct === 0 ? '0.00%' : pctText(s.changePct)}
      </span>
    </button>
  );
}

/** 涨/平/跌三栏：左涨中平右跌各自滚动；空栏不渲染，全空提示 */
function StockCols({ view, upN, downN, flatN, watchCodes, onGo }: {
  view: BoardStocksView;
  upN: number | null;
  downN: number | null;
  flatN: number | null;
  watchCodes: Set<string>;
  onGo: (e: React.MouseEvent, code: string) => void;
}) {
  const { up, flat, down } = view;
  if (up.length === 0 && flat.length === 0 && down.length === 0) {
    return <div className="sr-tip" style={{ padding: '10px 0' }}>该板块今日暂无成交个股（可能全部停牌）</div>;
  }
  // 空栏说明：列出为空的类别，仅剩一栏时补充「仅显示」；平盘计数以全量家数与可见行数的较大者为准（家数含停牌）
  const flatCnt = flatN != null ? Math.max(flatN, flat.length) : flat.length;
  const empties: string[] = [];
  if (up.length === 0) empties.push('上涨 0 家');
  if (flat.length === 0) empties.push('平盘 0 家');
  if (down.length === 0) empties.push('下跌 0 家');
  const onlyLabel = up.length > 0 ? '上涨' : flat.length > 0 ? '平盘' : '下跌';
  const tip = empties.length === 0 ? '' : `${empties.join(' · ')}${empties.length === 2 ? ` · 仅显示${onlyLabel}栏` : ''}`;
  // 显式列数：跨列提示行会占住轨道，auto-fit 无法折叠空轨道，必须按实际栏数定列
  const colCount = (up.length > 0 ? 1 : 0) + (flat.length > 0 ? 1 : 0) + (down.length > 0 ? 1 : 0);
  return (
    <div className={`swt-cols swt-cols-${colCount}`}>
      {up.length > 0 && (
        <div className="swt-col">
          <div className="swt-col-h">
            <span className="up">上涨 {upN ?? up.length}</span>
            <span className="swt-sort">按涨幅降序</span>
          </div>
          <div className="swt-rows">
            {up.map((s) => <StockRow key={s.code} s={s} watch={watchCodes.has(s.code)} onGo={onGo} />)}
          </div>
          {upN != null && upN > up.length && (
            <div className="swt-more num">共 {upN} 只 · 显示涨幅前 {up.length} · 区域内滚动</div>
          )}
        </div>
      )}
      {flat.length > 0 && (
        <div className="swt-col">
          <div className="swt-col-h">
            <span className="flat">平盘 {flatCnt}</span>
            <span className="swt-sort">今日零涨跌</span>
          </div>
          <div className="swt-rows">
            {flat.map((s) => <StockRow key={s.code} s={s} watch={watchCodes.has(s.code)} onGo={onGo} />)}
          </div>
          {flatCnt > flat.length && (
            <div className="swt-more num">共 {flatCnt} 只（含停牌）· 区域内滚动</div>
          )}
        </div>
      )}
      {down.length > 0 && (
        <div className="swt-col">
          <div className="swt-col-h">
            <span className="down">下跌 {downN ?? down.length}</span>
            <span className="swt-sort">跌幅最深在前</span>
          </div>
          <div className="swt-rows">
            {down.map((s) => <StockRow key={s.code} s={s} watch={watchCodes.has(s.code)} onGo={onGo} />)}
          </div>
          {downN != null && downN > down.length && (
            <div className="swt-more num">共 {downN} 只 · 显示跌幅前 {down.length} · 区域内滚动</div>
          )}
        </div>
      )}
      {tip && <div className="swt-only">{tip}</div>}
    </div>
  );
}

/**
 * 细分板块观察（今日看板）：手动勾选关注的行业/概念板块
 * - 默认收缩为一排板块条（名称 + 涨跌幅 + 涨跌家数），点击展开/收起，同一时间仅展开一个板块
 * - 展开面板：板块头部涨跌家数比例条 + 成分股左涨中平右跌三栏（各自限高滚动，空栏不渲染）
 * - 自选股加「自选」角标；点击个股跳 /stock/:code
 * - 板块清单与展开状态 localStorage 持久化；交易时段 60s/120s 轮询，收盘后定格
 */
export default function SectorWatch() {
  const navigate = useNavigate();
  const watchStocks = useWatchlist((s) => s.stocks);
  const watchCodes = useMemo(() => new Set(watchStocks.map((s) => s.code)), [watchStocks]);

  const [codes, setCodes] = useState<string[]>(() => lsGet(LS_CODES) ?? []);
  const [open, setOpen] = useState<string[]>(() => {
    // 旧版支持多开，迁移为单开：仅保留最后展开的一个
    return (lsGet(LS_OPEN) ?? []).slice(-1);
  });
  const [quotes, setQuotes] = useState<Record<string, BoardQuote>>({});
  const [status, setStatus] = useState<'loading' | 'ok' | 'fail'>('loading');
  const [stocksMap, setStocksMap] = useState<Record<string, StocksState>>({});

  // 板块管理选择器
  const [pickerOpen, setPickerOpen] = useState(false);
  const [draft, setDraft] = useState<string[]>([]);
  const [allBoards, setAllBoards] = useState<SectorBoard[] | null>(null);
  const [boardKind, setBoardKind] = useState<'industry' | 'concept'>('industry');
  const [search, setSearch] = useState('');
  const [boardsLoading, setBoardsLoading] = useState(false);
  const boardCacheRef = useRef<Record<string, SectorBoard[]>>({});

  /** 拉取成功标记（用于非交易时段拉一次后定格，不再轮询） */
  const quotesOkRef = useRef(false);
  const stocksOkRef = useRef(false);

  // 首次进入（本地无配置）：按引导名称从行业清单定位默认板块
  useEffect(() => {
    if (lsGet(LS_CODES) !== null) return;
    fetchAllBoards('industry')
      .then((list) => {
        const picked = SEED_NAMES
          .map((n) => list.find((b) => b.name === n || b.name.startsWith(n)))
          .filter((b): b is SectorBoard => !!b)
          .map((b) => b.code);
        if (picked.length > 0) setCodes((prev) => (prev.length > 0 ? prev : picked));
      })
      .catch(() => { /* 清单拉取失败保持空清单，由用户手动添加 */ });
  }, []);

  // 配置持久化
  useEffect(() => { lsSet(LS_CODES, codes); }, [codes]);
  useEffect(() => { lsSet(LS_OPEN, open); }, [open]);

  // 板块行情：挂载拉一次，交易时段每 60s 轮询，收盘后定格（空清单不拉取，空态由渲染层处理）
  const codesKey = codes.join(',');
  useEffect(() => {
    if (codesKey === '') return;
    let alive = true;
    const run = (force: boolean) => {
      if (!force && !isMarketLive() && quotesOkRef.current) return;
      fetchBoardQuotes(codesKey.split(','))
        .then((q) => { if (alive) { setQuotes(q); setStatus('ok'); quotesOkRef.current = true; } })
        .catch(() => { if (alive) setStatus('fail'); });
    };
    run(true);
    const timer = setInterval(() => run(false), QUOTES_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [codesKey]);

  // 展开板块的成分股：展开即拉，交易时段每 120s 轮询，收盘后定格
  const openKey = open.filter((c) => codes.includes(c)).join(',');
  useEffect(() => {
    const list = openKey ? openKey.split(',') : [];
    if (list.length === 0) return;
    let alive = true;
    const run = (force: boolean) => {
      if (!force && !isMarketLive() && stocksOkRef.current) return;
      for (const code of list) {
        fetchBoardStocksBoth(code, STOCK_LIMIT)
          .then((v) => { if (alive) { setStocksMap((m) => ({ ...m, [code]: v })); stocksOkRef.current = true; } })
          .catch(() => { if (alive) setStocksMap((m) => ({ ...m, [code]: 'fail' })); });
      }
    };
    run(true);
    const timer = setInterval(() => run(false), STOCKS_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [openKey]);

  const toggleBoard = (code: string) => {
    // 单开：再次点击收起，点击其他板块自动切换
    setOpen((o) => (o.includes(code) ? [] : [code]));
  };

  const removeBoard = (code: string) => {
    setCodes((c) => c.filter((x) => x !== code));
    setOpen((o) => o.filter((x) => x !== code));
  };

  const goStock = (e: React.MouseEvent, code: string) => {
    e.stopPropagation();
    if (code) navigate(`/stock/${code}`);
  };

  // 板块管理选择器
  const openPicker = () => {
    setDraft(codes);
    setSearch('');
    setPickerOpen(true);
    loadBoards(boardKind);
  };

  const loadBoards = (kind: 'industry' | 'concept') => {
    setBoardKind(kind);
    const cached = boardCacheRef.current[kind];
    if (cached) { setAllBoards(cached); return; }
    setAllBoards(null);
    setBoardsLoading(true);
    fetchAllBoards(kind)
      .then((list) => { boardCacheRef.current[kind] = list; setAllBoards(list); })
      .catch(() => setAllBoards(null))
      .finally(() => setBoardsLoading(false));
  };

  const toggleDraft = (code: string) => {
    setDraft((d) => (d.includes(code) ? d.filter((c) => c !== code) : [...d, code]));
  };

  const applyDraft = () => {
    setCodes(draft);
    setOpen((o) => o.filter((c) => draft.includes(c)));
    setPickerOpen(false);
  };

  const filteredBoards = useMemo(() => {
    if (!allBoards) return [];
    const kw = search.trim();
    if (!kw) return allBoards;
    return allBoards.filter((b) => b.name.includes(kw) || b.code.includes(kw.toUpperCase()));
  }, [allBoards, search]);

  const openPanels = open.filter((c) => codes.includes(c));

  return (
    <section className="panel sec swt-sec">
      <div className="sec-title" style={{ display: 'flex', alignItems: 'center' }}>
        细分板块观察
        {codes.length > 0 && (
          <span className={`tag ${status === 'ok' ? 'tag-accent' : status === 'loading' ? '' : 'tag-warn'}`} style={{ marginLeft: 8 }}>
            {status === 'ok' ? '实时' : status === 'loading' ? '加载中' : '拉取失败'}
          </span>
        )}
        <button className="ghost-btn swt-manage" onClick={openPicker}>＋ 管理板块</button>
      </div>

      {codes.length === 0 ? (
        <div className="swt-empty">尚未选择板块 · 点击右上「＋ 管理板块」添加关注的行业 / 概念板块</div>
      ) : (
        <div className="swt-chips">
          {codes.map((code) => {
            const q = quotes[code];
            const isOpen = open.includes(code);
            return (
              <button
                key={code}
                className={`swt-chip${isOpen ? ' swt-on' : ''}`}
                onClick={() => toggleBoard(code)}
                title={q ? `${q.name} · 点击${isOpen ? '收起' : '展开'}个股涨跌分栏` : code}
              >
                <span className="swt-cname">{q?.name ?? code}</span>
                <span className={`num swt-cpct${q ? ` ${pctClass(q.changePct)}` : ''}`}>{q ? pctText(q.changePct) : '—'}</span>
                <span className="swt-ccnt num">涨 {q?.upCount ?? '—'} · 跌 {q?.downCount ?? '—'}</span>
                <span
                  className="swt-x"
                  title="移除板块"
                  onClick={(e) => { e.stopPropagation(); removeBoard(code); }}
                >×</span>
              </button>
            );
          })}
        </div>
      )}

      {openPanels.map((code) => {
        const q = quotes[code];
        const st = stocksMap[code];
        const upN = q?.upCount ?? (st && st !== 'fail' ? st.up.length : null);
        const downN = q?.downCount ?? (st && st !== 'fail' ? st.down.length : null);
        const flatN = q && st && st !== 'fail' && upN != null && downN != null
          ? Math.max(st.total - upN - downN, 0)
          : null;
        return (
          <div key={code} className="swt-panel">
            <div className="swt-bh">
              <span className="swt-bname">{q?.name ?? code}</span>
              {q && <span className={`num swt-bpct ${pctClass(q.changePct)}`}>{pctText(q.changePct)}</span>}
              <span className="swt-bmeta num" title="平盘含停牌">
                {upN != null && downN != null ? (
                  <>涨 <span className="up">{upN}</span> · 跌 <span className="down">{downN}</span>{flatN != null && flatN > 0 ? ` · 平盘 ${flatN}` : ''}</>
                ) : '涨跌家数待更新'}
              </span>
            </div>
            {upN != null && downN != null && <RatioBar up={upN} down={downN} flat={flatN ?? 0} />}
            {st == null ? (
              <div className="sr-tip" style={{ padding: '10px 0' }}>成分股加载中…</div>
            ) : st === 'fail' ? (
              <div className="sr-tip" style={{ padding: '10px 0' }}>成分股拉取失败，等待下轮重试</div>
            ) : (
              <StockCols view={st} upN={upN} downN={downN} flatN={flatN} watchCodes={watchCodes} onGo={goStock} />
            )}
          </div>
        );
      })}

      <p className="sr-foot num">点击板块条展开个股涨跌分栏（单开，切换板块自动收起）· 左涨中平右跌 · 交易时段 60s/120s 轮询 · 收盘后定格</p>

      <Modal
        title="管理细分板块"
        open={pickerOpen}
        width={620}
        onCancel={() => setPickerOpen(false)}
        footer={[
          <Button key="cancel" onClick={() => setPickerOpen(false)}>取消</Button>,
          <Button key="ok" type="primary" onClick={applyDraft}>确定（已选 {draft.length}）</Button>,
        ]}
      >
        <div className="swt-picker-bar">
          <Segmented
            size="small"
            options={[{ label: '行业', value: 'industry' }, { label: '概念', value: 'concept' }]}
            value={boardKind}
            onChange={(v) => loadBoards(v as 'industry' | 'concept')}
          />
          <Input
            placeholder="搜索板块名称 / 代码"
            allowClear
            size="small"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ width: 200 }}
          />
        </div>
        {boardsLoading ? (
          <div className="swt-picker-tip">板块清单加载中…</div>
        ) : allBoards == null ? (
          <div className="swt-picker-tip">板块清单拉取失败 · <a onClick={() => loadBoards(boardKind)}>重试</a></div>
        ) : filteredBoards.length === 0 ? (
          <div className="swt-picker-tip">无匹配板块</div>
        ) : (
          <div className="swt-picker-list">
            {filteredBoards.map((b) => (
              <div key={b.code} className="swt-picker-item" onClick={() => toggleDraft(b.code)}>
                <Checkbox checked={draft.includes(b.code)} onClick={(e) => e.stopPropagation()} />
                <span className="swt-p-name">{b.name}</span>
                <span className="num swt-p-code">{b.code}</span>
                <span className={`num swt-p-pct ${pctClass(b.changePct)}`}>{pctText(b.changePct)}</span>
              </div>
            ))}
          </div>
        )}
      </Modal>
    </section>
  );
}
