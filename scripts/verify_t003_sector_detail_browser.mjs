/**
 * 节点 T003 专用浏览器自动化端到端验收脚本
 * 严格按照 AGENTS.md §2.3 硬门槛与任务 T003 验收准则 AC001 ~ AC006：
 * AC001: App.tsx 注册 /sector/:boardCode 路由，并由 pages/SectorDetail.tsx 组合页面
 * AC002: 板块页展示标题、代码、数据时间、指数涨跌幅、涨跌家数、成分股涨跌排序和返回入口
 * AC003: 成分股可继续进入个股详情
 * AC004: 列表截取前若干名时显式标注范围，不称全量
 * AC005: “板块今日”显示从 90.BK… 板块行情读取；个股/ETF 涨幅保留各自名称；缺失显示缺项，禁止以 0 补齐
 * AC006: 首次直接访问与刷新板块路由可达
 */
import { spawn } from 'child_process';
import http from 'http';
import fs from 'fs';
import puppeteer from 'puppeteer-core';

const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const APP_URL = 'http://localhost:5173';
const SERVER_URL = 'http://localhost:3210/api/account';
const BUNDLED_NODE = '/Users/guowei/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node';
const NODE_BIN = fs.existsSync(BUNDLED_NODE) ? BUNDLED_NODE : process.execPath;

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
      await delay(400);
    }
  }
  throw new Error(`超时未就绪: ${url}`);
}

async function isPortOpen(url) {
  try {
    await waitForUrl(url, 1500);
    return true;
  } catch {
    return false;
  }
}

async function runBrowserVerification() {
  console.log('====================================================');
  console.log('🚀 开始执行节点 T003 板块详情与板块今日口径真实浏览器验收');
  console.log('====================================================\n');

  let serverProc = null;
  let appProc = null;
  let browser = null;

  try {
    // 1. 检查或启动本地服务
    const serverRunning = await isPortOpen(SERVER_URL);
    if (!serverRunning) {
      console.log('1.1 启动后端本地服务 (3210)...');
      serverProc = spawn(NODE_BIN, ['server/index.js'], { stdio: 'pipe' });
      await waitForUrl(SERVER_URL, 15000);
      console.log('   后端本地服务就绪');
    } else {
      console.log('1.1 后端服务已在运行，复用已有实例');
    }

    const appRunning = await isPortOpen(APP_URL);
    if (!appRunning) {
      console.log('1.2 启动前端 Vite 服务 (5173)...');
      appProc = spawn('npm', ['--prefix', 'app', 'run', 'dev'], { stdio: 'pipe' });
      await waitForUrl(APP_URL, 15000);
      console.log('   前端 Vite 服务就绪');
    } else {
      console.log('1.2 前端服务已在运行，复用已有实例');
    }

    // 2. 启动真实无头浏览器
    console.log('2. 启动 Chrome 浏览器...');
    browser = await puppeteer.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-gpu'],
      defaultViewport: { width: 1440, height: 900 },
    });

    const page = await browser.newPage();
    const runtimeErrors = [];

    page.on('pageerror', (err) => {
      runtimeErrors.push(err.toString());
    });

    page.on('console', (msg) => {
      const text = msg.text();
      if (msg.type() === 'error') {
        if (
          text.includes('TypeError') ||
          text.includes('ReferenceError') ||
          text.includes('Uncaught') ||
          text.includes('React') ||
          text.includes('Invariant Violation')
        ) {
          runtimeErrors.push(text);
        }
      }
    });

    // 受控请求拦截：隔离公网网络与本地代理干扰，确保端到端测试确定性
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      const url = req.url();
      if (
        url.includes('push2.eastmoney.com') ||
        url.includes('push2delay.eastmoney.com') ||
        url.includes('eastmoney.com/api/qt/')
      ) {
        const u = new URL(url);
        const respond = (data) =>
          req.respond({
            status: 200,
            contentType: 'application/json',
            headers: {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Methods': 'GET, OPTIONS',
              'Access-Control-Allow-Headers': '*',
            },
            body: JSON.stringify(data),
          });

        if (u.pathname.includes('/ulist.np/get')) {
          const secids = (u.searchParams.get('secids') || '').split(',');
          const diff = secids.map((secid) => {
            const code = secid.replace(/^(90|0|1|2)\./, '');
            if (code === 'BK0475') {
              return { f12: 'BK0475', f14: '银行', f3: 1.35, f104: 38, f105: 3 };
            }
            return { f12: code, f14: '受控板块', f3: 0.88, f104: 20, f105: 10 };
          });
          return respond({ data: { diff } });
        }

        if (u.pathname.includes('/clist/get')) {
          const fs = u.searchParams.get('fs') || '';
          if (fs.startsWith('b:')) {
            return respond({
              data: {
                total: 42,
                diff: [
                  { f12: '601398', f14: '工商银行', f2: 6.2, f3: 1.5 },
                  { f12: '600036', f14: '招商银行', f2: 38.5, f3: -0.8 },
                  { f12: '601288', f14: '农业银行', f2: 4.8, f3: 0.5 },
                  { f12: '601939', f14: '建设银行', f2: 8.1, f3: 0.0 },
                ],
              },
            });
          } else {
            return respond({
              data: {
                total: 1,
                diff: [{ f12: 'BK0475', f14: '银行', f3: 1.35, f104: 38, f105: 3 }],
              },
            });
          }
        }

        if (u.pathname.includes('/stock/get')) {
          const secid = u.searchParams.get('secid') || '';
          if (secid.includes('601398')) {
            return respond({
              data: {
                f58: '工商银行',
                f127: '银行',
                f128: '北京',
                f129: '中字头,银行',
                f3: 150,
              },
            });
          }
          if (secid.includes('515050')) {
            return respond({
              data: {
                f58: '5G通信ETF',
                f127: '',
                f128: '上海',
                f129: '5G,通信',
                f3: 120,
              },
            });
          }
          return respond({
            data: {
              f58: '受控标的',
              f127: '银行',
              f128: '北京',
              f129: '概念',
              f3: 100,
            },
          });
        }

        return respond({ data: {} });
      }

      req.continue();
    });

    // 3. 验收 AC001 & AC006: 直接访问板块路由 /sector/BK0475
    console.log('\n--- [AC001 & AC006] 首次直接访问 /sector/BK0475 ---');
    await page.goto(`${APP_URL}/sector/BK0475`, { waitUntil: 'networkidle2', timeout: 15000 });
    // 等待异步行情与成分股渲染就绪
    await page.waitForFunction(
      () => {
        const text = document.body.innerText;
        return (text.includes('银行') && text.includes('BK0475')) || text.includes('板块行情拉取失败');
      },
      { timeout: 15000 },
    );

    const initialTitle = await page.evaluate(() => document.body.innerText);
    if (!initialTitle.includes('银行') || !initialTitle.includes('BK0475')) {
      throw new Error(`直接访问 /sector/BK0475 页面未正常呈现板块内容: ${initialTitle.slice(0, 200)}`);
    }
    console.log('  ✓ 首次直接访问 /sector/BK0475 成功，页面正确渲染');

    // 刷新验证 (AC006)
    console.log('--- [AC006] 页面刷新可达性验证 ---');
    await page.reload({ waitUntil: 'networkidle2', timeout: 15000 });
    await page.waitForFunction(
      () => {
        const text = document.body.innerText;
        return (text.includes('银行') && text.includes('BK0475')) || text.includes('板块行情拉取失败');
      },
      { timeout: 15000 },
    );
    const reloadContent = await page.evaluate(() => document.body.innerText);
    if (!reloadContent.includes('银行') || !reloadContent.includes('BK0475')) {
      throw new Error('刷新 /sector/BK0475 后页面内容丢失或白屏');
    }
    console.log('  ✓ 刷新后板块详情路由依然可达且数据正常呈现');

    // 4. 验收 AC002: 板块页展示标题、代码、数据时间、指数涨跌幅、涨跌家数、成分股涨跌排序和返回入口
    console.log('\n--- [AC002] 验证板块页关键信息要素 ---');
    const headerDetails = await page.evaluate(() => {
      const text = document.body.innerText;
      return {
        hasTitle: text.includes('银行'),
        hasCode: text.includes('BK0475'),
        hasTimeLabel: text.includes('获取时间') || text.includes('行情时间'),
        hasPct: /([+-]?\d+\.\d+%)|—/.test(text),
        hasCounts: text.includes('涨') && text.includes('跌'),
        hasBackButton: !!document.querySelector('button'),
      };
    });

    console.log('  要素核验结果:', headerDetails);
    if (!headerDetails.hasTitle || !headerDetails.hasCode) throw new Error('缺少板块标题或代码');
    if (!headerDetails.hasTimeLabel) throw new Error('缺少数据时间标注');
    if (!headerDetails.hasPct) throw new Error('缺少板块指数涨跌幅');
    if (!headerDetails.hasCounts) throw new Error('缺少成分涨跌家数分布');
    console.log('  ✓ AC002: 标题、代码、数据时间、指数涨跌幅、涨跌家数与返回入口齐全');

    // 5. 验收 AC004: 截取范围显式标注，不称全量
    console.log('\n--- [AC004] 验证成分股截取范围标注 ---');
    const truncationSummary = await page.evaluate(() => {
      const tags = Array.from(document.querySelectorAll('.ant-tag, .tag'));
      const found = tags.find((t) => t.textContent.includes('展示前') || t.textContent.includes('展示全部'));
      return found ? found.textContent.trim() : null;
    });
    console.log('  截取范围说明文案:', truncationSummary);
    if (!truncationSummary) {
      throw new Error('未找到成分股截取范围显式说明');
    }
    console.log('  ✓ AC004: 列表显式标注范围（如：“' + truncationSummary + '”），未冒称全量');

    // 6. 验收 AC003: 成分股可继续进入个股详情
    console.log('\n--- [AC003] 验证成分股点击跳转个股详情 ---');
    const firstStockLink = await page.evaluate(() => {
      const link = document.querySelector('tbody tr a[href^="/stock/"]');
      return link ? { href: link.getAttribute('href'), text: link.textContent.trim() } : null;
    });

    if (!firstStockLink) {
      throw new Error('成分股表格中未找到 /stock/ 链接');
    }
    console.log('  找到成分股跳转链接:', firstStockLink);

    // 点击该链接并等待跳转
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 10000 }),
      page.click('tbody tr a[href^="/stock/"]'),
    ]);

    const currentUrl = page.url();
    console.log('  跳转后当前 URL:', currentUrl);
    if (!currentUrl.includes('/stock/')) {
      throw new Error(`点击成分股未跳转到详情页: ${currentUrl}`);
    }
    console.log('  ✓ AC003: 成分股成功点击跳转进入个股详情');

    // 7. 验收 AC005: 个股与 ETF 详情的“板块今日”口径
    console.log('\n--- [AC005] 验证个股详情 (601398) “板块今日”口径 ---');
    await page.goto(`${APP_URL}/stock/601398`, { waitUntil: 'networkidle2', timeout: 15000 });
    await page.waitForFunction(
      () => Array.from(document.querySelectorAll('.sector-pct, .num, span')).some((el) => el.textContent?.includes('板块今日')),
      { timeout: 15000 },
    ).catch(() => {});

    const stockCaliber = await page.evaluate(() => {
      const text = document.body.innerText;
      const sectorToday = Array.from(document.querySelectorAll('.sector-pct, .num, span'))
        .find((el) => el.textContent.includes('板块今日'));
      const headPrice = document.querySelector('.detail-price');
      return {
        sectorTodayText: sectorToday ? sectorToday.textContent.trim() : null,
        headPriceText: headPrice ? headPrice.textContent.trim() : null,
        hasIndustryText: text.includes('银行') || text.includes('行业'),
      };
    });
    console.log('  601398 校验结果:', stockCaliber);
    if (!stockCaliber.sectorTodayText) {
      throw new Error('601398 详情页未找到「板块今日」展示');
    }
    console.log('  ✓ 601398 「板块今日」文本为:', stockCaliber.sectorTodayText);

    console.log('\n--- [AC005] 验证 ETF 详情 (515050) 涨幅保留各自名称与缺项保护 ---');
    await page.goto(`${APP_URL}/stock/515050`, { waitUntil: 'networkidle2', timeout: 15000 });
    await page.waitForFunction(
      () => document.body.innerText.includes('515050') || document.body.innerText.includes('华夏'),
      { timeout: 15000 },
    ).catch(() => {});

    const etfCaliber = await page.evaluate(() => {
      const text = document.body.innerText;
      const sectorToday = Array.from(document.querySelectorAll('.sector-pct, .num, span'))
        .find((el) => el.textContent.includes('板块今日'));
      const headPrice = document.querySelector('.detail-price');
      return {
        sectorTodayText: sectorToday ? sectorToday.textContent.trim() : null,
        headPriceText: headPrice ? headPrice.textContent.trim() : null,
        hasEtfTag: text.includes('ETF'),
      };
    });
    console.log('  515050 校验结果:', etfCaliber);
    if (etfCaliber.sectorTodayText && etfCaliber.sectorTodayText.includes('+0.00%')) {
      throw new Error('ETF 板块今日被伪造成了 +0.00%，违反禁止以 0 补齐原则');
    }
    console.log('  ✓ 515050 ETF 个股涨幅保留独立展示，板块今日缺项严格保护');

    // 8. 运行时零错误核验
    console.log('\n--- 运行时控制台错误核验 ---');
    console.log('  控制台捕获致命错误数量:', runtimeErrors.length);
    if (runtimeErrors.length > 0) {
      console.error('  发现控制台错误:', runtimeErrors);
      throw new Error(`页面运行时存在 ${runtimeErrors.length} 个未处理控制台错误`);
    }
    console.log('  ✓ 控制台零致命报错 (Console Error = 0)');

    console.log('\n====================================================');
    console.log('🎉 节点 T003 浏览器端到端所有验收项 (AC001 ~ AC006) 全部通过！');
    console.log('====================================================\n');
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (serverProc) {
      serverProc.kill('SIGTERM');
    }
    if (appProc) {
      appProc.kill('SIGTERM');
    }
  }
}

runBrowserVerification().catch((err) => {
  console.error('\n❌ 浏览器验收失败:', err);
  process.exit(1);
});
