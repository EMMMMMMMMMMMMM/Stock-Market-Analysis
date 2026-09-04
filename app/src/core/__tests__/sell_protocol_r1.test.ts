/**
 * 卖出协议 R1「事件日顺延 1 天」单元测试（3R 决策记录，2026-09-04 落地）：
 * 覆盖四类路径：无事件现行口径、观察窗撞事件反应日顺延（宇通客车 2026-08-07 真实案例回放）、
 * T+3 未到先行延长、T+3 资金流缺失退化现行 T=2；另覆盖 FOMC 固定反应日与事件落在
 * 基础窗外（T+3 之后）不触发顺延的边界；与回测 research_event_defer.mjs 的 R1 语义同构
 */
import { describe, expect, test } from 'vitest';
import { buildSellProtocol, PROTO_WINDOW, windowRuleText } from '../sellProtocol';
import type { FundFlowDay, KLineItem, SignalPoint } from '../types';

/** 构造一根日K（收盘价即可——协议仅使用日期序列） */
const bar = (date: string, close: number): KLineItem =>
  ({ date, open: close, high: close, low: close, close, volume: 1000 });

/** 构造资金流日（仅净占比参与判定） */
const ff = (date: string, mainPct: number, smallPct = -mainPct): FundFlowDay =>
  ({ date, main: 0, superLarge: 0, large: 0, mid: 0, small: 0, mainPct, smallPct });

/** 构造 S 信号点（绕开指标计算，直接注入协议） */
const sig = (date: string): SignalPoint =>
  ({ date, type: 'S', price: 31.90, reason: 'MACD 死叉', sources: ['MACD'] });

/** 2026-08 真实交易日序列（8 月无 A 股节假日）与宇通客车案例资金流（3R 节核实数据） */
const AUG = ['2026-08-03', '2026-08-04', '2026-08-05', '2026-08-06', '2026-08-07',
  '2026-08-10', '2026-08-11', '2026-08-12', '2026-08-13', '2026-08-14', '2026-08-17', '2026-08-18'];
const YT_FF: FundFlowDay[] = [
  ff('2026-08-10', -1.68), ff('2026-08-11', -7.13), ff('2026-08-12', 8.73),
  ff('2026-08-13', 6.32), ff('2026-08-14', 7.62), ff('2026-08-17', 6.21), ff('2026-08-18', 3.10),
];

describe('R1 事件顺延 · 宇通客车 2026-08-07 案例回放（观察窗撞 08-10 非农反应日）', () => {
  test('T+3（08-12）回流 8.73% → R1 延长窗判熔断（现行 T=2 口径判无回流）', () => {
    // daily 截至 08-12：信号 08-07，T+1=08-10（非农反应日）、T+2=08-11、T+3=08-12
    const daily = AUG.slice(0, 8).map((d, i) => bar(d, 31.90 - i * 0.3));
    const view = buildSellProtocol(daily, [sig('2026-08-07')], YT_FF, null, '600066');
    expect(view).not.toBeNull();
    expect(view!.daysSince).toBe(3);
    expect(view!.windowDays).toBe(3);
    expect(view!.eventDefer).toEqual({ type: 'NFP', hitDate: '2026-08-10' });
    // 08-10/08-11 净占比 −1.68/−7.13 均未过 5%，现行口径此处应无回流；R1 纳入 08-12 的 +8.73% → 熔断
    expect(view!.reflow).toEqual({ date: '2026-08-12', pct: 8.73 });
    expect(view!.phase).toBe('halt');
    expect(view!.phaseText).toContain('3/3');
    expect(view!.phaseText).toContain('事件顺延');
    expect(view!.windowFfDays).toBe(3);
  });

  test('T+2（08-11）盘中：T+3 未到先行延长，无回流 → 观察期第 2/3 日', () => {
    const daily = AUG.slice(0, 7).map((d, i) => bar(d, 31.90 - i * 0.3));
    const view = buildSellProtocol(daily, [sig('2026-08-07')], YT_FF, null, '600066');
    expect(view!.daysSince).toBe(2);
    expect(view!.windowDays).toBe(3);
    expect(view!.eventDefer).toEqual({ type: 'NFP', hitDate: '2026-08-10' });
    expect(view!.reflow).toBeNull();
    expect(view!.phase).toBe('watch');
    expect(view!.phaseText).toBe('观察期 第 2/3 日 · 事件顺延');
  });

  test('T+3 资金流缺失 → 退化为现行 T=2：无回流、窗口已过', () => {
    const daily = AUG.slice(0, 8).map((d, i) => bar(d, 31.90 - i * 0.3));
    const ffNoT3 = YT_FF.filter((d) => d.date < '2026-08-12'); // 资金流仅到 08-11
    const view = buildSellProtocol(daily, [sig('2026-08-07')], ffNoT3, null, '600066');
    expect(view!.daysSince).toBe(3);
    expect(view!.windowDays).toBe(2);
    expect(view!.eventDefer).toEqual({ type: 'NFP', hitDate: '2026-08-10' });
    expect(view!.reflow).toBeNull();
    expect(view!.phase).toBe('passed');
    expect(view!.phaseText).toContain('退化 T=2');
  });

  test('窗口过后曾熔断：daily 走到 08-14 → passed-halt（顺延窗 3 日）', () => {
    const daily = AUG.slice(0, 10).map((d, i) => bar(d, 31.90 - i * 0.3));
    const view = buildSellProtocol(daily, [sig('2026-08-07')], YT_FF, null, '600066');
    expect(view!.daysSince).toBe(5);
    expect(view!.windowDays).toBe(3);
    expect(view!.phase).toBe('passed-halt');
    expect(view!.phaseText).toBe('窗口已过 · 曾熔断');
  });
});

describe('R1 事件顺延 · 边界路径', () => {
  test('无事件命中：现行 T=2 口径行为不变（passed 从第 3 个交易日起）', () => {
    // 信号 08-03：T+1=08-04、T+2=08-05、T+3=08-06，均无事件反应日；daily 截至信号后 3 个交易日
    const daily = AUG.slice(0, 4).map((d, i) => bar(d, 31.90 - i * 0.3));
    const view = buildSellProtocol(daily, [sig('2026-08-03')], YT_FF, null, '600066');
    expect(view!.windowDays).toBe(PROTO_WINDOW);
    expect(view!.eventDefer).toBeNull();
    expect(view!.daysSince).toBe(3);
    expect(view!.phase).toBe('passed');
    // 08-12 的 +8.73% 在 T+3 之外，不计入回流（现行口径）
    expect(view!.reflow).toBeNull();
  });

  test('FOMC 固定反应日命中（2026-09-17 为 T+2）→ 顺延至 3 日', () => {
    const SEP = ['2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17'];
    const daily = SEP.map((d, i) => bar(d, 31.90 - i * 0.3));
    const ffDays = [ff('2026-09-16', -2.0), ff('2026-09-17', -3.0)];
    const view = buildSellProtocol(daily, [sig('2026-09-15')], ffDays, null, '600066');
    expect(view!.daysSince).toBe(2);
    expect(view!.windowDays).toBe(3);
    expect(view!.eventDefer).toEqual({ type: 'FOMC', hitDate: '2026-09-17' });
    expect(view!.phase).toBe('watch');
    expect(view!.phaseText).toBe('观察期 第 2/3 日 · 事件顺延');
  });

  test('事件反应日落在 T+3（基础窗外）→ 不触发顺延', () => {
    // 信号 2026-09-28（国庆前最后交易日口径）：T+1=09-29、T+2=09-30；非农 10-02 发布 → 反应日 10-09=T+3，不在基础窗内
    const daily = ['2026-09-28', '2026-09-29', '2026-09-30', '2026-10-09'].map((d, i) => bar(d, 31.90 - i * 0.3));
    const ffDays = [ff('2026-09-29', -2.0), ff('2026-09-30', -1.0), ff('2026-10-09', 6.5)];
    const view = buildSellProtocol(daily, [sig('2026-09-28')], ffDays, null, '600066');
    expect(view!.windowDays).toBe(2);
    expect(view!.eventDefer).toBeNull();
    expect(view!.reflow).toBeNull(); // 10-09 的回流在现行 T=2 窗外
  });

  test('非农反应日按「发布日后首个交易日」推算（发布日 09-04 周五 → 反应日 09-07 周一为 T+1）', () => {
    const daily = ['2026-09-03', '2026-09-04', '2026-09-07', '2026-09-08'].map((d, i) => bar(d, 31.90 - i * 0.3));
    const ffDays = [ff('2026-09-07', -1.0), ff('2026-09-08', -2.0)];
    const view = buildSellProtocol(daily, [sig('2026-09-04')], ffDays, null, '600066');
    expect(view!.eventDefer).toEqual({ type: 'NFP', hitDate: '2026-09-07' });
    expect(view!.windowDays).toBe(3);
  });
});

describe('R1 · 信号日恰为非农发布日的 T+0 确定性预延（159242 活案例口径，2026-09-04）', () => {
  test('T+0 晚间：懒检测无法命中（反应日 09-07 未入 K 线），预延分支先行延长至 3 日', () => {
    // 信号 09-04 = 非农发布日；K 线仅到当日收盘，postDates 为空 → 懒检测 miss → pending 预延
    const daily = ['2026-09-02', '2026-09-03', '2026-09-04'].map((d, i) => bar(d, 31.90 - i * 0.3));
    const view = buildSellProtocol(daily, [sig('2026-09-04')], [], null, '159242');
    expect(view!.daysSince).toBe(0);
    expect(view!.windowDays).toBe(3);
    expect(view!.eventDefer).toEqual({ type: 'NFP', hitDate: '2026-09-04', pending: true });
    expect(view!.phase).toBe('trigger');
    expect(view!.advice.detail).toContain('非农发布日');
    expect(view!.advice.detail).toContain('余仓 3 个交易日');
  });

  test('T+1 接管：反应日 09-07 K 线出现后懒检测命中，hitDate 换为真实反应日、pending 消除', () => {
    const daily = ['2026-09-03', '2026-09-04', '2026-09-07'].map((d, i) => bar(d, 31.90 - i * 0.3));
    const view = buildSellProtocol(daily, [sig('2026-09-04')], [ff('2026-09-07', -1.0)], null, '159242');
    expect(view!.eventDefer).toEqual({ type: 'NFP', hitDate: '2026-09-07' });
    expect(view!.windowDays).toBe(3);
    expect(view!.daysSince).toBe(1);
    expect(view!.phaseText).toBe('观察期 第 1/3 日 · 事件顺延');
  });

  test('信号日非发布日（发布日在未来）：T+0 不预延（反应日是否入窗待懒检测实证，决策时点前必达）', () => {
    // 信号 09-03（周四），非农 09-04（周五）发布、反应日 09-07=T+2：T+0 晚间维持现行口径
    const daily = ['2026-09-01', '2026-09-02', '2026-09-03'].map((d, i) => bar(d, 31.90 - i * 0.3));
    const view = buildSellProtocol(daily, [sig('2026-09-03')], [], null, '600066');
    expect(view!.windowDays).toBe(2);
    expect(view!.eventDefer).toBeNull();
  });
});

describe('R1 · 通用分支轮动注记（advice 文案随轮动侧如实描述）', () => {
  const ROT_BANK = { date: '2026-09-04', rot: 15.55, bankMom: 7.66, techMom: -7.89, side: 'bank' } as const;
  test('轮动强银行侧 + 本股不在篮子：注明实际侧别而非「均衡」', () => {
    const daily = ['2026-09-02', '2026-09-03', '2026-09-04'].map((d, i) => bar(d, 31.90 - i * 0.3));
    const view = buildSellProtocol(daily, [sig('2026-09-03')], [], ROT_BANK, '600066');
    expect(view!.advice.level).toBe('normal');
    expect(view!.advice.detail).toContain('当前轮动在银行侧（动量差 +15.6%）');
    expect(view!.advice.detail).toContain('本股不在轮动篮子');
    expect(view!.advice.detail).not.toContain('轮动均衡');
  });
  test('轮动中性（|动量差| ≤3%）：维持「轮动均衡」表述', () => {
    const daily = ['2026-09-02', '2026-09-03', '2026-09-04'].map((d, i) => bar(d, 31.90 - i * 0.3));
    const rot = { date: '2026-09-04', rot: 1.2, bankMom: 2.1, techMom: 0.9, side: 'neutral' } as const;
    const view = buildSellProtocol(daily, [sig('2026-09-03')], [], rot, '600066');
    expect(view!.advice.detail).toContain('当前轮动均衡（动量差 1.2%）');
  });
});

describe('R1 · 规则文案（windowRuleText，前端注脚与引擎消息统一口径）', () => {
  test('现行口径 / 顺延 / 退化三态文案', () => {
    expect(windowRuleText(2, null)).toContain('余仓 2 个交易日');
    const ext = windowRuleText(3, { type: 'NFP', hitDate: '2026-08-10' });
    expect(ext).toContain('R1 顺延 1 日');
    expect(ext).toContain('事件日仍计入回流判定');
    expect(ext).toContain('余仓 3 个交易日');
    const deg = windowRuleText(2, { type: 'FOMC', hitDate: '2026-06-18' });
    expect(deg).toContain('T+3 资金流缺失');
    expect(deg).toContain('退化');
  });
});
