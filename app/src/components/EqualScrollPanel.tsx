import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/**
 * 等高滚动面板：与同 grid 行的另一栏自动等高（grid 默认 stretch 拉伸，无需 JS 互测），
 * 面板上限 480px 防止长列表把页面拉长；内容超出时列表区内部滚动、标题固定，
 * 未滚到底时底部出现"下方还有 N 条 · 点击滚动到底"提示条（点击平滑滚底，
 * 滚到底自动消失——onScroll 实时检测，程序化滚动同样生效）。
 */
export default function EqualScrollPanel({
  titleExtra,
  count,
  unit,
  children,
}: { titleExtra?: ReactNode; count: number; unit?: string; children: ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  // 溢出检测：滚动位置 + 容器尺寸（内容增删/窗口变化）双通道
  const check = () => {
    const el = scrollRef.current;
    if (!el) { setMore(false); return; }
    setMore(el.scrollTop + el.clientHeight < el.scrollHeight - 2);
  };
  useLayoutEffect(() => {
    check();
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [count]);

  return (
    <section className="panel sec esp-panel">
      <div className="sec-title">
        {titleExtra}
        <span className="tag" style={{ marginLeft: 8 }}>{count} 条</span>
      </div>
      <div className="res-scroll" ref={scrollRef} onScroll={check}>
        {children}
      </div>
      {more && count > 0 && (
        <button
          type="button"
          className="res-scroll-hint"
          onClick={() => scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })}
        >
          ↓ 下方还有{unit ?? ''}（共 {count} 条）· 点击滚动到底
        </button>
      )}
    </section>
  );
}
