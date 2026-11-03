/**
 * T002 刷新受控网络拦截与全量审计
 * 拦截所有发往外部与后端的请求，提供显式受控 mock 数据，全量审计异常。
 * 遵循 T001～T004 规则：绝不打入生产后端，网络层支持请求挂起、延迟释放与异常注入。
 */
import { quoteRows } from './questions-data.mjs';

export async function isolateRefreshNetwork(page, origin) {
  const requests = [];
  const unexpected = [];
  const savedSnapshots = [];
  let nextEngineStatus = { persisted: { closeScanDate: '2026-09-30' } };
  let nextDailyBarsResponse = quoteRows;
  let forceEngineFailure = false;
  let forceDailyFailure = false;

  // 请求挂起队列：用于真实端到端测试在途竞争、乱序与换股
  let suspendedDailyQueue = [];
  let isDailySuspended = false;
  let dailyReqIdCounter = 0;
  const injectedErrorUrls = [];

  await page.setRequestInterception(true);

  page.on('request', async (request) => {
    const url = new URL(request.url());
    if (url.protocol === 'data:' || url.protocol === 'blob:') {
      return request.continue();
    }
    const type = request.resourceType();
    if (
      url.origin === origin &&
      ['document', 'script', 'stylesheet', 'font', 'image', 'other'].includes(type) &&
      !url.pathname.startsWith('/api/')
    ) {
      if (url.pathname === '/favicon.ico') return request.respond({ status: 204 });
      return request.continue();
    }

    requests.push({ path: url.pathname, method: request.method(), url: request.url() });

    const json = (body, status = 200) =>
      request.respond({
        status,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify(body),
      });

    // 1. 服务端扫描状态接口
    if (url.origin === origin && url.pathname.includes('/api/engine/status')) {
      if (forceEngineFailure) {
        injectedErrorUrls.push(request.url());
        return json({ error: '网络故障：引擎状态不可达' }, 500);
      }
      return json(nextEngineStatus);
    }

    // 2. 日 K 行情接口（东财 / 腾讯备源）
    if (
      (url.origin === origin || url.hostname === 'web.ifzq.gtimg.cn') &&
      (url.pathname === '/appstock/app/fqkline/get' || url.pathname.includes('/api/market/kline'))
    ) {
      if (forceDailyFailure) {
        injectedErrorUrls.push(request.url());
        return json({ error: '网络故障：日K行情不可达' }, 500);
      }
      const [symbol, period] = (url.searchParams.get('param') || '').split(',');
      const kKey = `qfq${period || 'day'}`;
      const sym = symbol || 'sh600519';

      const thisReqId = ++dailyReqIdCounter;
      const responder = (barsToRespond = nextDailyBarsResponse, isErr = false, status = 200) => {
        if (isErr || status >= 400) {
          injectedErrorUrls.push(request.url());
          return json({ error: '网络故障：日K行情不可达' }, status >= 400 ? status : 500);
        }
        return json({
          data: {
            [sym]: {
              [kKey]: barsToRespond,
            },
          },
        });
      };

      if (isDailySuspended) {
        suspendedDailyQueue.push({ id: thisReqId, symbol: sym, url: request.url(), responder });
        return;
      }

      return responder(nextDailyBarsResponse);
    }

    // 3. 东方财富外部公开行情接口受控 mock
    if (url.hostname.includes('eastmoney.com')) {
      if (url.pathname.includes('/api/qt/stock/get')) {
        return json({
          data: {
            f57: 'BK0475',
            f58: '白酒',
            f43: 1800,
            f170: 1.25,
            f84: 100000000000,
            f85: 2000000000000,
            f47: 500000,
            f48: 1000000000,
          },
        });
      }
      if (url.pathname.includes('/api/qt/stock/kline/get')) {
        return json({
          data: {
            code: 'BK0475',
            name: '白酒',
            klines: quoteRows.map((r) => r.join(',')),
          },
        });
      }
      if (url.pathname.includes('/api/qt/clist/get')) {
        return json({
          data: {
            total: 3,
            diff: [
              { f12: '600519', f14: '贵州茅台', f2: 1650, f3: 1.2, f6: 5000000000, f20: 2000000000000 },
              { f12: '000858', f14: '五粮液', f2: 140, f3: 0.8, f6: 3000000000, f20: 600000000000 },
              { f12: '000568', f14: '泸州老窖', f2: 120, f3: -0.5, f6: 1500000000, f20: 200000000000 },
            ],
          },
        });
      }
      if (url.pathname.includes('/api/qt/ulist')) {
        return json({
          data: {
            diff: [
              { f12: 'BK0475', f14: '白酒', f3: 1.25, f104: 18, f105: 2 },
            ],
          },
        });
      }
    }

    // 4. 腾讯行情接口
    if (url.hostname.includes('qt.gtimg.cn')) {
      return request.respond({
        status: 200,
        contentType: 'text/plain',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: 'v_sh600519="1~贵州茅台~600519~1650.00~1640.00~1645.00~100000~50000~50000~1650.00~100~1649.00~200~1648.00~300~1647.00~400~1646.00~500~1651.00~100~1652.00~200~1653.00~300~1654.00~400~1655.00~500~15:00:00/1650.00/1000/M/1650000/1234~20260930150000~1.25~20.00~1660.00~1635.00~1650.00/100000/165000000~100000~16500~0.85~15.5~20.0~1660.00~1635.00~1.52~20000.00~20000.00~1.20~6.71~5.49~1.20~";',
      });
    }

    // 5. 快照保存接口（受控拦截，绝不写入生产 SQLite）
    if (url.origin === origin && url.pathname === '/api/quant/snapshot' && request.method() === 'POST') {
      const payload = JSON.parse(request.postData() || '{}');
      savedSnapshots.push(payload);
      return json({ ok: true, snapshotId: payload.snapshotId || `mock_snp_${savedSnapshots.length}` });
    }

    // 6. 其他只读查询接口受控兜底
    if (url.origin === origin && url.pathname.includes('/api/quant/snapshots')) {
      return json([]);
    }
    if (url.origin === origin && url.pathname.includes('/api/market/board/overview')) {
      return json(null);
    }
    if (url.origin === origin && url.pathname.includes('/api/market/sector/daily')) {
      return json([]);
    }
    if (url.origin === origin && url.pathname.includes('/api/market-panels/sector-constituents')) {
      return json(null);
    }

    // 未知请求一律拦截并记录
    unexpected.push({ path: url.pathname, method: request.method(), origin: url.origin });
    return json({ error: '未声明的隔离请求，全量审计拒绝' }, 403);
  });

  return {
    requests,
    unexpected,
    savedSnapshots,
    setEngineStatus(st) {
      nextEngineStatus = st;
    },
    setDailyBarsResponse(bars) {
      nextDailyBarsResponse = bars;
    },
    setForceEngineFailure(val) {
      forceEngineFailure = val;
    },
    setForceDailyFailure(val) {
      forceDailyFailure = val;
    },
    suspendDailyRequests() {
      isDailySuspended = true;
    },
    releaseDailyRequests(barsOverride, isErr = false, status = 200) {
      isDailySuspended = false;
      const currentQueue = suspendedDailyQueue;
      suspendedDailyQueue = [];
      for (const item of currentQueue) {
        item.responder(barsOverride !== undefined ? barsOverride : nextDailyBarsResponse, isErr, status);
      }
    },
    releaseDailyRequestsBySymbol(symbol, barsOverride, isErr = false, status = 200) {
      const matchIndex = suspendedDailyQueue.findIndex((item) => item.symbol.includes(symbol));
      if (matchIndex === -1) return false;
      const [item] = suspendedDailyQueue.splice(matchIndex, 1);
      item.responder(barsOverride !== undefined ? barsOverride : nextDailyBarsResponse, isErr, status);
      return true;
    },
    releaseDailyRequestById(id, barsOverride, isErr = false, status = 200) {
      const matchIndex = suspendedDailyQueue.findIndex((item) => item.id === id);
      if (matchIndex === -1) return false;
      const [item] = suspendedDailyQueue.splice(matchIndex, 1);
      item.responder(barsOverride !== undefined ? barsOverride : nextDailyBarsResponse, isErr, status);
      return true;
    },
    getSuspendedCount() {
      return suspendedDailyQueue.length;
    },
    getSuspendedRequests() {
      return suspendedDailyQueue.map((q) => ({ id: q.id, symbol: q.symbol, url: q.url }));
    },
    getInjectedErrorUrls() {
      return [...injectedErrorUrls];
    },
  };
}
