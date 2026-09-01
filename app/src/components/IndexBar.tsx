import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { LeftOutlined, RightOutlined, DownOutlined, UpOutlined } from '@ant-design/icons';
import { fetchIndexQuotes, type IndexQuote } from '../api/market';
import { startFreshPoll } from '../utils/poll';

/** 涨跌着色类名：红涨绿跌 */
const cls = (v: number) => (v >= 0 ? 'up' : 'down');
const signed = (v: number, digits = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;

/**
 * A 股指数栏（今日看板/个股中心/账户交易共用）
 * - 收起态：一行小 chip「简称 点位」，横向拖动或箭头切换
 * - 展开态：完整卡片「全名 + 点位 + 涨跌额 + 涨跌幅」
 * - 点击任一指数跳详情页（路由带市场前缀消歧，如 /stock/sh000001）
 * - 5s 自动轮询 + 新鲜度保底（批量单请求），拉取失败显示占位不阻塞页面
 */
export default function IndexBar() {
  const navigate = useNavigate();
  const [items, setItems] = useState<IndexQuote[]>([]);
  const [status, setStatus] = useState<'loading' | 'ok' | 'fail'>('loading');
  const [collapsed, setCollapsed] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return startFreshPoll(async (signal) => {
      try {
        const d = await fetchIndexQuotes(signal);
        if (signal.aborted) return;
        setItems(d);
        setStatus('ok');
      } catch {
        if (!signal.aborted) setStatus('fail');
      }
    }, 5_000, { immediate: true });
  }, []);

  // 鼠标按住拖动横向滚动（触摸板/触摸设备的原生滚动天然支持）
  const drag = useRef({ down: false, x: 0, left: 0, moved: false, route: '' });
  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el) return;
    drag.current = {
      down: true, x: e.clientX, left: el.scrollLeft, moved: false,
      route: (e.target as HTMLElement).closest('[data-route]')?.getAttribute('data-route') ?? '',
    };
    el.setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el || !drag.current.down) return;
    if (Math.abs(e.clientX - drag.current.x) > 4) drag.current.moved = true;
    el.scrollLeft = drag.current.left - (e.clientX - drag.current.x);
  };
  // 松开时若未拖动（位移 <4px 视为点击）：跳转指数详情
  const onUp = () => {
    if (drag.current.down && !drag.current.moved && drag.current.route) {
      navigate(`/stock/${drag.current.route}`);
    }
    drag.current.down = false;
  };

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
            <span className="idx-chip" key={i.code} data-route={i.route} title={`${i.name} · 点击查看详情`}>
              <span className="c-name">{i.short}</span>
              <span className={`num c-px ${cls(i.changePct)}`}>{i.value.toFixed(2)}</span>
            </span>
          ))
        ) : (
          // 展开态：全名 + 点位 + 涨跌额 + 涨跌幅
          items.map((i) => (
            <div className="idx-card" key={i.code} data-route={i.route} title={`${i.name} · 点击查看详情`}>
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
