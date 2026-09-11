/**
 * ISO 自然周边界 + 五口径同源 完整测试套件
 *
 * 覆盖审计文档第四节全部测试要求：
 * - 普通周五到下周一
 * - 国庆/春节长假
 * - 跨年周
 * - 周内缺少交易日
 * - 个股停牌一周及跨多周恢复
 * - 周K OHLCV 正确性
 * - weekOf/weekEnd 与周K逐根对应
 * - 上海 / UTC / 美西时区周键一致（纯 UTC 计算）
 * - 五口径统计直接调用生产 computeAllCalibers（不复制统计实现）
 *
 * 用法：node --test backtest/verify_week_iso.mjs
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { isoWeekKey, toWeekly, buildWeekMaps } from './weekKey.mjs';
import { computeAllCalibers } from './portfolio/metrics.mjs';

const mkBar = (date, o, h, l, c, v = 100) => ({ date, open: o, high: h, low: l, close: c, volume: v });
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

/* ==================== isoWeekKey 单元测试 ==================== */

describe('isoWeekKey', () => {
  it('周一归属本周', () => {
    assert.equal(isoWeekKey('2026-09-07'), '2026-09-07'); // 周一
  });
  it('周日归属上一周', () => {
    assert.equal(isoWeekKey('2026-09-13'), '2026-09-07'); // 周日 → 周一日期
  });
  it('周三归属本周', () => {
    assert.equal(isoWeekKey('2026-09-09'), '2026-09-07'); // 周三
  });
  it('跨年周：2024-12-30(周一) 和 2025-01-03(周五) 同属一周', () => {
    assert.equal(isoWeekKey('2024-12-30'), '2024-12-30');
    assert.equal(isoWeekKey('2025-01-03'), '2024-12-30');
  });
});

/* ==================== toWeekly 周边界测试 ==================== */

describe('toWeekly 周边界', () => {
  it('普通周五到下周一：分属不同周', () => {
    const bars = [
      mkBar('2026-09-04', 10, 11, 9, 10.5),  // 周五
      mkBar('2026-09-07', 10.5, 12, 10, 11), // 周一
    ];
    const w = toWeekly(bars);
    assert.equal(w.length, 2, '周五和下周一应为两根周K');
    assert.equal(w[0].date, '2026-09-04');
    assert.equal(w[1].date, '2026-09-07');
  });

  it('国庆长假：9-30周四 → 10-08周五不合并', () => {
    const bars = [
      mkBar('2010-09-30', 10, 11, 9, 10.5),  // 周四（国庆前最后交易日）
      mkBar('2010-10-08', 10.5, 12, 10, 11), // 周五（国庆后第一个交易日）
    ];
    const w = toWeekly(bars);
    assert.equal(w.length, 2, '国庆长假跨周不可合并');
  });

  it('春节长假：跨周不合并', () => {
    // 2024-02-08 周四（春节前）→ 2024-02-19 周一（春节后）
    const bars = [
      mkBar('2024-02-08', 10, 11, 9, 10),
      mkBar('2024-02-19', 10, 12, 10, 11),
    ];
    const w = toWeekly(bars);
    assert.equal(w.length, 2, '春节长假跨周不可合并');
  });

  it('跨年周：12-30周一和01-03周五合并为一根', () => {
    const bars = [
      mkBar('2024-12-30', 10, 11, 9, 10.5),  // 周一
      mkBar('2024-12-31', 10.5, 12, 10, 11), // 周二
      mkBar('2025-01-02', 11, 13, 10.5, 12), // 周四
      mkBar('2025-01-03', 12, 14, 11, 13),   // 周五
    ];
    const w = toWeekly(bars);
    assert.equal(w.length, 1, '跨年同周应合并为一根');
    assert.equal(w[0].date, '2024-12-30');
  });

  it('周内缺少交易日：一周只有2天仍合并为一根', () => {
    // 某周只有周二和周四有数据（周三停牌）
    const bars = [
      mkBar('2026-09-08', 10, 11, 9, 10.5),  // 周二
      mkBar('2026-09-10', 10.5, 12, 10, 11), // 周四
    ];
    const w = toWeekly(bars);
    assert.equal(w.length, 1, '周内缺日仍合并为一根');
  });

  it('个股停牌一周恢复：停牌前周五和恢复后周一分属不同周', () => {
    const bars = [
      mkBar('2026-09-04', 10, 11, 9, 10.5),   // 停牌前周五
      mkBar('2026-09-14', 10.5, 12, 10, 11),  // 恢复后周一（跳过整整一周）
    ];
    const w = toWeekly(bars);
    assert.equal(w.length, 2, '停牌跨周恢复不可合并');
  });

  it('个股停牌跨多周恢复：三周数据分属三个周', () => {
    const bars = [
      mkBar('2026-09-04', 10, 11, 9, 10.5),   // 第1周五
      mkBar('2026-09-21', 10.5, 12, 10, 11),  // 第3周一（跳过2周）
    ];
    const w = toWeekly(bars);
    assert.equal(w.length, 2, '跨多周恢复产生两个不同周');
    assert.notEqual(isoWeekKey(w[0].date), isoWeekKey(w[1].date));
  });
});

/* ==================== 周K OHLCV 正确性 ==================== */

describe('周K OHLCV', () => {
  it('open=首日 open / close=末日 close / high=最高 / low=最低 / volume=总和', () => {
    const bars = [
      mkBar('2026-09-07', 10, 11, 9, 10.5, 100),   // 周一
      mkBar('2026-09-08', 10.5, 13, 10, 12, 200),   // 周二
      mkBar('2026-09-09', 12, 15, 11, 14, 150),     // 周三
      mkBar('2026-09-10', 14, 14.5, 13, 13.5, 120), // 周四
      mkBar('2026-09-11', 13.5, 14, 12, 13, 130),   // 周五
    ];
    const w = toWeekly(bars);
    assert.equal(w.length, 1);
    const wk = w[0];
    assert.equal(wk.open, 10, 'open=周一开盘');
    assert.equal(wk.close, 13, 'close=周五收盘');
    assert.equal(wk.high, 15, 'high=全周最高');
    assert.equal(wk.low, 9, 'low=全周最低');
    assert.equal(wk.volume, 700, 'volume=全周总和');
  });

  it('单日周K：OHLCV 与原始一致', () => {
    const bars = [mkBar('2026-09-07', 10, 11, 9, 10.5, 100)];
    const w = toWeekly(bars);
    assert.equal(w.length, 1);
    assert.deepEqual(w[0], bars[0]);
  });
});

/* ==================== buildWeekMaps：weekOf / weekEnd 逐根对应 ==================== */

describe('buildWeekMaps', () => {
  it('weekOf 与 toWeekly 逐根对应、weekEnd 指向每周最后交易日', () => {
    // 2 周数据：周一到周五 + 下周一到周三（周四起停牌）
    const daily = [
      { date: '2026-09-07' }, // 第0周 周一
      { date: '2026-09-08' }, // 第0周 周二
      { date: '2026-09-09' }, // 第0周 周三
      { date: '2026-09-10' }, // 第0周 周四
      { date: '2026-09-11' }, // 第0周 周五
      { date: '2026-09-14' }, // 第1周 周一
      { date: '2026-09-15' }, // 第1周 周二
      { date: '2026-09-16' }, // 第1周 周三
    ];
    const { weekOf, weekEnd } = buildWeekMaps(daily);
    // weekOf 逐根检查
    assert.equal(weekOf[0], 0); // 第0周
    assert.equal(weekOf[4], 0); // 第0周最后一天
    assert.equal(weekOf[5], 1); // 第1周
    assert.equal(weekOf[7], 1); // 第1周最后一天
    // weekEnd 指向每周最后交易日索引
    assert.equal(weekEnd[0], 4);  // 第0周最后交易日 = 索引4（周五）
    assert.equal(weekEnd[1], 7);  // 第1周最后交易日 = 索引7（周三）
  });

  it('国庆长假：weekOf 不跳过假期外的周编号', () => {
    const daily = [
      { date: '2010-09-27' }, // 周一（国庆周）
      { date: '2010-09-28' }, // 周二
      { date: '2010-09-29' }, // 周三
      { date: '2010-09-30' }, // 周四（国庆前最后日）
      { date: '2010-10-08' }, // 周五（国庆后第一日）
      { date: '2010-10-11' }, // 下周一
    ];
    const { weekOf, weekEnd } = buildWeekMaps(daily);
    assert.equal(weekOf[3], 0); // 9-30 属第0周
    assert.equal(weekOf[4], 1); // 10-08 属第1周（不同自然周）
    assert.equal(weekOf[5], 2); // 10-11 属第2周
  });
});

/* ==================== 跨时区一致性（上海 / UTC / 美西） ==================== */

describe('跨时区周键一致', () => {
  const dates = ['2026-09-07', '2026-09-12', '2024-01-01', '2024-12-30', '2025-01-03', '2010-10-08', '2024-02-19'];
  const bars = [
    mkBar('2026-09-04', 10, 11, 9, 10.5),
    mkBar('2026-09-07', 10.5, 12, 10, 11),
    mkBar('2024-12-30', 10, 11, 9, 10.5),
    mkBar('2025-01-03', 12, 14, 11, 13),
  ];
  const weekKeyUrl = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'weekKey.mjs')).href;
  const expected = JSON.stringify({
    keys: dates.map(isoWeekKey),
    weeklyDates: toWeekly(bars).map((b) => b.date),
  });

  for (const tz of ['Asia/Shanghai', 'UTC', 'America/Los_Angeles']) {
    it(`${tz} 周键与周 K 聚合结果一致`, () => {
      const script = `
import { isoWeekKey, toWeekly } from ${JSON.stringify(weekKeyUrl)};
const dates = ${JSON.stringify(dates)};
const bars = ${JSON.stringify(bars)};
console.log(JSON.stringify({ keys: dates.map(isoWeekKey), weeklyDates: toWeekly(bars).map((b) => b.date) }));
`;
      const r = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
        env: { ...process.env, TZ: tz },
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, `${tz} 子进程失败：${r.stderr}`);
      assert.equal(r.stdout.trim(), expected, `${tz} 周键与主进程不一致`);
    });
  }
});

/* ==================== 五口径统计（直接调用生产 computeAllCalibers） ==================== */

describe('五口径胜率统计（生产函数）', () => {
  // 设计方案 §3.2 建议数据：不同 tier / 不同 capital，保证五种归一化 PF 可区分
  const closed = [
    { netReturn: 0.05, pnl: -10, comboReturn: 0.02, capital: 100, tier: 'A' },
    { netReturn: -0.03, pnl: 14, comboReturn: -0.01, capital: 140, tier: 'B' },
    { netReturn: -0.02, pnl: 20, comboReturn: 0.04, capital: 20, tier: 'C' },
  ];

  it('五种口径样本数均等于合法输入交易数', () => {
    const c = computeAllCalibers(closed);
    for (const name of ['mainOnly', 'mainPlusTActual', 'theoryCombo', 'normalizedActual', 'dollarPnl']) {
      assert.equal(c[name].n, 3, `${name}.n 应等于交易数`);
    }
  });

  it('mainOnly：n/wr/mean/pf', () => {
    const s = computeAllCalibers(closed).mainOnly; // [0.05, -0.03, -0.02]
    assert.equal(s.n, 3);
    assert.ok(near(s.wr, 1 / 3));
    assert.ok(near(s.mean, 0));
    assert.ok(near(s.pf, 1.00));
  });

  it('mainPlusTActual：n/wr/mean/pf（pnl ÷ capital/SIZING[tier]）', () => {
    const s = computeAllCalibers(closed).mainPlusTActual; // [-0.10, 0.07, 0.40]
    assert.equal(s.n, 3);
    assert.ok(near(s.wr, 2 / 3));
    assert.ok(near(s.mean, 0.37 / 3));
    assert.ok(near(s.pf, 4.70));
  });

  it('theoryCombo：n/wr/mean/pf（comboReturn）', () => {
    const s = computeAllCalibers(closed).theoryCombo; // [0.02, -0.01, 0.04]
    assert.equal(s.n, 3);
    assert.ok(near(s.wr, 2 / 3));
    assert.ok(near(s.mean, 0.05 / 3));
    assert.ok(near(s.pf, 6.00));
  });

  it('normalizedActual：n/wr/mean/pf（pnl ÷ capital）', () => {
    const s = computeAllCalibers(closed).normalizedActual; // [-0.10, 0.10, 1.00]
    assert.equal(s.n, 3);
    assert.ok(near(s.wr, 2 / 3));
    assert.ok(near(s.mean, 1.00 / 3));
    assert.ok(near(s.pf, 11.00));
  });

  it('dollarPnl：n/wr/mean/pf（人民币盈亏）', () => {
    const s = computeAllCalibers(closed).dollarPnl; // [-10, 14, 20]
    assert.equal(s.n, 3);
    assert.ok(near(s.wr, 2 / 3));
    assert.ok(near(s.mean, 8));
    assert.ok(near(s.pf, 3.40));
  });

  it('主仓盈利可被实际 T 翻为亏损（交易1），主仓亏损可被实际 T 翻为盈利（交易2）', () => {
    const c = computeAllCalibers(closed);
    // mainOnly 收益 [0.05, -0.03, -0.02]：仅交易1盈利（wr=1/3）
    assert.ok(near(c.mainOnly.wr, 1 / 3), 'mainOnly 仅交易1盈利');
    // mainPlusTActual 收益 [-0.10, 0.07, 0.40]：交易2/3盈利（wr=2/3）→ 交易1由赢翻亏、交易2由亏翻赢
    assert.ok(near(c.mainPlusTActual.wr, 2 / 3), 'mainPlusTActual 交易2/3盈利');
    // 两口径 PF 精确值只能由翻转后的收益数组推出：mainOnly gw=0.05/gl=0.05；mainPlusTActual gw=0.47/gl=0.10
    assert.ok(near(c.mainOnly.pf, 1.00));
    assert.ok(near(c.mainPlusTActual.pf, 4.70));
  });

  it('五种口径 PF 数值可区分（同号不保证盈亏金额比例一致）', () => {
    const c = computeAllCalibers(closed);
    // normalizedActual 与 dollarPnl 胜负符号完全相同（各 2 胜 1 负），但 PF 分别为 11.00 与 3.40
    assert.ok(near(c.normalizedActual.pf, 11.00));
    assert.ok(near(c.dollarPnl.pf, 3.40));
    assert.notEqual(c.normalizedActual.pf, c.dollarPnl.pf, '同号口径 PF 不必然相同');
    const pfs = [c.mainOnly.pf, c.mainPlusTActual.pf, c.theoryCombo.pf, c.normalizedActual.pf, c.dollarPnl.pf];
    assert.equal(new Set(pfs.map((v) => v.toFixed(6))).size, 5, '五种口径 PF 应互不相同');
  });

  it('空数组返回统一空统计', () => {
    const c = computeAllCalibers([]);
    const empty = { n: 0, wr: null, mean: null, pf: null };
    for (const name of ['mainOnly', 'mainPlusTActual', 'theoryCombo', 'normalizedActual', 'dollarPnl']) {
      assert.deepEqual(c[name], empty, `${name} 空统计`);
    }
  });

  it('非法字段直接抛错，不静默少算', () => {
    const cases = [
      { label: 'netReturn 非有限数', t: { netReturn: null, pnl: 10, comboReturn: 0.01, capital: 100, tier: 'A' } },
      { label: 'pnl 为 NaN', t: { netReturn: 0.01, pnl: NaN, comboReturn: 0.01, capital: 100, tier: 'A' } },
      { label: 'comboReturn 缺失', t: { netReturn: 0.01, pnl: 10 } },
      { label: 'capital 为 0', t: { netReturn: 0.01, pnl: 10, comboReturn: 0.01, capital: 0, tier: 'A' } },
      { label: 'tier 非法', t: { netReturn: 0.01, pnl: 10, comboReturn: 0.01, capital: 100, tier: 'X' } },
    ];
    for (const { label, t } of cases) {
      assert.throws(() => computeAllCalibers([t]), Error, `${label} 应抛错`);
    }
  });
});
