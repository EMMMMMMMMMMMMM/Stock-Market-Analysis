/**
 * 盘中量价异动检测单测（设计方案_盘中量价异动监测 §5.1）：
 * - 三档初筛边界：量价共振（量比 5×涨跌幅 3）/ 极端脉冲（量比 8×涨跌幅 2）/ 五分钟涨速 0.8
 * - 抑制规则：开盘 30 分钟阈值上浮 ×1.5 / 指数同向 ≥2% 抑制与 1~2% 降级 / 涨跌停封板（含 ETF 创业板启发式）
 * - 文案：持仓急跌差异化 / 观察窗注记（第 N/窗长 日）/ 事件 key 与 id 模式
 * - 留痕查表 surgeMarkOfTrade：L2 时刻级（异动后/前）/ L1 日级 / T+1 昨异动 / 多事件锚点 /
 *   message 模板解析锁定（改文案必同步本测试）
 */
import { describe, expect, test } from 'vitest';
import { evaluateSurgeAlerts, surgeMarkOfTrade, type SurgeEventLike, type SurgeQuote } from '../surgeAlerts';

const NOW_MID = new Date(2026, 8, 7, 10, 30);   // 盘中常规段（开盘上浮不生效）
const NOW_OPEN = new Date(2026, 8, 7, 9, 45);   // 开盘 30 分钟内（阈值上浮 ×1.5）
const TODAY = '2026-09-07';
const NO_HOLD = new Set<string>();
const NO_WIN: Record<string, never> = {};

const q = (over: Partial<SurgeQuote>): SurgeQuote =>
  ({ name: '测试股', price: 10, changePct: 0, volumeRatio: 0, ...over });

const evalOf = (
  quotes: Record<string, SurgeQuote>,
  idx: number | null = null,
  now = NOW_MID,
  holdings = NO_HOLD,
  watchWindows: Record<string, { day: number; win: number }> = NO_WIN,
) => evaluateSurgeAlerts(quotes, idx, holdings, watchWindows, now, TODAY);

describe('三档初筛边界', () => {
  test('量价共振：量比 5.0 + 涨跌幅 3.0 触发，4.99 / 2.99 不触发', () => {
    expect(evalOf({ s: q({ volumeRatio: 5, changePct: 3 }) })).toHaveLength(1);
    expect(evalOf({ s: q({ volumeRatio: 4.99, changePct: 3 }) })).toHaveLength(0);
    expect(evalOf({ s: q({ volumeRatio: 5, changePct: 2.99 }) })).toHaveLength(0);
  });

  test('极端脉冲：量比 8 + 涨跌幅 2 触发（涨跌幅门槛放宽）', () => {
    expect(evalOf({ s: q({ volumeRatio: 8, changePct: 2 }) })).toHaveLength(1);
    expect(evalOf({ s: q({ volumeRatio: 7.99, changePct: 2 }) })).toHaveLength(0);
  });

  test('五分钟涨速：|f22| ≥ 0.8 单独触发（量比涨跌幅均不达标）', () => {
    expect(evalOf({ s: q({ volumeRatio: 1, changePct: 0.5, vel5m: 0.8 }) })).toHaveLength(1);
    expect(evalOf({ s: q({ volumeRatio: 1, changePct: 0.5, vel5m: -0.8 }) })).toHaveLength(1); // 急跌方向
    expect(evalOf({ s: q({ volumeRatio: 1, changePct: 0.5, vel5m: 0.79 }) })).toHaveLength(0);
    expect(evalOf({ s: q({ volumeRatio: 1, changePct: 0.5 }) })).toHaveLength(0); // vel5m 缺省 0 不触发
  });

  test('停牌容错：price ≤ 0 跳过', () => {
    expect(evalOf({ s: q({ price: 0, volumeRatio: 10, changePct: 5 }) })).toHaveLength(0);
  });

  test('事件 key 与方向：同股反向各一事件，key 当日同股同向', () => {
    const out = evalOf({
      a: q({ volumeRatio: 6, changePct: 4 }),
      b: q({ volumeRatio: 6, changePct: -4 }),
    });
    expect(out.map((a) => a.key).sort()).toEqual([
      `surge|a|up|${TODAY}`,
      `surge|b|down|${TODAY}`,
    ]);
    expect(out[0].level).toBe('info');  // 急涨
    expect(out[1].level).toBe('warn');  // 急跌
  });
});

describe('抑制规则', () => {
  test('开盘 30 分钟量比阈值上浮 ×1.5：量比 6 常规段触发、开盘段不触发', () => {
    const quotes = { s: q({ volumeRatio: 6, changePct: 3.5 }) };
    expect(evalOf(quotes, null, NOW_MID)).toHaveLength(1);
    expect(evalOf(quotes, null, NOW_OPEN)).toHaveLength(0); // 6 < 5×1.5=7.5
  });

  test('指数同向 ≥2% 全抑制；反向背离放行；不同向放行', () => {
    const up = { s: q({ volumeRatio: 6, changePct: 4 }) };
    expect(evalOf(up, 2.1)).toHaveLength(0);      // 指数 +2.1% 同向急涨 → 抑制
    expect(evalOf(up, -2.1)).toHaveLength(1);     // 指数 -2.1% 背离 → 个股特异性，放行
    expect(evalOf(up, 0.5)).toHaveLength(1);      // 指数平稳 → 放行
    const down = { s: q({ volumeRatio: 6, changePct: -4 }) };
    expect(evalOf(down, -2.1)).toHaveLength(0);   // 指数 -2.1% 同向急跌 → 抑制
    expect(evalOf(down, 1.5)).toHaveLength(1);    // 指数上涨背离 → 放行
  });

  test('指数同向 1~2% 降级注明系统性行情成分', () => {
    const out = evalOf({ s: q({ volumeRatio: 6, changePct: 4 }) }, 1.5);
    expect(out).toHaveLength(1);
    expect(out[0].message).toContain('指数同向 +1.5%（系统性行情成分较高）');
  });

  test('涨跌停封板抑制：主板 |9.9%| ≥ 10−0.2 不报；9.79% 放行', () => {
    expect(evalOf({ s: q({ volumeRatio: 6, changePct: 9.9 }) })).toHaveLength(0);
    expect(evalOf({ s: q({ volumeRatio: 6, changePct: 9.79 }) })).toHaveLength(1);
  });

  test('封板幅度分档：创业板 20 / ST 5 / 创业板 ETF 按名称 20 / 普通 ETF 10', () => {
    // 创业板股票 300xxx：+19.5% 封板抑制
    expect(evalOf({ c: q({ name: '创业板股', volumeRatio: 6, changePct: 19.5 }) })).toHaveLength(0);
    // ST 股：+4.9% 即接近 5% 封板（4.9 ≥ 5−0.2=4.8）
    expect(evalOf({ t: q({ name: 'ST 测试', volumeRatio: 6, changePct: 4.9 }) })).toHaveLength(0);
    // 创业板 ETF：名称含创业板 → 20%，+19.5% 封板抑制（设计方案注意点 2 用例）
    expect(evalOf({ e: q({ name: '创业板人工智能ETF大成', volumeRatio: 6, changePct: 19.5 }) })).toHaveLength(0);
    // 普通 ETF：+19.5% 超出 10−0.2 早已封板口径 → 同样不报（涨幅远超 10% 即封板近似）
    expect(evalOf({ f: q({ name: '沪深300ETF', volumeRatio: 6, changePct: 19.5 }) })).toHaveLength(0);
    expect(evalOf({ f: q({ name: '沪深300ETF', volumeRatio: 6, changePct: 9.5 }) })).toHaveLength(1);
  });
});

describe('通知文案', () => {
  test('非持仓急涨：疑似个股驱动；持仓急跌：持仓请立即核查消息面', () => {
    const plain = evalOf({ s: q({ name: '平安银行', volumeRatio: 6.2, changePct: 4.5, price: 12.34 }) })[0];
    expect(plain.message).toBe('【异动·急涨】平安银行 量比 6.2，现价 12.34（+4.5%），指数平稳，疑似个股驱动，请关注');
    const held = evalOf(
      { s: q({ name: '平安银行', volumeRatio: 5.8, changePct: -5.2, price: 8.76 }) },
      null, NOW_MID, new Set(['s']),
    )[0];
    expect(held.message).toContain('持仓请立即核查消息面');
  });

  test('观察窗注记：命中 watchWindows 追加（卖出观察窗第 N/窗长 日）', () => {
    const out = evalOf(
      { s: q({ volumeRatio: 6, changePct: 4 }) },
      null, NOW_MID, NO_HOLD, { s: { day: 2, win: 3 } },
    )[0];
    expect(out.message).toContain('（卖出观察窗第 2/3 日）');
  });
});

describe('surgeMarkOfTrade 归因分层', () => {
  /** 构造异动事件（id/时间/message 按真实模板） */
  const ev = (code: string, minute: string, dir: 'up' | 'down', over: Partial<SurgeEventLike> = {}): SurgeEventLike => ({
    id: `e1700000000000_surge_${code}_${dir}`,
    time: `${TODAY} ${minute}`,
    code,
    message: `【异动·${dir === 'up' ? '急涨' : '急跌'}】测试股 量比 6.2，现价 12.34（${dir === 'up' ? '+4.5' : '-4.5'}%），指数平稳，疑似个股驱动，请关注`,
    ...over,
  });
  const stopEv = (code: string): SurgeEventLike => ({
    id: `e1700000000000_stop_${code}_hit`,
    time: `${TODAY} 10:00`,
    code,
    message: '【止损】测试股 现价 9.00 跌破止损线',
  });

  test('事件 id 识别：_surge_ 前缀过滤，止损/规则事件不干扰', () => {
    const mark = surgeMarkOfTrade([stopEv('600000')], { code: '600000', time: TODAY });
    expect(mark).toBeNull();
  });

  test('L2 异动后：事件时刻 ≤ 交易时刻，锚点取交易前最近一条', () => {
    const events = [ev('600000', '09:40', 'up'), ev('600000', '10:30', 'down'), ev('600000', '11:00', 'up')];
    const mark = surgeMarkOfTrade(events, { code: '600000', time: `${TODAY} 11:05` })!;
    expect(mark.rel).toBe('after');
    expect(mark.time).toBe('11:00');          // 交易前最近
    expect(mark.dir).toBe('up');
    expect(mark.count).toBe(3);               // 交易时刻前全部 3 条
  });

  test('L2 异动前：全部事件晚于交易时刻，锚点取交易后第一条', () => {
    const events = [ev('600000', '13:30', 'down'), ev('600000', '14:00', 'down')];
    const mark = surgeMarkOfTrade(events, { code: '600000', time: `${TODAY} 10:00` })!;
    expect(mark.rel).toBe('before');
    expect(mark.time).toBe('13:30');
    expect(mark.dir).toBe('down');
  });

  test('L1 日级：交易未填时刻降日级，锚点取当日最近一条', () => {
    const events = [ev('600000', '09:40', 'up'), ev('600000', '14:00', 'down')];
    const mark = surgeMarkOfTrade(events, { code: '600000', time: TODAY })!;
    expect(mark.rel).toBe('same-day');
    expect(mark.time).toBe('14:00');
    expect(mark.count).toBe(2);
  });

  test('T+1 昨异动：前一交易日事件（含周五→周一 3 自然日窗口）', () => {
    const fri = [ev('600000', '14:00', 'up', { time: '2026-09-04 14:00', id: 'e1_surge_600000_up' })];
    const mark = surgeMarkOfTrade(fri, { code: '600000', time: '2026-09-07 09:35' })!;
    expect(mark.rel).toBe('next-day');
    expect(mark.summary).toContain('2026-09-04'.slice(0, 4) ? '14:00 急涨' : '');
  });

  test('T+1 超出 3 自然日窗口：无标记（长假跨日降档诚实）', () => {
    const old = [ev('600000', '14:00', 'up', { time: '2026-08-30 14:00', id: 'e1_surge_600000_up' })];
    expect(surgeMarkOfTrade(old, { code: '600000', time: '2026-09-07 09:35' })).toBeNull();
  });

  test('无事件 / 他股事件：返回 null', () => {
    expect(surgeMarkOfTrade([], { code: '600000', time: TODAY })).toBeNull();
    expect(surgeMarkOfTrade([ev('000001', '10:00', 'up')], { code: '600000', time: TODAY })).toBeNull();
  });

  test('message 模板解析锁定：summary 含时刻/方向/量比/涨跌幅（改文案必同步本测试）', () => {
    const mark = surgeMarkOfTrade([ev('600000', '10:23', 'up')], { code: '600000', time: `${TODAY} 11:00` })!;
    expect(mark.summary).toBe('10:23 急涨 量比6.2 +4.5%');
  });

  test('模板解析失败容错：summary 退化为时刻+异动', () => {
    const bad = [{ id: 'e2_surge_600000_up', time: `${TODAY} 10:23`, code: '600000', message: '文案改版了' }];
    const mark = surgeMarkOfTrade(bad as SurgeEventLike[], { code: '600000', time: `${TODAY} 11:00` })!;
    expect(mark.summary).toBe('10:23 异动');
  });
});
