/** 信号卡片布局验收：受控行情经真实信号计算触发协议，不改应用数据回退。 */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

export const sellSignalBars = Array.from({ length: 120 }, (_, i) => {
  const close = i < 114 ? 10 + i * .03 + Math.sin(i / 6) * .5 : 12 - (i - 114) * .2;
  return [new Date(Date.UTC(2026, 4, 20 + i)).toISOString().slice(0, 10), String(close - .05), String(close), String(close + .1), String(close - .1), '10000'];
});
const gold = '[aria-label="金叉信号"]';
const sell = '[aria-label="S 信号卖出协议"]';

async function geometry(page, paired) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const boxes = await page.evaluate(({ gold, sell }) => {
    const box = node => { const { x, y, width, height, right, bottom } = node.getBoundingClientRect(); return { x, y, width, height, right, bottom }; };
    return { gold: box(document.querySelector(gold)), sell: box(document.querySelector(sell)), grid: box(document.querySelector('.detail-signal-grid')), overflow: document.documentElement.scrollWidth > innerWidth + 1 };
  }, { gold, sell });
  if (paired) {
    assert(Math.abs(boxes.gold.y - boxes.sell.y) < 1, '信号卡片顶边应对齐');
    assert(Math.abs(boxes.gold.width - boxes.sell.width) < 1, '信号卡片应等宽');
    assert(Math.abs(boxes.gold.height - boxes.sell.height) < 1, '信号卡片应等高');
    assert(Math.abs(boxes.sell.x - boxes.gold.right - 16) < 1, '信号卡片间距应为16px');
  } else assert(boxes.sell.y >= boxes.gold.bottom + 15, '手机上信号卡片应依序排列');
  assert(!boxes.overflow, '信号卡片不能造成页面横向溢出');
  return boxes;
}

export async function verifySignalPanels({ open, waitText, click, verifyLayout }) {
  mkdirSync('artifacts/detail-focus', { recursive: true });
  const triggered = await open('601398', 'sellSignal');
  await triggered.page.click('.detail-more > summary');
  await waitText(triggered.page, sell, '触发信号');
  assert(await triggered.page.$(`${gold} .ind-row`), '金叉应显示真实计算结果');
  for (const width of [1440, 900, 651, 650, 390]) {
    await triggered.page.setViewport({ width, height: 1000 });
    const boxes = await geometry(triggered.page, width > 650);
    if (width === 1440 || width === 390) {
      await triggered.page.$eval('.detail-signal-grid', n => n.scrollIntoView({ block: 'start' }));
      await triggered.page.screenshot({ path: `artifacts/detail-focus/signals-${width}.png` });
      console.log(`信号布局 ${width}px`, boxes);
    }
  }
  await verifyLayout(triggered.page, false);
  await triggered.page.close();

  const noSignal = await open();
  await noSignal.page.click('.detail-more > summary');
  await noSignal.page.waitForSelector(`${gold} .ind-row`);
  assert.equal(await noSignal.page.$(sell), null, '近期无S信号时应保持协议不渲染');
  assert(await noSignal.page.$eval(gold, n => Math.abs(n.getBoundingClientRect().width - n.parentElement.getBoundingClientRect().width) < 1), '单独金叉卡应占满一行');
  await noSignal.page.close();

  const loading = await open('601398', 'loading');
  await loading.page.click('.detail-more > summary');
  await loading.page.waitForSelector(`${gold} [aria-label="数据加载中"]`);
  assert.equal(await loading.page.$(sell), null);
  loading.control.mode = 'sellSignal';
  await Promise.all(loading.control.pending.splice(0).map(f => f()));
  await waitText(loading.page, sell, '触发信号');
  await geometry(loading.page, true);
  await loading.page.close();

  const failure = await open('601398', 'fail');
  await failure.page.click('.detail-more > summary');
  await failure.page.waitForSelector(`${gold} .data-fail button`);
  assert.equal(await failure.page.$(sell), null);
  failure.control.mode = 'sellSignal';
  await click(failure.page, `${gold} button`, '重新拉取');
  await waitText(failure.page, sell, '触发信号');
  await geometry(failure.page, true);
  await failure.page.close();
  console.log('PASS 金叉／卖出协议布局、边界及三态恢复');
}
