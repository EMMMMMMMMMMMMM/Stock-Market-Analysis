import { describe, expect, it } from 'vitest';
import { describeNews, recentRiskAnnouncement, formatFlow, nearestResistance, summarizeFundFlow } from '../detailPresentation';
import type { FundFlowDay } from '../types';
import type { ResLevel } from '../resistance';

const day = (date: string, main: number): FundFlowDay => ({ date, main, large: main, superLarge: 0, mid: 0, small: 0 });
describe('详情展示的有效数据边界', () => {
  it('异常波动与风险提示优先，不把普通股东公告归入风险', () => {
    for (const title of ['国芳集团:股票交易异常波动公告','股票交易严重异常波动公告','股票交易风险提示公告','停牌核查公告']) expect(describeNews({ title,time:'',source:'',sentiment:'neutral' }).category).toBe('监管与风险');
    expect(describeNews({ title:'股东会决议公告',time:'',source:'',sentiment:'neutral' }).category).toBe('股东与回购');
  });
  it('近期风险提示只取公司公告，排除未来与满30日历史，选最新公告日期', () => {
    const item = (noticeDate: string) => ({ title:'股票交易异常波动公告',kind:'announcement' as const,noticeDate,time:noticeDate,source:'公司公告',sentiment:'neutral' as const });
    expect(recentRiskAnnouncement([item('2026-09-05'),item('2026-10-06'),{...item('2026-10-05'),kind:undefined},item('2026-09-23')],'2026-10-05')?.noticeDate).toBe('2026-09-23');
    expect(recentRiskAnnouncement([item('2026-09-05')],'2026-10-05')).toBeUndefined();
  });
  it('不足五日保持真实样本数，按日期去重排序且不计非法金额', () => {
    const result = summarizeFundFlow([day('2026-09-30', 100), day('2026-09-29', -20), day('2026-09-30', 120), day('2026-09-28', NaN)]);
    expect(result.count).toBe(2); expect(result.total).toBe(100); expect(result.latest?.main).toBe(120);
    expect(result.days.map(d => d.date)).toEqual(['2026-09-29', '2026-09-30']);
  });
  it('五日累计不混入更早数据，金额单位明确', () => {
    const result = summarizeFundFlow(Array.from({ length: 6 }, (_, i) => day(`2026-09-${24 + i}`, i === 0 ? 99999 : 1)));
    expect(result.count).toBe(5); expect(result.total).toBe(5);
    expect(formatFlow(-12000)).toBe('-1.20 亿'); expect(formatFlow(0)).toBe('0 万'); expect(formatFlow(NaN)).toBe('—');
  });
  it('压力按距离排序而非强度排序，并隔离无效值', () => {
    const levels = [{ key: '远', value: 12, distPct: 20 }, { key: '近', value: 10.1, distPct: 1 }, { key: '坏', value: NaN, distPct: 0 }] as ResLevel[];
    expect(nearestResistance(levels).map(l => l.key)).toEqual(['近', '远']); expect(levels[0].key).toBe('远');
  });
  it('终止优先于计划，进展标签不把提议写成完成', () => {
    const news = (title: string) => describeNews({ title, time: '', sentiment: 'neutral', source: '' });
    expect(news('拟回购股份').progress).toBe('拟实施');
    expect(news('终止拟回购计划').progress).toBe('终止／撤回');
    expect(news('完成回购股份').progress).toBe('已完成');
    expect(news('关于回复问询函')).toEqual({ category: '监管与风险', progress: null });
  });
  it('公告类别补充标题，分红融资与完整报告正确分流', () => {
    const announcement = (title: string, topics: string[] = []) => describeNews({ title, topics, kind: 'announcement', time: '', sentiment: 'neutral', source: '' });
    expect(announcement('工商银行2026半年度报告').category).toBe('业绩');
    expect(announcement('工商银行H股公告-2026中期报告').category).toBe('业绩');
    expect(announcement('工行优2股息派发实施公告').category).toBe('分红与融资');
    expect(announcement('审议分配方案', ['分配方案决议公告']).category).toBe('分红与融资');
    expect(announcement('境外无固定期限资本债券赎回完成').category).toBe('分红与融资');
    expect(announcement('证券变动月报表').category).toBe('其他公告');
    expect(announcement('收到行政处罚，拟回购').category).toBe('监管与风险');
  });
});
