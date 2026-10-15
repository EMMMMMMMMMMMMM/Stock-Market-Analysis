// 固定且递增的完整历史窗口，组件重试与接口响应共用同一组数据。
export const quoteRows = Array.from({ length: 50 }, (_, index) => new Date(Date.UTC(2026, 7, 1 + index)))
  .filter(date => date.getUTCDay() > 0 && date.getUTCDay() < 6)
  .slice(0, 35)
  .map((date, index) => [date.toISOString().slice(0, 10), `${100 + index}`, `${102 + index}`, `${103 + index}`, `${99 + index}`, '10000']);

export const retryBars = quoteRows.map(([tradeDate, open, close, high, low, volume]) => ({
  tradeDate, open: +open, close: +close, high: +high, low: +low, volume: +volume,
}));
