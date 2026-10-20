/**
 * T005 浏览器受控环境网络路由与隔离层
 * 依据 docs/待实现的计划/设计方案_AI诊断量化基准与时段身位口径修正.md
 * 严格白名单机制：仅放行指定前端 origin 必要静态 GET；所有数据接口按 host/path/method 显式匹配
 * 未知接口、跨端口本地访问、恶意伪造域名一律拦截并记入 unexpectedRequests
 */

import {
  TRADE_DATES,
  getMockWatchlist,
  getMockSnapshots,
  getMockTencentKlines,
  getMockEastmoneyKlines,
  getMockIndustryConstituents,
} from './verify_t005_mock_fixtures.mjs';

export function createGate() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * 核心请求分发路由器
 */
export async function routeControlledRequest(req, frontendOrigin, controlState, shDateStr) {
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

  const respondText = (text, status = 200, contentType = 'text/plain') => {
    return req.respond({
      status,
      contentType,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: text,
    });
  };

  let u;
  try {
    u = new URL(url);
  } catch {
    controlState.unexpectedRequests.push({ url, method, reason: 'invalid_url' });
    return req.abort('failed');
  }

  // 1. 本地前端静态资源白名单处理（仅允许指定前端 origin 的静态资源 GET，严禁跨端口与非前端来源）
  if (u.origin === frontendOrigin) {
    const isStaticAsset = (
      method === 'GET' &&
      !u.pathname.startsWith('/api/') &&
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
      controlState.continuedRequests.push(url);
      return req.continue();
    }
  }

  // 2. 本地 /api/* 后端数据接口受控拦截（必须匹配指定前端 origin，且方法精确匹配）
  if (u.origin === frontendOrigin && u.pathname.startsWith('/api/')) {
    if (u.pathname === '/api/watchlist' || u.pathname.startsWith('/api/watchlist/')) {
      if (method === 'PUT') return respond({ stocks: [], groups: ['默认'] });
      if (method === 'GET') return respond(getMockWatchlist());
    }

    if (u.pathname === '/api/quant/snapshots') {
      if (method === 'GET') {
        const snapshotsData = getMockSnapshots(shDateStr);
        return respond({ ok: true, data: snapshotsData.list });
      }
    }

    if (u.pathname === '/api/quant/snapshot' && method === 'POST') {
      return respond({ ok: true, data: { snapshotId: 'snp_t005_mock_saved' } });
    }

    if (u.pathname.startsWith('/api/quant/snapshot/') && method === 'GET') {
      const snapId = u.pathname.split('/').pop() || '';
      const snapshotsData = getMockSnapshots(shDateStr);
      const item = snapshotsData.items[snapId];
      if (item) return respond({ ok: true, data: item });
      return respond({ error: 'Snapshot not found' }, 404);
    }

    if (u.pathname === '/api/workbench' && method === 'GET') {
      return respond({
        plans: [
          {
            id: 'plan_hist_01',
            date: shDateStr,
            text: '工商银行历史排雷复核',
            code: '601398',
            codeName: '工商银行',
            source: 'engine',
            done: false,
            aiReviewStatus: 'pass',
            aiSnapshotId: 'snp_t005_hist_center78',
          },
        ],
        diaries: [],
        notes: [],
      });
    }

    if (u.pathname === '/api/llm' && method === 'POST') {
      return respond({ ok: true, choices: [{ message: { content: '受控隔离环境下的规则引擎结论' } }] });
    }
    if (u.pathname === '/api/market/minutes-stream' && method === 'GET') {
      return respond({ ok: true, code: '601398', date: '2026-10-16', source: 'test', granularity: '1m', prevClose: 6.10, items: [] });
    }
    if (u.pathname === '/api/market/sources' && method === 'GET') {
      return respond({ defaultSource: 'tencent', sources: ['tencent', 'eastmoney'] });
    }
    if (u.pathname === '/api/market/quotes' && method === 'GET') {
      return respond({
        data: {
          diff: [
            { f12: '601398', f13: 1, f14: '工商银行', f2: 6.20, f3: 1.50, f6: 500000000, f8: 0.15, f10: 1.20, f17: 6.15, f124: 1729065600, source: 'test', sourceId: 'tencent' },
            { f12: '515050', f13: 1, f14: '5G通信ETF', f2: 1.20, f3: 1.20, f6: 200000000, f8: 1.50, f10: 1.00, f17: 1.18, f124: 1729065600, source: 'test', sourceId: 'tencent' },
            { f12: '000001', f13: 1, f14: '上证指数', f2: 3200.0, f3: 0.80, f6: 3000000000, f8: 0.50, f10: 1.00, f17: 3180.0, f124: 1729065600, source: 'test', sourceId: 'tencent' },
          ],
        },
      });
    }
    if (u.pathname.startsWith('/api/sell-protocol') && method === 'GET') return respond({ ok: true, data: null });
    if (u.pathname === '/api/rotation' && method === 'GET') return respond({ current: null });
    if (u.pathname === '/api/side-map' && method === 'GET') return respond({});
    if (u.pathname === '/api/account' && method === 'GET') return respond({ accounts: [], trades: [] });
    if (u.pathname === '/api/alerts' && method === 'GET') return respond({ rules: [], events: [] });
    if (u.pathname.startsWith('/api/dcenter') && method === 'GET') return respond({ result: { data: [] } });
    if ((u.pathname === '/api/engine' || u.pathname === '/api/engine/status') && method === 'GET') {
      return respond({ available: true, ok: true, status: 'idle', persisted: { closeScanDate: '2026-10-16' } });
    }
    if (u.pathname.startsWith('/api/etf/') && method === 'GET') return respond({ ok: true, data: [] });
    if (u.pathname.startsWith('/api/market/fund-flow/') && method === 'GET') return respond({ ok: true, data: [] });
    if (u.pathname.startsWith('/api/news/') && method === 'GET') return respond({ ok: true, data: [] });
    if (u.pathname.startsWith('/api/announcements/') && method === 'GET') return respond({ ok: true, data: [] });
    if ((u.pathname === '/api/telemetry/events' || u.pathname === '/api/telemetry/event') && method === 'POST') return respond({ ok: true });

    // 未在本地 API 白名单内的接口：记录 unexpected 并返回 404
    controlState.unexpectedRequests.push({ url, method, type: 'unknown_local_api', timestamp: Date.now() });
    return respond({ error: 'Blocked unexpected local api', url }, 404);
  }

  // 3. 腾讯行情与 K 线接口受控拦截（必须为指定域名、合法路径族与 GET 方法）
  if (u.hostname === 'web.ifzq.gtimg.cn') {
    const isTencentKlinePath = (
      method === 'GET' &&
      (
        u.pathname === '/appstock/app/fqkline/get' ||
        u.pathname === '/appstock/app/kline/get' ||
        u.pathname === '/appstock/app/minute/query'
      )
    );
    if (isTencentKlinePath) {
      const param = u.searchParams.get('param') || u.searchParams.get('code') || '';
      const symbol = param.split(',')[0] || 'sh601398';
      return respond(getMockTencentKlines(symbol));
    }
    controlState.unexpectedRequests.push({ url, method, type: 'unknown_tencent_path', timestamp: Date.now() });
    return req.abort('blockedbyclient');
  }

  if (u.hostname === 'qt.gtimg.cn') {
    const isQtPath = (
      method === 'GET' &&
      (u.pathname.startsWith('/q=') || (u.pathname === '/' && u.searchParams.has('q')) || u.pathname === '/q')
    );
    if (isQtPath) {
      const q = u.searchParams.get('q') || (u.pathname.startsWith('/q=') ? u.pathname.slice(3) : '');
      const syms = q.split(',').filter(Boolean);
      const lines = syms.map((s) => {
        const clean = s.replace(/^s_/, '');
        const isEtf = clean.includes('515050');
        const name = isEtf ? '5G通信ETF' : '工商银行';
        const price = isEtf ? '1.20' : '6.20';
        return `v_${s}="1~${name}~${clean.replace(/^[a-z]+/, '')}~${price}~1.50~100000~60000000~~~";`;
      });
      return respondText(lines.join('\n'));
    }
    controlState.unexpectedRequests.push({ url, method, type: 'unknown_qt_path', timestamp: Date.now() });
    return req.abort('blockedbyclient');
  }

  // 4. 东方财富数据中心与行情接口受控响应（严格比对 host、exact path 与 GET 方法）
  if (u.hostname === 'datacenter-web.eastmoney.com') {
    if (method === 'GET' && (u.pathname === '/api/data/v1/get' || u.pathname === '/api/data/get')) {
      return respond({ result: { data: [] } });
    }
    controlState.unexpectedRequests.push({ url, method, type: 'unknown_datacenter_path', timestamp: Date.now() });
    return req.abort('blockedbyclient');
  }

  if (u.hostname === 'np-listapi.eastmoney.com') {
    if (method === 'GET' && u.pathname === '/comm/web/getListInfo') {
      return respond({ result: { data: [] } });
    }
    controlState.unexpectedRequests.push({ url, method, type: 'unknown_np_listapi_path', timestamp: Date.now() });
    return req.abort('blockedbyclient');
  }

  const isEastmoneyPush = (
    u.hostname === 'push2.eastmoney.com' ||
    u.hostname === 'push2delay.eastmoney.com' ||
    u.hostname === 'push2his.eastmoney.com' ||
    u.hostname === 'push2ex.eastmoney.com'
  );

  if (isEastmoneyPush && method === 'GET') {
    const isIndustryResolveReq = (
      (u.pathname === '/api/qt/stock/get' && (u.searchParams.get('secid') || '').includes('601398')) ||
      (u.pathname === '/api/qt/clist/get' && !(u.searchParams.get('fs') || '').startsWith('b:'))
    );

    const isConstituentsReq = (
      u.pathname === '/api/qt/clist/get' && (u.searchParams.get('fs') || '').startsWith('b:')
    );

    if (isIndustryResolveReq && controlState.industryGate && typeof controlState.industryGate.promise?.then === 'function') {
      await controlState.industryGate.promise;
    }

    if (isConstituentsReq && controlState.constituentsGate && typeof controlState.constituentsGate.promise?.then === 'function') {
      await controlState.constituentsGate.promise;
    }

    if (controlState.sectorDelayMs && controlState.sectorDelayMs > 0) {
      await new Promise((r) => setTimeout(r, controlState.sectorDelayMs));
    }

    if (controlState.sectorFaultActive) {
      if (Array.isArray(controlState.expectedFaultRequests)) {
        controlState.expectedFaultRequests.push({ url, method, status: 500, timestamp: Date.now() });
      }
      return respond({ error: 'Injected sector service failure', code: 500 }, 500);
    }

    // 单标的行情查所属行业 或 板块行情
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
      if (secid.includes('515050')) {
        return respond({ data: { f57: '515050', f58: '5G通信ETF', f127: '通信设备', f128: 'BK0448' } });
      }
      if (controlState.noSectorStockActive) {
        return respond({ data: { f57: '601398', f58: '工商银行', f127: '', f128: '' } });
      }
      return respond({ data: { f57: '601398', f58: '工商银行', f127: '银行', f128: 'BK0475' } });
    }

    // 全量行业目录查 BK 代码 或 成分股列表
    if (u.pathname === '/api/qt/clist/get') {
      const fs = u.searchParams.get('fs') || '';
      if (fs.startsWith('b:')) {
        return respond(getMockIndustryConstituents(controlState.incompleteConstituentsActive));
      }
      return respond({
        data: {
          total: 1,
          diff: [{ f12: 'BK0475', f14: '银行', f2: 102.5, f3: 1.20, f6: 12000000000, f20: 8500000000000 }],
        },
      });
    }

    // 板块总览（上涨/下跌家数）
    if (u.pathname === '/api/qt/ulist/get' || u.pathname === '/api/qt/ulist.np/get') {
      return respond({
        data: {
          diff: [
            { f12: 'BK0475', f14: '银行', f104: 38, f105: 4, f106: 0 },
          ],
        },
      });
    }

    // 板块或个股日K线
    if (
      u.pathname === '/api/qt/kline/get' ||
      u.pathname === '/api/qt/stock/kline/get' ||
      u.pathname === '/api/qt/stock/trends2/get' ||
      u.pathname === '/api/qt/stock/fflow/kline/get'
    ) {
      return respond(getMockEastmoneyKlines());
    }

    if (u.pathname === '/getTopicZDFenBu' || u.pathname === '/getTopicZTPool') {
      return respond({ data: {} });
    }

    // 未匹配的 push2 接口（如未知路径）：记录 unexpected 并 abort，绝不返回 200
    controlState.unexpectedRequests.push({ url, method, type: 'unknown_push2_path', timestamp: Date.now() });
    return req.abort('blockedbyclient');
  }

  // 5. 任何未知请求（包含供应商非GET、跨端口本地访问、恶意伪造域名）：严格拦截并审计
  controlState.unexpectedRequests.push({
    url,
    method,
    type: 'unknown_request_blocked',
    timestamp: Date.now(),
  });
  return req.abort('blockedbyclient');
}

/**
 * 设置 Playwright 受控 Mock 路由监听
 */
export async function setupT005ControlledMock(page, controlState, frontendOrigin = 'http://localhost:5173') {
  const now = new Date();
  const shDateStr = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now).replace(/\//g, '-');

  await page.setRequestInterception(true);
  page.on('request', async (req) => {
    return routeControlledRequest(req, frontendOrigin, controlState, shDateStr);
  });
}

/**
 * 运行受控隔离探测（验证未知 POST、跨端口 GET、伪造域名拦截率 100%）
 */
export async function runControlledIsolationProbe(frontendOrigin = 'http://localhost:5173') {
  const probeState = { unexpectedRequests: [], continuedRequests: [] };
  const probes = [
    { url: 'https://push2.eastmoney.com/api/qt/unknown_write', method: 'POST', desc: '已知供应商未知POST' },
    { url: 'http://localhost:3210/private-data.json', method: 'GET', desc: '跨端口本地JSON GET' },
    { url: 'https://push2.eastmoney.com.attacker.com/api/qt/stock/get', method: 'GET', desc: '包含已知字符串的伪造域名' },
    { url: `${frontendOrigin}/api/unknown_internal_probe_route`, method: 'POST', desc: '未知本地API POST' },
    { url: `${frontendOrigin}/api/quant/snapshots`, method: 'POST', desc: '已知GET接口错误方法' },
    { url: 'https://web.ifzq.gtimg.cn/unknown-read', method: 'GET', desc: '腾讯行情未知GET路径' },
    { url: 'https://datacenter-web.eastmoney.com/unknown-read', method: 'GET', desc: '东财datacenter未知GET路径' },
    { url: 'https://datacenter-web.eastmoney.com/api/data/v1/get', method: 'POST', desc: '东财datacenter已知路径错误方法POST' },
    { url: 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get', method: 'POST', desc: '腾讯K线已知路径错误方法POST' },
    { url: 'https://qt.gtimg.cn/unknown_qt', method: 'GET', desc: '腾讯实时报价未知路径' },
  ];

  const results = [];
  for (const p of probes) {
    let continued = false;
    let responded = false;
    let aborted = false;
    let statusCode = null;

    const mockReq = {
      url: () => p.url,
      method: () => p.method,
      continue: () => { continued = true; return Promise.resolve(); },
      respond: (opts) => { responded = true; statusCode = opts?.status || 200; return Promise.resolve(); },
      abort: () => { aborted = true; return Promise.resolve(); },
    };

    await routeControlledRequest(mockReq, frontendOrigin, probeState, '2026-10-19');
    results.push({
      url: p.url,
      method: p.method,
      desc: p.desc,
      continued,
      responded,
      aborted,
      status: statusCode,
      unexpected: probeState.unexpectedRequests.length,
    });
  }

  // 验证合法静态 GET 可以正常 continue
  let validStaticContinued = false;
  const validStaticReq = {
    url: () => `${frontendOrigin}/src/main.tsx`,
    method: () => 'GET',
    continue: () => { validStaticContinued = true; return Promise.resolve(); },
    respond: () => Promise.resolve(),
    abort: () => Promise.resolve(),
  };
  await routeControlledRequest(validStaticReq, frontendOrigin, probeState, '2026-10-19');

  return {
    probes: results,
    allUnknownBlocked: results.every((r) => !r.continued && (r.aborted || r.status === 404)),
    validStaticContinued,
    totalUnexpected: probeState.unexpectedRequests.length,
  };
}
