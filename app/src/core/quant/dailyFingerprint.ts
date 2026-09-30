/** 日 K 完整数据指纹：日期及开高低收量共同决定诊断版本。 */
export function dailyBarFingerprint(bar: {
  date?: string;
  tradeDate?: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}): string {
  const date = (bar.tradeDate || bar.date || '').slice(0, 10);
  return `${date}_o:${bar.open}_h:${bar.high}_l:${bar.low}_c:${bar.close}_v:${bar.volume ?? 'none'}`;
}
