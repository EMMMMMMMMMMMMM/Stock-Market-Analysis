import assert from 'node:assert/strict';
import path from 'node:path';

const lackText = '数据不足，无法判断量价健康度';

function assertPrompt(entry, session, expected) {
  const prompt = entry.body.messages.find(message => message.role === 'user')?.content;
  assert.ok(prompt, '必须记录真实AI请求体');
  assert.ok(prompt.includes(`诊断时段：${session === 'close' ? '收盘' : '盘中'}（${session}）`));
  assert.ok(prompt.includes(`量比：${expected === null ? lackText : expected}。`), 'AI必须使用当前时段量比');
  assert.ok(!/NaN|Infinity/.test(prompt), '非法数值不得发送给AI');
  assert.ok(!prompt.includes('9.87'), '不得借用另一时段数值');
}

async function clickAi(page, question) {
  const clicked = await page.evaluate(question => {
    const cards = [...document.querySelectorAll('.ant-drawer-body .ant-card')];
    const card = question ? cards.find(card => card.innerText.includes(question)) : null;
    const buttons = [...(card || document.querySelector('.ant-drawer-body')).querySelectorAll('button')];
    const button = buttons.find(button => button.innerText.includes('获取大模型') && !button.disabled && button.getClientRects().length);
    if (!button) return false;
    button.click(); return true;
  }, question);
  assert.ok(clicked, '必须点击实际AI请求按钮');
}

async function awaitAnswer(page, entry) {
  await page.waitForFunction(text => document.querySelector('.ant-drawer-body').innerText.includes(text), {}, entry.answer);
  assert.ok(entry.delivered);
}

async function awaitRequest(audit, index) {
  const deadline = Date.now() + 5000;
  while (!audit.aiRequests[index] && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(audit.aiRequests[index], '点击后必须实际发出AI请求');
  return audit.aiRequests[index];
}

export async function verifyAiRequests({ browser, origin, openFixture, rawSnapshot, clickText, assertClean, report, evidenceDir }) {
  // 每次变更都读取组件展示的真实快照，再核对按钮发起的网络请求体。
  for (const session of ['close', 'intraday']) {
    const scenario = `cross-${session}`;
    const { page, audit } = await openFixture(browser, origin, scenario);
    try {
      let previous = await rawSnapshot(page, `fixture_${scenario}_`);
      const values = [null, 'NaN', 'Infinity', '-Infinity', -0.1, 0, 0.6, 0.7, 1.5, 2.5];
      for (const value of values) {
        await page.evaluate(({ session, value }) => {
          const current = typeof value === 'string' ? Number(value) : value;
          window.t001Fixture.setVolumeRatios({
            volumeRatio5dClose: session === 'close' ? current : 9.87,
            volumeRatioIntraday: session === 'intraday' ? current : 9.87,
          });
        }, { session, value });
        const version = Number(previous.snapshotId.split('_').at(-1)) + 1;
        const snapshot = await rawSnapshot(page, `fixture_${scenario}_${version}`);
        assert.notEqual(snapshot.contextId, previous.contextId);
        const expected = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
        const field = session === 'close' ? 'volumeRatio5dClose' : 'volumeRatioIntraday';
        assert.equal(snapshot.metrics[field], typeof value === 'string' ? null : value);
        await clickText(page, '[role=tab]', '诊断提问');
        await page.$$eval('.ai-question-card-btn[aria-expanded="false"]', buttons => buttons.forEach(button => button.click()));
        const ruleText = await page.$eval('.ant-drawer-body', node => node.innerText);
        if (expected === null) assert.ok(ruleText.includes(lackText));
        else {
          assert.ok(ruleText.includes(`当前量比为 ${expected}，`));
          assert.ok(ruleText.includes(`当前综合量比为 ${expected.toFixed(2)}倍`));
        }
        const index = audit.aiRequests.length;
        await clickAi(page);
        const entry = await awaitRequest(audit, index);
        assertPrompt(entry, session, expected);
        await awaitAnswer(page, entry);
        assertClean(audit);
        report.scenarios.push({ scenario: `AI请求-${session}-${value}`, status: 'PASS', snapshotId: snapshot.snapshotId, request: entry.body, errors: [...audit.errors], unexpected: [...audit.unexpected] });
        previous = snapshot;
      }
    } finally { await page.close(); }
  }

  // 双空与未知阶段通过真实按钮请求，避免固定响应掩盖输入缺项。
  const unknown = await openFixture(browser, origin, 'unknown');
  try {
    await rawSnapshot(unknown.page, 'fixture_unknown_');
    await clickText(unknown.page, '[role=tab]', '诊断提问');
    await clickAi(unknown.page);
    const entry = await awaitRequest(unknown.audit, 0);
    assertPrompt(entry, 'close', null);
    assert.ok(entry.body.messages.some(message => message.content.includes('量化生命周期：未定型')));
    await awaitAnswer(unknown.page, entry);
    assertClean(unknown.audit);
    report.scenarios.push({ scenario: 'AI请求-未知阶段双空', status: 'PASS', ...unknown.audit });
  } finally { await unknown.page.close(); }

  const { page, audit } = await openFixture(browser, origin, 'valid-intraday');
  let release;
  try {
    const before = await rawSnapshot(page, 'fixture_valid-intraday_');
    await clickText(page, '[role=tab]', '诊断提问');
    const question = '刷新前后量价依据一致吗';
    const input = await page.$('.ant-drawer-body input');
    await input.type(question); await input.press('Enter');
    await page.waitForFunction(text => document.querySelector('.ant-drawer-body').innerText.includes(text), {}, question);
    release = audit.holdNextAi();
    await clickAi(page, question);
    const oldEntry = await awaitRequest(audit, 0);
    assertPrompt(oldEntry, 'intraday', 1.35);
    assert.equal(oldEntry.delivered, false);
    await page.evaluate(() => window.t001Fixture.prepareRefresh({ volumeRatioIntraday: 0.85, volumeRatio5dClose: 2.2 }));
    await clickText(page, '.ant-drawer-header button', '刷新诊断');
    const nextVersion = Number(before.snapshotId.split('_').at(-1)) + 1;
    const after = await rawSnapshot(page, `fixture_valid-intraday_${nextVersion}`);
    assert.notEqual(after.contextId, before.contextId);
    assert.equal(after.metrics.volumeRatioIntraday, 0.85);
    await clickText(page, '[role=tab]', '诊断提问');
    await clickAi(page, question);
    const newEntry = await awaitRequest(audit, 1);
    assertPrompt(newEntry, 'intraday', 0.85);
    assert.ok(!newEntry.body.messages.some(message => /量比：(?:1\.35|2\.2)。/.test(message.content)));
    await awaitAnswer(page, newEntry);
    release();
    await page.waitForNetworkIdle({ idleTime: 200 });
    assert.equal(oldEntry.delivered, true);
    const body = await page.$eval('.ant-drawer-body', node => node.innerText);
    assert.ok(body.includes(newEntry.answer));
    assert.ok(!body.includes(oldEntry.answer), '迟到旧答案不得污染刷新后的同一问题');
    assert.ok(body.includes(question), '同一自定义问题须保留');
    assertClean(audit);
    await page.screenshot({ path: path.join(evidenceDir, 'ai-request-refresh.png'), fullPage: true });
    report.scenarios.push({ scenario: 'AI请求-真实刷新与旧请求迟到', status: 'PASS', before, after, ...audit });
  } finally { release?.(); await page.close(); }
}
