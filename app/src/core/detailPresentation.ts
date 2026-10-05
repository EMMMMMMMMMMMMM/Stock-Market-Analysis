import type { ResLevel } from './resistance';
import type { StockNews } from './sector';

/** 展示计算只消费真实有效样本，不参与信号判定。 */
export function summarizeFundFlow<T extends { date: string; main: number }>(input: T[]) {
  const days = [...new Map(input.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d.date) && Number.isFinite(d.main)).map(d => [d.date, d])).values()]
    .sort((a, b) => a.date.localeCompare(b.date));
  const recent = days.slice(-5);
  return { days: days.slice(-10), latest: days.at(-1), count: recent.length, total: recent.reduce((n, d) => n + d.main, 0) };
}

export function formatFlow(value: number | undefined) {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${Math.abs(value) >= 10000 ? (value / 10000).toFixed(2) + ' 亿' : value.toFixed(0) + ' 万'}`;
}

export function nearestResistance(levels: ResLevel[]) {
  return levels.filter(l => Number.isFinite(l.value) && l.value > 0 && Number.isFinite(l.distPct) && l.distPct >= 0)
    .slice().sort((a, b) => a.distPct - b.distPct);
}

/** 新闻标签属于标题规则提示，不能代替原文事件核验。 */
export type EventMessage = StockNews & { kind?: 'announcement'; topics?: string[]; noticeDate?: string; publishedAt?: string | null };
export const MESSAGE_CATEGORIES = ['全部', '业绩', '分红与融资', '股东与回购', '监管与风险', '经营事件', '其他公告', '相关资讯'];
export function describeNews(news: EventMessage) {
  const title = news.title;
  const text = `${title} ${(news.topics ?? []).join(' ')}`;
  const category = /处罚|罚没|罚单|立案|诉讼|问询|退市|警示|监管措施|异常波动|严重异常|风险提示|股价异动|停牌核查/.test(text) ? '监管与风险'
    : /减持|增持|回购|股东大会|股东会|权益变动/.test(text) ? '股东与回购'
    : /分红|派息|股息|利润分配|分配方案|分配预案|配股|增发|发行[AH]股|发行股票|资本债|二级资本|中期票据/.test(text) ? '分红与融资'
    : /业绩|季报|年报|半年报|年度报告|半年度报告|中期报告|季度报告|预盈|预亏/.test(text) ? '业绩'
    : /中标|订单|合同|重组|并购/.test(text) ? '经营事件'
    : news.kind === 'announcement' ? '其他公告' : '相关资讯';
  const progress = /终止|取消|撤回/.test(title) ? '终止／撤回' : /完成|实施完毕/.test(title) ? '已完成' : /获批|通过|批准/.test(title) ? '已获批／通过' : /拟|计划/.test(title) ? '拟实施' : null;
  return { category, progress };
}

/** 只提示已加载的近期公司风险公告，不把历史公告包装成实时处罚。 */
export function recentRiskAnnouncement(items: EventMessage[], asOf: string) {
  const end = Date.parse(`${asOf}T00:00:00Z`);
  return items.filter(n => {
    const date = n.noticeDate ?? n.time.slice(0, 10);
    const age = (end - Date.parse(`${date}T00:00:00Z`)) / 86400000;
    return n.kind === 'announcement' && describeNews(n).category === '监管与风险' && age >= 0 && age < 30;
  }).sort((a, b) => (b.noticeDate ?? b.time).localeCompare(a.noticeDate ?? a.time))[0];
}
