import type { TradeRecord } from '../stores/account';

/** 导出表头（顺序即列顺序，导入按同名列解析） */
const CSV_HEADER = ['时间', '账户', '代码', '名称', '方向', '价格', '数量', '佣金', '印花税', '过户费'];

/** CSV 字段转义：含逗号/引号/换行时用双引号包裹，内部引号加倍 */
function esc(v: string): string {
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** 导出交易记录为 CSV 并触发浏览器下载（UTF-8 BOM，Excel 可直接打开） */
export function downloadTradesCsv(trades: TradeRecord[], accountNameOf: (id: string) => string): void {
  const lines = [
    CSV_HEADER.join(','),
    ...trades.map((t) => [
      t.time,
      accountNameOf(t.accountId),
      t.code,
      t.name,
      t.direction === 'buy' ? '买入' : '卖出',
      t.price.toFixed(2),
      String(t.qty),
      (t.commission ?? 0).toFixed(2),
      (t.stampTax ?? 0).toFixed(2),
      (t.transferFee ?? 0).toFixed(2),
    ].map((x) => esc(String(x))).join(',')),
  ];
  const blob = new Blob([`\uFEFF${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `StockRadar交易记录_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

/** 解析 CSV 文本为二维数组（支持双引号包裹与 "" 转义，兼容 \r\n 换行，跳过空行） */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += c;
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += c;
    }
  }
  row.push(field);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}

/** 导入行解析结果（账户以名称承载，导入时再映射/创建） */
export interface ParsedTrade {
  time: string;
  accountName: string;
  code: string;
  name: string;
  direction: 'buy' | 'sell';
  price: number;
  qty: number;
  commission?: number;
  stampTax?: number;
  transferFee?: number;
}

/** 数值列解析：空串 → undefined（导入后按当前费率估算），非法值 → undefined */
function numOrUndef(raw: string): number | undefined {
  if (raw === '') return undefined;
  const v = +raw;
  return Number.isFinite(v) ? +v.toFixed(2) : undefined;
}

/** CSV 文本 → 交易记录数组（首行含「时间」表头自动跳过；非法行收集原因） */
export function parseTradesCsv(text: string): { trades: ParsedTrade[]; errors: string[] } {
  const rows = parseCsv(text);
  const trades: ParsedTrade[] = [];
  const errors: string[] = [];
  const start = rows.length > 0 && rows[0].includes('时间') ? 1 : 0;
  for (let i = start; i < rows.length; i++) {
    const r = rows[i].map((s) => s.trim());
    const line = i + 1;
    if (r.length < 7) {
      errors.push(`第 ${line} 行：字段不足（需 时间/账户/代码/名称/方向/价格/数量）`);
      continue;
    }
    const [time, accountName, code, name, dirRaw, priceRaw, qtyRaw, comRaw, taxRaw, feeRaw] = r;
    const direction = dirRaw === '买入' || dirRaw === 'buy' ? 'buy'
      : dirRaw === '卖出' || dirRaw === 'sell' ? 'sell'
      : null;
    const price = +priceRaw;
    const qty = Math.round(+qtyRaw);
    if (!time) errors.push(`第 ${line} 行：时间为空`);
    else if (!/^\d{6}$/.test(code)) errors.push(`第 ${line} 行：代码「${code}」非 6 位数字`);
    else if (!direction) errors.push(`第 ${line} 行：方向「${dirRaw}」无法识别（应为 买入/卖出）`);
    else if (!(price > 0)) errors.push(`第 ${line} 行：价格「${priceRaw}」非法`);
    else if (!(qty > 0)) errors.push(`第 ${line} 行：数量「${qtyRaw}」非法`);
    else {
      trades.push({
        time, accountName, code, name: name || code, direction, price, qty,
        commission: numOrUndef(comRaw),
        stampTax: numOrUndef(taxRaw),
        transferFee: numOrUndef(feeRaw),
      });
    }
  }
  return { trades, errors };
}
