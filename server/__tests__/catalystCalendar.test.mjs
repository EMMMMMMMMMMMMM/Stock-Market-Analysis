/**
 * H2 轻量化催化日历与板块生命周期身位纯逻辑单测（纯中文注释，<= 150 行）
 * Node 原生 node:test 直跑
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  computeFinancialReportWindow,
  computeBankDividendWindow,
  getH2CatalystCalendar,
} = require('../shortTerm/catalystCalendarService.js');

test('H2 催化日历核心算法测试', async (t) => {
  await t.test('正确计算 A 股财报预告与披露时间窗口倒计时', () => {
    // 11 月 19 日，下一次窗口应为次年 1 月年报业绩预告
    const dNov = new Date('2026-11-19T00:00:00+08:00');
    const wNov = computeFinancialReportWindow(dNov);
    assert.strictEqual(wNov.windowType, 'annual_forecast');
    assert.strictEqual(wNov.targetDate, '2027-01-01');
    assert.strictEqual(wNov.daysRemaining, 43);
    assert.strictEqual(wNov.stage, 'WINDOW_AMBUSH');

    // 4 月 10 日，正处于年报与一季报集中披露期
    const dApr = new Date('2026-04-10T00:00:00+08:00');
    const wApr = computeFinancialReportWindow(dApr);
    assert.strictEqual(wApr.windowType, 'q1_and_annual_report');
    assert.strictEqual(wApr.daysRemaining, 0);
    assert.strictEqual(wApr.stage, 'WINDOW_INTENSIVE');

    // 6 月 15 日，距离 7 月半年报预告约 16 天
    const dJun = new Date('2026-06-15T00:00:00+08:00');
    const wJun = computeFinancialReportWindow(dJun);
    assert.strictEqual(wJun.windowType, 'semi_forecast');
    assert.strictEqual(wJun.daysRemaining, 16);
    assert.strictEqual(wJun.stage, 'WINDOW_AMBUSH');
  });

  await t.test('正确推导银行板块高股息红利阶段', () => {
    // 11 月银行处于预案前蓄势期
    const dNov = new Date('2026-11-19T00:00:00+08:00');
    const divNov = computeBankDividendWindow(dNov);
    assert.strictEqual(divNov.supported, true);
    assert.strictEqual(divNov.stage, 'DIVIDEND_AMBUSH');
    assert.ok(divNov.estimatedDividendYield.includes('5.2%'));

    // 4 月处于年报分红预案公布期
    const dApr = new Date('2026-04-15T00:00:00+08:00');
    const divApr = computeBankDividendWindow(dApr);
    assert.strictEqual(divApr.stage, 'DIVIDEND_PROPOSAL');

    // 6 月处于除权除息密集实施期
    const dJun = new Date('2026-06-20T00:00:00+08:00');
    const divJun = computeBankDividendWindow(dJun);
    assert.strictEqual(divJun.stage, 'DIVIDEND_IMPL');
  });

  await t.test('在隔离试点库中正确输出科技/银行/零售三大主线的生命周期身位与指标', () => {
    for (const sec of ['tech', 'bank', 'retail']) {
      const res = getH2CatalystCalendar({ sector: sec });
      assert.strictEqual(res.available, true);
      assert.strictEqual(res.sector, sec);
      assert.ok(['ambush', 'launch', 'trending', 'consolidation'].includes(res.lifecycle?.phase));
      assert.ok(res.lifecycle?.metrics.totalStocks > 0);
      assert.ok(res.catalystWindow?.daysRemaining >= 0);
      assert.ok(Array.isArray(res.recentEvents));

      if (sec === 'bank') {
        assert.strictEqual(res.dividendWindow?.supported, true);
      } else {
        assert.strictEqual(res.dividendWindow, null);
      }
    }
  });

  await t.test('非法行业入参自动优雅降级为科技芯片', () => {
    const res = getH2CatalystCalendar({ sector: 'unknown_sector_xyz' });
    assert.strictEqual(res.sector, 'tech');
    assert.strictEqual(res.sectorName, '科技芯片');
  });
});
