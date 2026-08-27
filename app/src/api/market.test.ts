/**
 * fetchIntraday 单元测试 —— 聚焦 2026-08-27 的指数均价修复：
 * 指数（sh000001 等）的腾讯分时量/额为全市场口径，ca/(cv×100) 算出的是
 * 全市场平均股价（≈19.5 元）而非指数点位，曾把分时 y 轴撑爆到 ±10%；
 * 修复后指数走 VWAP（Σ(price×vol)/Σvol），个股/ETF 仍走累计额公式。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchIntraday } from './market';

/** 构造腾讯分时接口响应（qt[3]=现价占位，qt[4]=昨收） */
const txResp = (sym: string, rows: string[], prevClose: number) => ({
  code: 0,
  data: {
    [sym]: {
      data: { data: rows },
      qt: { [sym]: ['1', '测试标的', sym, '0.00', String(prevClose)] },
    },
  },
});

/** 记录请求 URL 并 stub 全局 fetch 返回固定 JSON */
let urls: string[] = [];
const stubFetch = (resp: unknown) => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    urls.push(String(url));
    return { ok: true, json: async () => resp } as unknown as Response;
  }));
};

describe('fetchIntraday 指数均价 VWAP 修复', () => {
  beforeEach(() => { urls = []; });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('指数(sh000001)均价 = 分钟价量加权 VWAP，而非累计额/累计量×100', async () => {
    // 真实抓包数据（2026-08-27）：ca/(cv×100) 会算出 ~17.95 的全市场平均股价
    stubFetch(txResp('sh000001', [
      '0930 3911.89 4394290 7888762288.00',
      '0931 3916.52 18363870 33423547919.50',
    ], 3912.52));
    const items = await fetchIntraday('sh000001');
    // 首分钟：cumPV = p×v、cumV = v，均价即首价
    expect(items[0].avg).toBe(3911.89);
    // 第二分钟：VWAP = (3911.89×4394290 + 3916.52×13969580) / 18363870
    const cumPV = 3911.89 * 4394290 + 3916.52 * 13969580;
    expect(items[1].avg).toBeCloseTo(cumPV / 18363870, 2);
    // 回归断言：旧公式 ca/(cv×100)≈18.2 量级的错误值不得出现
    expect(Math.abs(items[1].avg)).toBeLessThan(3916.52 * 1.01);
  });

  it('真实抓包回归：VWAP 落在当日价格区间内，旧公式的 ~19.5 不再出现', async () => {
    stubFetch(txResp('sh000001', [
      '0930 3911.89 4394290 7888762288.00',
      '1500 3956.57 516777549 1010226573954.60',
    ], 3912.52));
    const last = (await fetchIntraday('sh000001'))[1];
    // 均价须落在 [最低价, 收盘价] 区间（第二分钟量占绝对主导，应贴近收盘价）
    expect(last.avg).toBeGreaterThan(3911.89);
    expect(last.avg).toBeLessThan(3956.57);
    // 旧公式 ca/(cv×100)=19.55 —— 修复前 y 轴动态定域正是被它撑爆到 ±10%
    expect(last.avg).not.toBeCloseTo(1010226573954.6 / (516777549 * 100), 1);
  });

  it('同码消歧：sh000001 走 VWAP；纯 6 位 000001（平安银行→sz000001）走累计额公式', async () => {
    const rows = ['0930 10.00 100 105000.00', '0931 10.20 300 315000.00'];
    // 路由带 sh 前缀 → 上证指数 → VWAP
    stubFetch(txResp('sh000001', rows, 10.05));
    const idx = await fetchIntraday('sh000001');
    expect(idx[1].avg).toBeCloseTo((10.0 * 100 + 10.2 * 200) / 300, 3); // 10.133
    // 纯 6 位码 → txSymOf 归入深市 → sz000001 平安银行 → 累计额公式
    stubFetch(txResp('sz000001', rows, 10.05));
    const stock = await fetchIntraday('000001');
    expect(stock[1].avg).toBeCloseTo(315000 / (300 * 100), 3); // 10.5
    // 两条路径结果必须可区分，这正是前缀消歧的意义
    expect(idx[1].avg).not.toBe(stock[1].avg);
  });

  it.each(['sz399001', 'sz399006', 'sh000300'])('指数路由 %s 同样走 VWAP', async (code) => {
    stubFetch(txResp(code, [
      '0930 4000.00 100 1000000.00',
      '0931 4020.00 300 3100000.00',
    ], 4000));
    const items = await fetchIntraday(code);
    // VWAP=4013.33；旧公式 3100000/(300×100)=103.33，明显不是指数点位
    expect(items[1].avg).toBeCloseTo((4000 * 100 + 4020 * 200) / 300, 2);
  });

  it('个股(600519)均价仍为 累计额/(累计量×100)，回归保护', async () => {
    stubFetch(txResp('sh600519', [
      '0930 1304.00 164 21385600.00',
      '0931 1296.00 656 85280800.00',
    ], 1302.80));
    const items = await fetchIntraday('600519');
    expect(items[0].avg).toBeCloseTo(21385600 / (164 * 100), 3); // 1304.0
    expect(items[1].avg).toBeCloseTo(85280800 / (656 * 100), 3); // 1300.012
  });

  it('ETF(515050)与个股同路径，走累计额公式', async () => {
    stubFetch(txResp('sh515050', [
      '0930 1.010 1000 101000.00',
      '0931 1.020 3000 306000.00',
    ], 1.005));
    const items = await fetchIntraday('515050');
    expect(items[1].avg).toBeCloseTo(306000 / (3000 * 100), 3); // 1.02（VWAP 会是 1.017）
  });

  it('边界：量差分、昨收提取、时间格式、零累计量分钟', async () => {
    stubFetch(txResp('sh000001', [
      '0915 3911.89 0 0.00',              // 盘前占位：累计量为 0，均价回退当前价
      '0930 3911.89 100 7888762288.00',
      '0931 3912.00 100 7888762288.00',   // 零量分钟：cv 持平，量差为 0
      '0932 3913.00 350 9500000000.00',
    ], 3912.52));
    const items = await fetchIntraday('sh000001');
    expect(items.map((i) => i.time)).toEqual(['09:15', '09:30', '09:31', '09:32']);
    expect(items.map((i) => i.volume)).toEqual([0, 100, 0, 250]);
    expect(items.every((i) => i.prevClose === 3912.52)).toBe(true);
    expect(items[0].avg).toBe(3911.89); // cv=0 → avg=price
  });

  it('请求 URL 使用带市场前缀的腾讯 sym', async () => {
    // 按 URL 中的 sym 分发响应（两个 sym 各自命中）
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url));
      const sym = String(url).split('code=')[1];
      return {
        ok: true,
        json: async () => txResp(sym, ['0930 3911.89 100 100000000.00'], 3912.52),
      } as unknown as Response;
    }));
    await fetchIntraday('sh000001');
    await fetchIntraday('515050');
    expect(urls[0]).toBe('https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=sh000001');
    expect(urls[1]).toBe('https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=sh515050');
  });

  it('空数据抛错（调用方回退 mock 数据）', async () => {
    stubFetch(txResp('sh000001', [], 3912.52));
    await expect(fetchIntraday('sh000001')).rejects.toThrow('分时数据为空');
  });
});
