import type { OrderLevel } from '../api/market';

/**
 * 五档买卖盘展示组件
 * layout="horizontal"：左卖右买，当前价居中（默认）
 * layout="vertical"：卖盘在上（卖五→卖一），买盘在下（买一→买五），当前价居中分隔
 */
export default function OrderBook({
  bids,
  asks,
  currentPrice,
  layout = 'horizontal',
}: {
  bids: OrderLevel[];
  asks: OrderLevel[];
  currentPrice?: number;
  layout?: 'horizontal' | 'vertical';
}) {
  if (bids.length === 0 && asks.length === 0) {
    return (
      <div className="placeholder-box" style={{ padding: 20 }}>
        <p>暂无买卖盘数据</p>
        <p className="ph-sub">盘中自动刷新，休市或接口异常时显示空</p>
      </div>
    );
  }

  const maxVol = Math.max(
    ...bids.map((b) => b.vol),
    ...asks.map((a) => a.vol),
    1,
  );

  const renderRow = (level: OrderLevel, idx: number, side: 'bid' | 'ask') => {
    const pct = (level.vol / maxVol) * 100;
    const isUp = level.price >= (currentPrice ?? level.price);
    return (
      <div className="ob-row" key={`${side}-${idx}`}>
        <span className={`ob-label ${side === 'ask' ? 'ask' : 'bid'}`}>
          {side === 'ask' ? `卖${idx + 1}` : `买${idx + 1}`}
        </span>
        <span className={`num ob-price ${isUp ? 'up' : 'down'}`}>
          {level.price.toFixed(2)}
        </span>
        <div className="ob-vol-wrap">
          <div
            className={`ob-vol-bar ${side === 'ask' ? 'ask' : 'bid'}`}
            style={{ width: `${pct}%` }}
          />
          <span className="num ob-vol">{level.vol}</span>
        </div>
      </div>
    );
  };

  // 卖档从高到低排列（卖五在上，卖一在下），买档从高到低排列（买一在上，买五在下）
  const askRows = [...asks].reverse();
  const bidRows = bids;

  if (layout === 'vertical') {
    return (
      <div className="order-book ob-vertical">
        <div className="ob-section">
          <div className="ob-header">委托卖盘</div>
          {askRows.map((l, i) => renderRow(l, asks.length - 1 - i, 'ask'))}
        </div>
        <div className="ob-section">
          <div className="ob-header">委托买盘</div>
          {bidRows.map((l, i) => renderRow(l, i, 'bid'))}
        </div>
      </div>
    );
  }

  return (
    <div className="order-book">
      <div className="ob-columns">
        <div className="ob-col">
          <div className="ob-header">委托卖盘</div>
          {askRows.map((l, i) => renderRow(l, asks.length - 1 - i, 'ask'))}
        </div>
        <div className="ob-col">
          <div className="ob-header">委托买盘</div>
          {bidRows.map((l, i) => renderRow(l, i, 'bid'))}
        </div>
      </div>
      {currentPrice != null && (
        <div className="ob-current">
          <span className={`num ${asks[0]?.price && currentPrice >= asks[0]?.price ? 'up' : 'down'}`}>
            {currentPrice.toFixed(2)}
          </span>
        </div>
      )}
    </div>
  );
}
