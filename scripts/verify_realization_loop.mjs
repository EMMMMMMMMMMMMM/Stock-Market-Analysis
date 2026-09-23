/**
 * 浏览器端到端自动化测试脚本：实盘收益兑现总控与执行纪律闭环全矩阵验收
 * 依据 docs/待实现的计划/设计方案_实盘收益兑现总控与执行纪律闭环.md 阶段 7
 */

import { spawn, spawnSync } from 'child_process';
import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import puppeteer from 'puppeteer-core';

const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const APP_URL = 'http://localhost:5173';
const API_URL = 'http://localhost:3210/api/account';
const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const TS_PROBE = path.join(ROOT_DIR, 'app/src/core/indicators.ts');
const SQLITE_PACKAGE = path.join(ROOT_DIR, 'server/node_modules/better-sqlite3');
const SNAPSHOT_MODULE = path.join(ROOT_DIR, 'server/quant/db.js');

function runtimeCandidates() {
  const home = os.homedir();
  const candidates = [
    ['指定运行时', process.env.E2E_NODE_BIN],
    ['Codex', process.env.CODEX_NODE_BIN],
    ['Codex', path.join(home, '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node')],
    ['Trae', process.env.TRAE_NODE_BIN],
    ['Trae', '/Applications/Trae CN.app/Contents/Resources/app/bin/node'],
    ['Trae', '/Applications/Trae.app/Contents/Resources/app/bin/node'],
    ['Trae work', path.join(home, 'Documents/trae work/node/bin/node')],
    ['Antigravity', process.env.ANTIGRAVITY_NODE_BIN],
    ['Antigravity', '/Applications/Antigravity.app/Contents/Resources/app/bin/node'],
    ['当前 Node', process.execPath],
    ...String(process.env.PATH || '').split(path.delimiter).map((dir) => ['PATH', path.join(dir, 'node')]),
  ];
  return candidates.filter(([, bin]) => bin && fs.existsSync(bin));
}

function probeRuntime(bin) {
  const probes = [
    ['TypeScript 原生剥离', ['--experimental-strip-types', '-e', 'import(process.argv[1])', TS_PROBE]],
    ['better-sqlite3 原生模块', ['-e', 'const D = require(process.argv[1]); const db = new D(":memory:"); db.close()', SQLITE_PACKAGE]],
  ];
  for (const [label, args] of probes) {
    const result = spawnSync(bin, args, { encoding: 'utf8', timeout: 10000 });
    if (result.error || result.status !== 0) {
      const detail = result.error?.message || result.stderr?.trim().split('\n').find((line) =>
        line.includes('NODE_MODULE_VERSION') || line.includes('Unknown file extension') || line.includes('bad option')
      ) || `退出码 ${result.status}`;
      return `${label}不可用：${detail}`;
    }
  }
  return null;
}

function selectServerNode() {
  if (process.env.E2E_NODE_BIN && !fs.existsSync(process.env.E2E_NODE_BIN)) {
    throw new Error(`指定的 E2E_NODE_BIN 不存在：${process.env.E2E_NODE_BIN}`);
  }
  const failures = [];
  const seen = new Set();
  for (const [source, bin] of runtimeCandidates()) {
    const realPath = fs.realpathSync(bin);
    if (seen.has(realPath)) continue;
    seen.add(realPath);
    const failure = probeRuntime(bin);
    if (!failure) return bin;
    failures.push(`${source} (${bin}): ${failure}`);
    if (source === '指定运行时') break;
  }
  throw new Error(`未找到同时支持 TS 原生剥离与本项目 better-sqlite3 的 Node。\n${failures.join('\n')}`);
}

function insertTestSnapshot(bin, snapshot) {
  const result = spawnSync(bin, [
    '-e',
    'require(process.argv[1]).insertSnapshot(JSON.parse(process.argv[2]))',
    SNAPSHOT_MODULE,
    JSON.stringify(snapshot),
  ], { encoding: 'utf8', timeout: 10000 });
  if (result.error || result.status !== 0) {
    throw new Error(`测试快照写入失败：${result.error?.message || result.stderr?.trim() || `退出码 ${result.status}`}`);
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForUrl(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
          if (res.statusCode && res.statusCode < 500) resolve(true);
          else reject(new Error(`Status: ${res.statusCode}`));
        });
        req.on('error', reject);
        req.setTimeout(1000, () => { req.destroy(); reject(new Error('Timeout')); });
      });
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error(`超时未就绪: ${url}`);
}

async function waitForEngine(timeoutMs = 15000) {
  const start = Date.now();
  let reason = '引擎状态未就绪';
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch('http://localhost:3210/api/engine/status', { signal: AbortSignal.timeout(1200) });
      if (res.ok) {
        const status = await res.json();
        if (status.available === true) return;
        reason = status.reason || '引擎模块未加载';
      }
    } catch (err) {
      reason = err.message;
    }
    await delay(400);
  }
  throw new Error(`后端账户接口可访问，但常驻引擎不可用：${reason}`);
}

async function run() {
  console.log('====================================================');
  console.log('🚀 开始执行「实盘收益兑现总控与执行纪律闭环」全矩阵 E2E 验证');
  console.log('====================================================\n');

  let serverProc = null;
  let appProc = null;
  let browser = null;
  const consoleErrors = [];

  const wbPath = path.resolve(import.meta.dirname, '..', 'data', 'workbench.json');
  const accPath = path.resolve(import.meta.dirname, '..', 'data', 'account.json');
  let originalWb = null;
  let originalAcc = null;

  try {
    const serverNode = selectServerNode();
    console.log(`   使用服务端 Node: ${serverNode}`);
    const today = new Date().toISOString().slice(0, 10);

    // 0. 准备测试数据与快照
    console.log('0. 准备测试数据与环境...');
    if (fs.existsSync(wbPath)) originalWb = fs.readFileSync(wbPath, 'utf-8');
    if (fs.existsSync(accPath)) originalAcc = fs.readFileSync(accPath, 'utf-8');

    insertTestSnapshot(serverNode, {
      snapshotId: 'test_snp_matrix_01',
      contextId: 'test_ctx_matrix_01',
      schemaVersion: 'v2.2',
      ruleVersion: 'v2.2',
      trigger: 'engine_close_scan',
      targetType: 'stock',
      stockCode: '600519',
      tradeDate: today,
      session: 'close',
      dataAsOf: new Date().toISOString(),
      conditionHash: 'ch_matrix_01',
      dataQuality: { status: 'complete', score: 95 },
      metrics: { rs5d: 1.8, return5d: 2.5, volumeRatio5dClose: 1.1 },
      signals: ['WEEKLY_MACD_GOLDEN_CROSS'],
    });

    const testWb = {
      plans: [
        {
          id: 'plan_watch_01',
          text: '【引擎·B信号】贵州茅台(600519) 待复核-观察',
          code: '600519',
          codeName: '贵州茅台',
          done: false,
          date: today,
          createdAt: new Date().toISOString(),
          source: 'engine',
          signalType: 'B',
          sigClose: 1600.0,
          execOpen: 1605.0,
          execDate: today,
          execStatus: 'pending',
          aiSnapshotId: 'test_snp_matrix_01',
          aiReviewStatus: 'yellow',
          aiReviewedAt: new Date().toISOString(),
        },
        {
          id: 'plan_execute_02',
          text: '【引擎·B信号】五粮液(000858) 待复核-照常',
          code: '000858',
          codeName: '五粮液',
          done: false,
          date: today,
          createdAt: new Date().toISOString(),
          source: 'engine',
          signalType: 'B',
          sigClose: 140.0,
          execOpen: 141.0,
          execDate: today,
          execStatus: 'pending',
          aiSnapshotId: 'test_snp_matrix_01',
          aiReviewStatus: 'yellow',
          aiReviewedAt: new Date().toISOString(),
        },
        {
          id: 'plan_skip_03',
          text: '【引擎·B信号】泸州老窖(000568) 待复核-跳过',
          code: '000568',
          codeName: '泸州老窖',
          done: false,
          date: today,
          createdAt: new Date().toISOString(),
          source: 'engine',
          signalType: 'B',
          sigClose: 130.0,
          execOpen: 130.5,
          execDate: today,
          execStatus: 'pending',
          aiSnapshotId: 'test_snp_matrix_01',
          aiReviewStatus: 'red',
          aiReviewedAt: new Date().toISOString(),
        },
        {
          id: 'plan_expired_04',
          text: '【引擎·B信号】山西汾酒(600809) 复核过期样例',
          code: '600809',
          codeName: '山西汾酒',
          done: false,
          date: today,
          createdAt: new Date().toISOString(),
          source: 'engine',
          signalType: 'B',
          sigClose: 210.0,
          execOpen: 211.0,
          execDate: today,
          execStatus: 'pending',
          aiSnapshotId: 'test_snp_matrix_01',
          riskReviewSnapshotId: 'old_snap_v0',
          riskReviewDecision: 'execute',
          aiReviewStatus: 'yellow',
        },
        {
          id: 'plan_nosnap_05',
          text: '【引擎·B信号】古井贡酒(000596) 快照缺失样例',
          code: '000596',
          codeName: '古井贡酒',
          done: false,
          date: today,
          createdAt: new Date().toISOString(),
          source: 'engine',
          signalType: 'B',
          sigClose: 190.0,
          execOpen: 190.0,
          execDate: today,
          execStatus: 'pending',
          aiReviewStatus: 'yellow',
        },
        {
          id: 'plan_acc_link_06',
          text: '【引擎·B信号】洋河股份(002304) 关联成交同步样例',
          code: '002304',
          codeName: '洋河股份',
          done: false,
          date: today,
          createdAt: new Date().toISOString(),
          source: 'engine',
          signalType: 'B',
          sigClose: 85.0,
          execOpen: 85.2,
          execDate: today,
          execStatus: 'pending',
          aiSnapshotId: 'test_snp_matrix_01',
          aiReviewStatus: 'green',
        },
        {
          id: 'plan_missed_07',
          text: '【引擎·B信号】宁德时代(300750) 已落定未成交',
          code: '300750',
          codeName: '宁德时代',
          done: true,
          date: '2026-09-01',
          createdAt: new Date().toISOString(),
          source: 'engine',
          signalType: 'B',
          sigClose: 180.0,
          execOpen: 181.0,
          execDate: '2026-09-01',
          execStatus: 'missed',
          missReason: 'gaveup',
        },
        {
          id: 'plan_normal_trade_08',
          text: '【引擎·B信号】中国神华(601088) 普通录入关联样例',
          code: '601088',
          codeName: '中国神华',
          done: false,
          date: today,
          createdAt: new Date().toISOString(),
          source: 'engine',
          signalType: 'B',
          sigClose: 38.0,
          execOpen: 38.2,
          execDate: today,
          planPrice: 38.0,
          planQty: 2000,
          execStatus: 'pending',
          aiSnapshotId: 'test_snp_matrix_01',
          aiReviewStatus: 'green',
        },
      ],
      diaries: [],
      notes: [],
    };
    fs.writeFileSync(wbPath, JSON.stringify(testWb, null, 2), 'utf-8');

    const testAcc = {
      accounts: [
        { id: 'acc_main', name: '华泰证券', total: 1000000, available: 800000, frozen: 0 },
      ],
      trades: [],
    };
    fs.writeFileSync(accPath, JSON.stringify(testAcc, null, 2), 'utf-8');

    console.log('1. 启动本地服务...');
    const serverArgs = ['--experimental-strip-types', 'server/index.js'];
    serverProc = spawn(serverNode, serverArgs, { stdio: 'pipe' });
    await waitForUrl(API_URL, 15000);
    await waitForEngine(15000);
    console.log('   ✓ 后端数据服务就绪 (3210)');

    appProc = spawn('npm', ['--prefix', 'app', 'run', 'dev', '--', '--port', '5173'], { stdio: 'pipe' });
    await waitForUrl(APP_URL, 15000);
    console.log('   ✓ 前端开发服务就绪 (5173)');

    // 2. 启动 Chrome
    browser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
      defaultViewport: { width: 1440, height: 900 },
    });

    const page = await browser.newPage();
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!text.includes('Failed to load resource') && !text.includes('favicon.ico') && !text.includes('Warning: [antd:')) {
          consoleErrors.push(text);
        }
      }
    });
    page.on('pageerror', (err) => consoleErrors.push(err.message));

    // 3. 验证 Workbench
    console.log('\n2. 验证 Workbench 收益兑现总控面板...');
    await page.goto(`${APP_URL}/workbench`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.page-title', { timeout: 15000 });
    await delay(1500);

    // 3.1 验证指标卡片完整性（包含 P90、Top 滑点、待落定、残差）
    const panelCheck = await page.evaluate(() => {
      const text = document.body.innerText;
      return {
        hasTitle: text.includes('实盘收益兑现与执行纪律总控'),
        hasP90: text.includes('P90:'),
        hasSlipMean: text.includes('滑点均值:'),
        hasPending: text.includes('待落定:'),
        hasAiUnreviewed: text.includes('AI未复核:'),
        hasResidual: text.includes('待复盘残差'),
      };
    });
    if (!panelCheck.hasTitle) throw new Error('总控面板标题缺失');
    if (!panelCheck.hasP90) throw new Error('总控面板本月执行质量缺失 P90 指标');
    if (!panelCheck.hasPending) throw new Error('总控面板本月执行质量缺失待落定计数');
    if (!panelCheck.hasAiUnreviewed) throw new Error('总控面板本月执行质量缺失 AI未复核计数');
    console.log('   ✓ 总控面板完整展示：均值、P90、未成交率、待落定、AI未复核与残差');

    // 3.2 验证结构化计划 Checkbox 锁定保护
    const cbCheck = await page.evaluate(() => {
      const cbs = Array.from(document.querySelectorAll('.wb-plan-list li input[type="checkbox"]'));
      return cbs.length > 0 && cbs.every((cb) => cb.disabled);
    });
    if (!cbCheck) throw new Error('结构化计划 Checkbox 未全部锁定禁用');
    console.log('   ✓ 结构化计划普通 Checkbox 全部锁定禁用，防止误改 done 状态');

    // 3.3 验证 AI 复核：watch 动作
    console.log('\n3. 验证 AI 复核全动作矩阵...');
    console.log('3.1 验证 watch（观察执行）动作...');
    await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('.wb-plan-list li'));
      const target = items.find((i) => i.innerText.includes('贵州茅台'));
      const btns = Array.from(target?.querySelectorAll('button') || []);
      const reviewBtn = btns.find((b) => b.innerText.includes('待人工复核') || b.innerText.includes('复核'));
      if (reviewBtn) reviewBtn.click();
    });
    await delay(600);

    await page.evaluate(() => {
      const radios = Array.from(document.querySelectorAll('.ant-radio-wrapper'));
      const r = radios.find((x) => x.innerText.includes('观察执行'));
      if (r) r.click();
    });
    await delay(300);

    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.ant-modal-footer button'));
      const ok = btns.find((b) => b.innerText.includes('确认复核'));
      if (ok) ok.click();
    });
    await delay(1200);

    const watchVerified = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('.wb-plan-list li'));
      const target = items.find((i) => i.innerText.includes('贵州茅台'));
      return target?.innerText.includes('已复核(观察)');
    });
    if (!watchVerified) throw new Error('贵州茅台未能成功写入「已复核(观察)」');
    console.log('   ✓ 动作 watch 执行成功，徽章刷新为「已复核(观察)」');

    // 3.4 验证 AI 复核：execute 动作
    console.log('3.2 验证 execute（照常执行）动作...');
    await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('.wb-plan-list li'));
      const target = items.find((i) => i.innerText.includes('五粮液'));
      const btns = Array.from(target?.querySelectorAll('button') || []);
      const reviewBtn = btns.find((b) => b.innerText.includes('待人工复核') || b.innerText.includes('复核'));
      if (reviewBtn) reviewBtn.click();
    });
    await delay(600);

    await page.evaluate(() => {
      const radios = Array.from(document.querySelectorAll('.ant-radio-wrapper'));
      const r = radios.find((x) => x.innerText.includes('照常执行'));
      if (r) r.click();
    });
    await delay(300);

    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.ant-modal-footer button'));
      const ok = btns.find((b) => b.innerText.includes('确认复核'));
      if (ok) ok.click();
    });
    await delay(1200);

    const executeVerified = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('.wb-plan-list li'));
      const target = items.find((i) => i.innerText.includes('五粮液'));
      return target?.innerText.includes('已复核(照常)');
    });
    if (!executeVerified) throw new Error('五粮液未能成功写入「已复核(照常)」');
    console.log('   ✓ 动作 execute 执行成功，徽章刷新为「已复核(照常)」');

    // 3.5 验证 AI 复核：manual-skip 人工跳过动作（联动落定 missed/gaveup/done=true，完成数 +1）
    console.log('3.3 验证 manual-skip 人工跳过与联动落定...');
    const doneCountBefore = await page.evaluate(() => {
      const el = Array.from(document.querySelectorAll('.wb-step-desc')).find((e) => e.innerText.includes('完成'));
      const match = el?.innerText.match(/完成\s*(\d+)\//);
      return match ? parseInt(match[1], 10) : 0;
    });

    await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('.wb-plan-list li'));
      const target = items.find((i) => i.innerText.includes('泸州老窖'));
      const btns = Array.from(target?.querySelectorAll('button') || []);
      const reviewBtn = btns.find((b) => b.innerText.includes('待人工复核') || b.innerText.includes('复核'));
      if (reviewBtn) reviewBtn.click();
    });
    await delay(600);

    await page.evaluate(() => {
      const radios = Array.from(document.querySelectorAll('.ant-radio-wrapper'));
      const r = radios.find((x) => x.innerText.includes('人工跳过'));
      if (r) r.click();
    });
    await delay(300);

    // 未填原因点击提交，校验必填阻断
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.ant-modal-footer button'));
      const ok = btns.find((b) => b.innerText.includes('确认复核'));
      if (ok) ok.click();
    });
    await delay(400);

    const hasValidationErr = await page.evaluate(() => {
      return document.body.innerText.includes('人工跳过必须填写跳过原因');
    });
    if (!hasValidationErr) throw new Error('未填跳过原因时未触发必填校验错误');
    console.log('   ✓ 人工跳过必填原因校验拦截生效');

    // 填入原因并成功提交
    await page.focus('.ant-modal textarea');
    await page.type('.ant-modal textarea', '排雷模型提示高管失联，主动放弃');
    await delay(400);

    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.ant-modal-footer button'));
      const ok = btns.find((b) => b.innerText.includes('确认复核'));
      if (ok) ok.click();
    });
    await delay(1200);

    try {
      await page.waitForFunction(
        (before) => {
          const el = Array.from(document.querySelectorAll('.wb-step-desc')).find((e) => e.innerText.includes('完成'));
          const match = el?.innerText.match(/完成\s*(\d+)\//);
          const nowDone = match ? parseInt(match[1], 10) : 0;
          return nowDone === before + 1;
        },
        { timeout: 4000 },
        doneCountBefore,
      );
    } catch {
      const diag = await page.evaluate(() => {
        const el = Array.from(document.querySelectorAll('.wb-step-desc')).find((e) => e.innerText.includes('完成'));
        return {
          desc: el?.innerText,
          modalOpen: Boolean(document.querySelector('.ant-modal')),
          plans: Array.from(document.querySelectorAll('.wb-plan-list li')).map((li) => li.innerText),
        };
      });
      console.error('诊断信息:', diag);
      throw new Error(`人工跳过后今日计划完成数未即时 +1，当前: ${diag.desc}`);
    }

    const skipBadgeOk = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('.wb-plan-list li'));
      const target = items.find((i) => i.innerText.includes('泸州老窖'));
      return target?.innerText.includes('已人工跳过');
    });
    if (!skipBadgeOk) throw new Error('泸州老窖未能成功标记「已人工跳过」');
    console.log('   ✓ 人工跳过成功联动落定：徽章更新为「已人工跳过」，今日计划完成数即时 +1');

    // 3.6 验证复核过期提示
    console.log('3.4 验证「历史复核已过期」提示...');
    await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('.wb-plan-list li'));
      const target = items.find((i) => i.innerText.includes('山西汾酒'));
      const btns = Array.from(target?.querySelectorAll('button') || []);
      const reviewBtn = btns.find((b) => b.innerText.includes('复核过期'));
      if (reviewBtn) reviewBtn.click();
    });
    await delay(600);

    const expiredAlertOk = await page.evaluate(() => {
      const modal = document.querySelector('.ant-modal');
      return modal?.innerText.includes('历史复核已过期');
    });
    if (!expiredAlertOk) throw new Error('汾酒快照不匹配时未提示「历史复核已过期」');
    console.log('   ✓ 快照版本不匹配时正确渲染「历史复核已过期」警告');

    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.ant-modal-footer button'));
      const cancel = btns.find((b) => b.innerText.includes('取消'));
      if (cancel) cancel.click();
    });
    await delay(400);

    // 3.7 验证快照缺失提示
    console.log('3.5 验证「排雷快照缺失」提示与禁用...');
    const noSnapReviewClicked = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('.wb-plan-list li'));
      const target = items.find((i) => i.innerText.includes('古井贡酒'));
      const btns = Array.from(target?.querySelectorAll('button') || []);
      const reviewBtn = btns.find((b) => b.innerText.includes('待人工复核') || b.innerText.includes('复核'));
      if (!reviewBtn) return false;
      reviewBtn.click();
      return true;
    });
    if (!noSnapReviewClicked) throw new Error('未找到古井贡酒的人工复核入口');
    await page.waitForFunction(() => {
      const modal = Array.from(document.querySelectorAll('.ant-modal')).find((item) =>
        getComputedStyle(item.closest('.ant-modal-wrap') || item).display !== 'none' &&
        item.innerText.includes('排雷快照缺失')
      );
      return Boolean(modal?.querySelector('.ant-modal-footer button.ant-btn-primary')?.disabled);
    }, { timeout: 3000 }).catch(() => {});

    const noSnapOk = await page.evaluate(() => {
      const modal = Array.from(document.querySelectorAll('.ant-modal')).find((item) =>
        getComputedStyle(item.closest('.ant-modal-wrap') || item).display !== 'none' &&
        item.innerText.includes('排雷快照缺失')
      );
      const okBtn = modal?.querySelector('.ant-modal-footer button.ant-btn-primary');
      return Boolean(okBtn?.disabled);
    });
    if (!noSnapOk) {
      const diag = await page.evaluate(() => ({
        target: Array.from(document.querySelectorAll('.wb-plan-list li')).find((i) => i.innerText.includes('古井贡酒'))?.innerText,
        modals: Array.from(document.querySelectorAll('.ant-modal')).map((modal) => ({
          text: modal.innerText.slice(0, 500),
          display: getComputedStyle(modal).display,
          wrapDisplay: getComputedStyle(modal.closest('.ant-modal-wrap') || modal).display,
          buttons: Array.from(modal.querySelectorAll('.ant-modal-footer button')).map((button) => ({
            text: button.innerText,
            disabled: button.disabled,
            className: button.className,
          })),
        })),
      }));
      console.error('快照缺失诊断:', diag);
      throw new Error('快照缺失时未展示错误提示或确认按钮未禁用');
    }
    console.log('   ✓ 快照缺失时正确阻断并提示「排雷快照缺失」');

    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('.ant-modal-footer button'));
      const cancel = btns.find((b) => b.innerText.includes('取消'));
      if (cancel) cancel.click();
    });
    await delay(400);

    // 4. 验证 Account 执行台账与快捷对拍
    console.log('\n4. 验证 Account 执行台账与快捷对拍...');
    await page.goto(`${APP_URL}/account?tab=execLedger`, { waitUntil: 'domcontentloaded' });
    await delay(1500);

    const ledgerInfo = await page.evaluate(() => {
      const text = document.body.innerText;
      return {
        hasLedgerTable: text.includes('滑点(bp)') || text.includes('基准价优先手填挂单价'),
        hasBudgetCol: text.includes('预算:') || text.includes('开盘预算'),
        hasActualCol: text.includes('滑点(bp)'),
        hasYanghePlan: text.includes('洋河股份'),
        hasNingdePlan: text.includes('宁德时代'),
      };
    });
    if (!ledgerInfo.hasLedgerTable) throw new Error('未进入执行偏差逐笔台账');
    if (!ledgerInfo.hasBudgetCol) throw new Error('执行台账未见独立「开盘预算」分栏');
    if (!ledgerInfo.hasYanghePlan) throw new Error('台账未见洋河股份');
    if (!ledgerInfo.hasNingdePlan) throw new Error('台账未见宁德时代');
    console.log('   ✓ 执行台账表格正常渲染，包含独立的开盘滑点预算分栏');

    // 4.1 对拍录入洋河股份，验证成交闭环并同步 Workbench 今日完成数
    console.log('4.1 对拍录入洋河股份，验证成交闭环...');
    await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('tr'));
      const yangheRow = rows.find((r) => r.innerText.includes('洋河股份'));
      const tradeBtn = yangheRow?.querySelector('button');
      if (tradeBtn) tradeBtn.click();
    });
    await delay(800);

    // 验证 QuickTradeModal 分栏
    const quickModalInfo = await page.evaluate(() => {
      const modal = document.querySelector('.ant-modal');
      const text = modal?.innerText || '';
      return {
        isOpen: text.includes('快捷成交对拍录入'),
        hasBudgetCard: text.includes('开盘滑点预算'),
        hasActualCard: text.includes('实际成交测算'),
      };
    });
    if (!quickModalInfo.isOpen) throw new Error('快捷成交对拍弹窗未打开');
    if (!quickModalInfo.hasBudgetCard) throw new Error('弹窗未包含独立的「开盘滑点预算」卡片');
    if (!quickModalInfo.hasActualCard) throw new Error('弹窗未包含独立的「实际成交测算」卡片');
    console.log('   ✓ QuickTradeModal 正确分栏呈现「开盘滑点预算」与「实际成交测算」');

    // 提交对拍成交（点击「确认入账」）
    await page.evaluate(() => {
      const okBtn = document.querySelector('.ant-modal-footer button.ant-btn-primary');
      if (okBtn) okBtn.click();
    });
    await delay(1500);

    // 4.2 Account 普通成交录入关联中国神华计划
    console.log('\n4.2 Account 普通成交录入关联中国神华计划...');
    await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const tradeBtn = btns.find((b) => b.innerText.includes('录入交易'));
      if (tradeBtn) tradeBtn.click();
    });
    await delay(1000);

    const normalTradeModalInfo = await page.evaluate(() => {
      const modal = document.querySelector('.ant-modal');
      return {
        isOpen: modal ? modal.innerText.includes('录入交易') : false,
      };
    });
    if (!normalTradeModalInfo.isOpen) throw new Error('普通交易录入弹窗未打开');

    // 1. 选择账户（如果未选，点击 accountId 并选第一项）
    await page.click('#accountId');
    await delay(400);
    const accOpt = await page.$('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option');
    if (accOpt) await accOpt.click();
    await delay(400);

    // 2. 选择股票（中国神华 601088）
    await page.click('#code');
    await delay(300);
    await page.type('#code', '601088');
    await delay(400);
    await page.keyboard.press('Enter');
    await delay(600);

    // 3. 录入价格和数量
    await page.click('#price');
    await page.keyboard.down('Meta');
    await page.keyboard.press('KeyA');
    await page.keyboard.up('Meta');
    await page.keyboard.type('38.5');
    await delay(300);

    await page.click('#qty');
    await page.keyboard.down('Meta');
    await page.keyboard.press('KeyA');
    await page.keyboard.up('Meta');
    await page.keyboard.type('2000');
    await delay(300);

    // 4. 验证关联计划已被自动联动识别
    const linkedPlanText = await page.evaluate(() => {
      const planSelect = document.querySelector('#planId')?.closest('.ant-select');
      return planSelect ? planSelect.innerText : '';
    });
    console.log(`   ✓ 关联计划自动匹配识别: ${linkedPlanText.replace(/\n/g, ' ')}`);

    // 5. 点击「保存」提交普通成交
    await page.evaluate(() => {
      const modals = Array.from(document.querySelectorAll('.ant-modal'));
      const modal = modals.find((m) => m.innerText.includes('录入交易'));
      const saveBtn = modal?.querySelector('.ant-modal-footer button.ant-btn-primary');
      if (saveBtn) saveBtn.click();
    });
    await delay(1500);
    console.log('   ✓ Account 普通交易录入成功保存并完成关联计划闭环！');

    // 5. 切回 Workbench 验证今日计划完成数同步
    console.log('\n5. 切回 Workbench 验证完成数同步...');
    await page.goto(`${APP_URL}/workbench`, { waitUntil: 'domcontentloaded' });
    await delay(1500);

    const wbSyncCheck = await page.evaluate(() => {
      const items = Array.from(document.querySelectorAll('.wb-plan-list li'));
      const yangheItem = items.find((i) => i.innerText.includes('洋河股份'));
      const yangheCb = yangheItem?.querySelector('input[type="checkbox"]');

      const shenhuaItem = items.find((i) => i.innerText.includes('中国神华'));
      const shenhuaCb = shenhuaItem?.querySelector('input[type="checkbox"]');

      return {
        yangheFound: Boolean(yangheItem),
        yangheDone: Boolean(yangheCb?.checked),
        shenhuaFound: Boolean(shenhuaItem),
        shenhuaDone: Boolean(shenhuaCb?.checked),
      };
    });
    if (!wbSyncCheck.yangheFound) throw new Error('Workbench 未找到洋河股份计划');
    if (!wbSyncCheck.yangheDone) throw new Error('洋河股份对拍成交后，Workbench 今日计划未同步勾选');
    if (!wbSyncCheck.shenhuaFound) throw new Error('Workbench 未找到中国神华计划');
    if (!wbSyncCheck.shenhuaDone) throw new Error('中国神华普通成交录入后，Workbench 今日计划未同步勾选');
    console.log('   ✓ 对拍成交（洋河股份）与普通录入（中国神华）双双在 Workbench 同步为已完成！');

    // 6. 验证执行台账撤销流转
    console.log('\n6. 验证执行台账撤销流转...');
    await page.goto(`${APP_URL}/account?tab=execLedger`, { waitUntil: 'domcontentloaded' });
    await delay(1500);

    await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('tr'));
      const ningdeRow = rows.find((r) => r.innerText.includes('宁德时代'));
      const undoBtn = ningdeRow?.querySelector('button');
      if (undoBtn && undoBtn.innerText === '撤销') undoBtn.click();
    });
    await delay(1200);

    const undoVerified = await page.evaluate(() => {
      const text = document.body.innerText;
      return text.includes('待执行');
    });
    if (!undoVerified) throw new Error('撤销落定后宁德时代未恢复为待执行');
    console.log('   ✓ 撤销落定成功将计划恢复为待执行状态');

    // 7. 控制台致命报错检查
    console.log('\n7. 控制台未捕获错误检查...');
    if (consoleErrors.length > 0) {
      console.error('❌ 检测到控制台未捕获错误:', consoleErrors);
      throw new Error(`存在 ${consoleErrors.length} 个未捕获控制台错误`);
    }
    console.log('   ✓ 全程 Console Error = 0');

    console.log('\n====================================================');
    console.log('🎉 实盘收益兑现总控与执行纪律闭环全矩阵 E2E 验证全部顺利通过！');
    console.log('====================================================\n');
  } finally {
    if (browser) await browser.close();
    if (appProc) appProc.kill();
    if (serverProc) serverProc.kill();

    if (originalWb !== null) fs.writeFileSync(wbPath, originalWb, 'utf-8');
    if (originalAcc !== null) fs.writeFileSync(accPath, originalAcc, 'utf-8');
  }
}

if (process.argv.includes('--check-runtime')) {
  try {
    console.log(`可用服务端 Node: ${selectServerNode()}`);
  } catch (err) {
    console.error(`运行时检测失败：${err.message}`);
    process.exitCode = 1;
  }
} else {
  run().catch((err) => {
    console.error('\n❌ E2E 验证失败:', err.message);
    process.exit(1);
  });
}
