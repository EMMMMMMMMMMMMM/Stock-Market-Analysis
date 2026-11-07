// 固定且递增的完整历史窗口，末根交易日严格等于受控收盘日期 2026-09-30
function getTradingDaysEndingAt(endDateStr, count = 35) {
  const days = [];
  const cur = new Date(endDateStr + 'T00:00:00Z');
  while (days.length < count) {
    const dayOfWeek = cur.getUTCDay();
    if (dayOfWeek !== 0 && dayOfWeek !== 6) {
      days.unshift(cur.toISOString().slice(0, 10));
    }
    cur.setUTCDate(cur.getUTCDate() - 1);
  }
  return days;
}

const tradingDays = getTradingDaysEndingAt('2026-09-30', 35);

export const quoteRows = tradingDays.map((dateStr, index) => {
  const base = 100 + index;
  return [
    dateStr,
    `${base}`,
    `${base + 2}`,
    `${base + 3}`,
    `${base - 1}`,
    '100000',
  ];
});

export const retryBars = quoteRows.map(([tradeDate, open, close, high, low, volume]) => ({
  tradeDate,
  open: +open,
  close: +close,
  high: +high,
  low: +low,
  volume: +volume,
}));
