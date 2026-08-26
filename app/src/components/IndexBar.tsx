import { useEffect, useRef, useState } from 'react';
import { LeftOutlined, RightOutlined, DownOutlined, UpOutlined } from '@ant-design/icons';
import { fetchIndexQuotes, type IndexQuote } from '../api/market';

/** 涨跌着色类名：红涨绿跌 */
const cls = (v: number) => (v >= 0 ? 'up' : 'down');
const signed = (v: number, digits = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;

/**
 * A 股指数栏（个股中心/账户交易共用）
 * - 收起态：一行小 chip「简称 点位」，横向拖动或箭头切换
 * - 展开态：完整卡片「全名 + 点位 + 涨跌额 + 涨跌幅」
 * - 30s 自动轮询，拉取失败显示占位不阻塞页面
 */
export default function IndexBar() {
  const [items, setItems] = useState<IndexQuote[]>([]);
  const [status, setStatus] = useState<'loading' | 'ok' | 'fail'>('loading');
  const [collapsed, setCollapsed] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    const load = () => {
      fetchIndexQuotes()
        .then((d) => { if (alive) { setItems(d); setStatus('ok'); } })
        .catch(() => { if (alive) setStatus('fail'); });
    };
    load();
    const id = setInterval(load, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  // 鼠标按住拖动横向滚动（触摸板/触摸设备的原生滚动天然支持）
  const drag = useRef({ down: false, x: 0, left: 0 });
  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el) return;
    drag.current = { down: true, x: e.clientX, left: el.scrollLeft };
    el.setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el || !drag.current.down) return;
    el.scrollLeft = drag.current.left - (e.clientX - drag.current.x);
  };
  const onUp = () => { drag.current.down = false; };

  // 点击箭头切换（一次滚动约两张卡片宽度）
  const nudge = (dir: 1 | -1) =>
    scrollRef.current?.scrollBy({ left: dir * 260, behavior: 'smooth' });

  if (status === 'loading' && items.length === 0) {
    return <div className="idx-bar idx-placeholder">指数加载中…</div>;
  }
  if (status === 'fail' && items.length === 0) {
    return <div className="idx-bar idx-placeholder">指数拉取失败，等待下轮重试</div>;
  }

  return (
    <div className="idx-bar">
      <button className="idx-arrow" title="向左" onClick={() => nudge(-1)}><LeftOutlined /></button>
      <div
        ref={scrollRef}
        className={`idx-scroll ${collapsed ? 'idx-collapsed' : ''} ${drag.current.down ? 'dragging' : ''}`}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      >
        {collapsed ? (
          // 收起态：简称 + 点位
          items.map((i) => (
            <span className="idx-chip" key={i.code}>
              <span className="c-name">{i.short}</span>
              <span className={`num c-px ${cls(i.changePct)}`}>{i.value.toFixed(2)}</span>
            </span>
          ))
        ) : (
          // 展开态：全名 + 点位 + 涨跌额 + 涨跌幅
          items.map((i) => (
            <div className="idx-card" key={i.code}>
              <div className="c-name">{i.name}</div>
              <div className={`num c-val ${cls(i.changePct)}`}>{i.value.toFixed(2)}</div>
              <div className={`num c-sub ${cls(i.changePct)}`}>
                {signed(i.change)} · {signed(i.changePct)}%
              </div>
            </div>
          ))
        )}
      </div>
      <button className="idx-arrow" title="向右" onClick={() => nudge(1)}><RightOutlined /></button>
      <button
        className="idx-toggle"
        onClick={() => setCollapsed((c) => !c)}
        title={collapsed ? '展开完整行情' : '收起为简要行情'}
      >
        {collapsed ? '展开' : '收起'} {collapsed ? <DownOutlined /> : <UpOutlined />}
      </button>
    </div>
  );
}
