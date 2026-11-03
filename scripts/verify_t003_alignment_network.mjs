/**
 * T003 浏览器受控网络隔离与全量审计层
 * 依据 docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 严格白名单：放行本地静态前端必要资源；数据接口 100% 显式受控 Mock；
 * 严禁任何真实外部行情与后端写请求；精确记录并审计 consoleErrors / pageErrors / unexpectedRequests / writeRequests。
 */

import {
  TRADE_DATES,
  getMockWatchlist,
  getMockTencentKlines,
  getMockEastmoneyKlines,
  getMockIndustryConstituents,
} from './verify_t003_alignment_fixtures.mjs';

export function createGate() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export async function setupT003NetworkIsolation(page, controlState, frontendOrigin) {
  await page.setRequestInterception(true);
  const shDateStr = TRADE_DATES[TRADE_DATES.length - 1];

  page.on('request', async (req) => {
    const url = req.url();
    const method = req.method().toUpperCase();

    const respond = (data, status = 200) => {
      return req.respond({
        status,
        contentType: 'application/json',
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': '*',
        },
        body: JSON.stringify(data),
      });
    };

    let u;
    try {
      u = new URL(url);
    } catch {
      controlState.unexpectedRequests.push({ url, method, reason: 'invalid_url' });
      return req.abort('failed');
    }

    // 1. 本地前端静态资源白名单放行（仅限指定 frontendOrigin）
    if (u.origin === frontendOrigin) {
      const isStaticAsset = (
        method === 'GET' &&
        !u.pathname.startsWith('/api/') &&
        !u.pathname.startsWith('/emnews/') &&
        (
          u.pathname === '/' ||
          u.pathname.startsWith('/stock') ||
          u.pathname.startsWith('/workbench') ||
          u.pathname.startsWith('/src/') ||
          u.pathname.startsWith('/@') ||
          u.pathname.startsWith('/node_modules/') ||
          /\.(html|js|mjs|ts|tsx|css|scss|svg|png|jpg|jpeg|gif|ico|woff|woff2|ttf|map)$/i.test(u.pathname)
        )
      );

      if (isStaticAsset) {
        if (u.pathname === '/favicon.ico' || u.pathname.endsWith('.png') || u.pathname.endsWith('.jpg')) {
          return req.respond({ status: 200, contentType: 'image/x-icon', body: '' });
        }
        return req.continue();
      }
    }

    // 2. 本地 API 受控处理与写拦截
    if (u.origin === frontendOrigin && u.pathname.startsWith('/api/')) {
      if (u.pathname === '/api/quant/snapshot' && method === 'POST') {
        // 显式受控 Mock 拦截：前端诊断生成快照调用，返回受控虚拟快照 ID，严禁向后端落盘真实数据
        if (Array.isArray(controlState.mockSnapshotsWritten)) {
          controlState.mockSnapshotsWritten.push({ url, method, timestamp: Date.now() });
        }
        return respond({ ok: true, data: { snapshotId: 'snp_t003_mock_saved' } });
      }

      if (u.pathname === '/api/llm' && method === 'POST') {
        return respond({ ok: true, choices: [{ message: { content: '受控隔离环境下的规则引擎结论' } }] });
      }

      if (method !== 'GET') {
        controlState.writeRequests.push({ url, method, body: req.postData() });
        if (Array.isArray(controlState.unexpectedWriteRequests)) {
          controlState.unexpectedWriteRequests.push({ url, method, body: req.postData() });
        }
        return respond({ ok: false, error: '写操作已被审计阻断' }, 403);
      }

      if (u.pathname === '/api/workbench') {
        return respond({ plans: [], diaries: [], notes: [] });
      }

      if (u.pathname === '/api/watchlist' || u.pathname.startsWith('/api/watchlist/')) {
        return respond(getMockWatchlist());
      }

      if ((u.pathname === '/api/engine' || u.pathname === '/api/engine/status') && method === 'GET') {
        return respond({ available: true, ok: true, status: 'idle', persisted: { closeScanDate: shDateStr } });
      }

      if (u.pathname === '/api/market/sources' && method === 'GET') {
        return respond({ defaultSource: 'tencent', sources: ['tencent', 'eastmoney'] });
      }

      if (u.pathname === '/api/market/quotes' && method === 'GET') {
        return respond({
          data: {
            diff: [
              { f12: '601398', f13: 1, f14: '工商银行', f2: 6.30, f3: 1.50, f6: 500000000, f8: 0.15, f10: 1.20, f17: 6.25, f124: 1729065600, source: 'test', sourceId: 'tencent' },
              { f12: '000001', f13: 1, f14: '上证指数', f2: 3200.0, f3: 0.80, f6: 3000000000, f8: 0.50, f10: 1.00, f17: 3180.0, f124: 1729065600, source: 'test', sourceId: 'tencent' },
            ],
          },
        });
      }

      if (u.pathname === '/api/market/minutes-stream' && method === 'GET') {
        return respond({ ok: true, code: '601398', date: shDateStr, source: 'test', granularity: '1m', prevClose: 6.20, items: [] });
      }

      if (u.pathname === '/api/quant/snapshots') {
        return respond({ ok: true, data: [] });
      }

      if (u.pathname.startsWith('/api/quant/snapshots/')) {
        return respond({ ok: false, error: '快照不可用' }, 404);
      }

      if (u.pathname === '/api/account') {
        return respond({ accounts: [], trades: [] });
      }

      if (u.pathname === '/api/alerts') {
        return respond({ rules: [], events: [] });
      }

      if (u.pathname === '/api/rotation') {
        return respond({ current: null });
      }

      if (u.pathname === '/api/side-map') {
        return respond({});
      }

      if (u.pathname.startsWith('/api/news/')) {
        return respond({ ok: true, data: [] });
      }

      if (u.pathname.startsWith('/api/announcements/')) {
        return respond({ ok: true, data: [] });
      }

      if (u.pathname.startsWith('/api/market/fund-flow/')) {
        return respond({ ok: true, data: [] });
      }

      controlState.unexpectedRequests.push({ url, method, type: 'unexpected_local_api' });
      return req.abort('blockedbyclient');
    }

    if (u.origin === frontendOrigin && u.pathname.startsWith('/emnews/')) {
      return respond({ result: { data: [] } });
    }

    // 3. 腾讯行情与日K接口（受控模拟）
    if (u.hostname === 'web.ifzq.gtimg.cn') {
      if (method === 'GET') {
        const param = u.searchParams.get('param') || u.searchParams.get('code') || '';
        const symbol = param.split(',')[0] || 'sh601398';
        return respond(getMockTencentKlines(symbol, controlState));
      }
      controlState.unexpectedRequests.push({ url, method, type: 'unknown_tencent_web' });
      return req.abort('blockedbyclient');
    }

    if (u.hostname === 'qt.gtimg.cn') {
      if (method === 'GET') {
        const query = u.searchParams.get('q') || u.pathname.replace(/^\/q=/, '');
        const symbols = query.split(',').filter(Boolean);
        const lines = symbols.map((sym) => {
          const clean = sym.replace(/^(s[hz]|sh|sz|bj)/i, '');
          const isIndex = clean === '000300';
          const p = isIndex ? '3810.00' : '6.30';
          const name = isIndex ? '沪深300' : '工商银行';
          return `v_${sym}="1~${name}~${clean}~${p}~${p}~${p}~1200000~600000~600000~${p}~100~${p}~100~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~0~${shDateStr}150000~0.50~0.03~${p}~${p}~${p}/1200000/7560000~1200000~7560000~0.15~10.50~~${p}~${p}~0.80~22000.00~25000.00~1.20~${p}~${p}~0.95~15000~6.30~10.50~0.80~~~1.20~7560000~0.0000~0~ ~GP-A~0.00~0.00~0.00~0.00~0.00~0.00~0.00~0~0.00~0.00~~0.00~0.00~0.00";`;
        });
        return req.respond({
          status: 200,
          contentType: 'text/plain; charset=gbk',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: lines.join('\n'),
        });
      }
      controlState.unexpectedRequests.push({ url, method, type: 'unknown_tencent_qt' });
      return req.abort('blockedbyclient');
    }

    // 4. 東财接口（单股行情查行业、板块日K、总览、成分股、资讯）
    if (u.hostname === 'np-listapi.eastmoney.com') {
      return respond({ result: { data: [] } });
    }

    const isEastmoneyPush = (
      u.hostname === 'push2.eastmoney.com' ||
      u.hostname === 'push2delay.eastmoney.com' ||
      u.hostname === 'push2his.eastmoney.com' ||
      u.hostname === 'push2ex.eastmoney.com'
    );

    if (isEastmoneyPush && method === 'GET') {
      // 门控机制：若设置了板块门控，挂起等待释放
      if (controlState.sectorGate && typeof controlState.sectorGate.promise?.then === 'function') {
        await controlState.sectorGate.promise;
      }

      // 故障注入：若激活板块故障，返回 500 并记录到预期故障请求
      if (controlState.sectorFaultActive) {
        if (Array.isArray(controlState.expectedFaultRequests)) {
          controlState.expectedFaultRequests.push({ url, method, status: 500, timestamp: Date.now() });
        }
        return respond({ error: 'Injected sector service failure', code: 500 }, 500);
      }

      // 4.1 单标的行情查所属行业 或 板块行情
      if (u.pathname === '/api/qt/stock/get') {
        const secid = u.searchParams.get('secid') || '';
        if (secid.includes('90.') || secid.includes('BK')) {
          return respond({
            data: {
              f57: 'BK0475',
              f58: '银行',
              f3: 1.20,
              f104: 38,
              f105: 4,
            },
          });
        }
        return respond({ data: { f57: '601398', f58: '工商银行', f127: '银行', f128: 'BK0475' } });
      }

      // 4.2 板块成分股 (clist) 或 行业目录查 BK
      if (u.pathname === '/api/qt/clist/get') {
        const fsParam = u.searchParams.get('fs') || '';
        if (fsParam.startsWith('b:')) {
          return respond(getMockIndustryConstituents());
        }
        return respond({
          data: {
            total: 1,
            diff: [{ f12: 'BK0475', f14: '银行', f2: 102.5, f3: 1.20, f6: 12000000000, f20: 8500000000000 }],
          },
        });
      }

      // 4.3 板块总览（上涨/下跌家数）
      if (u.pathname === '/api/qt/ulist/get' || u.pathname === '/api/qt/ulist.np/get') {
        return respond({
          data: {
            diff: [
              { f12: 'BK0475', f14: '银行', f104: 38, f105: 4, f106: 0 },
            ],
          },
        });
      }

      // 4.4 板块日K线
      if (
        u.pathname.includes('/kline/get') ||
        u.pathname.includes('/trends2/get') ||
        u.pathname.includes('/fflow/kline/get')
      ) {
        return respond(getMockEastmoneyKlines(controlState));
      }
    }

    if (u.hostname === 'emh-stock-eastmoney.eastmoney.com') {
      return respond({ data: {} });
    }

    // 5. 任何未知外部请求：严格拦截并记入审计
    controlState.unexpectedRequests.push({ url, method, type: 'unmatched_external' });
    return req.abort('blockedbyclient');
  });
}
