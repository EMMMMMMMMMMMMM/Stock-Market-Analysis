/**
 * 节点 T004 浏览器验收受控 Mock 数据与请求拦截模块
 * 职责：
 * 1. 拦截所有向外部源与本地后端的网络请求，提供确定性隔离数据，杜绝外部网络与生产后端干扰；
 * 2. 避免自选股分组包含内置'全部'导致前端 key 重复警告；
 * 3. 记录所有写请求以验证历史快照不可变性；
 * 4. 支持受控 503 故障注入与慢延迟模拟；
 * 5. 拦截并处理 favicon 等静态资源，防止出现 404 控制台报错。
 */

export function setupControlledMockInterception(page, controlState) {
  page.on('response', (res) => {
    if (res.status() === 404) {
      console.warn('  [404 捕获追踪] URL:', res.url());
    }
  });

  return page.setRequestInterception(true).then(() => {
    page.on('request', async (req) => {
      const url = req.url();
      const method = req.method();

      // 记录可能修改数据的写操作请求 (POST / PUT / DELETE)
      if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) {
        controlState.writeRequests.push({
          method,
          url,
          postData: req.postData(),
          timestamp: Date.now(),
        });
      }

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

      const u = new URL(url);

      // 拦截 favicon 等防止 404
      if (u.pathname === '/favicon.ico') {
        return req.respond({ status: 200, contentType: 'image/x-icon', body: '' });
      }

      // 1. 本地 /api/* 后端数据接口拦截（仅拦截发往本地后端的 /api/*，严禁误拦截 Vite 的 /src/api/* 源码模块！）
      if (u.hostname === 'localhost' && u.pathname.startsWith('/api/')) {
        // 自选股接口：仅返回业务分组 '默认'，杜绝重复产生 '全部' key 警告
        if (u.pathname === '/api/watchlist' || u.pathname.startsWith('/api/watchlist/')) {
          if (method === 'PUT') {
            return respond({ stocks: [], groups: ['默认'] });
          }
          return respond({
            stocks: [
              {
                code: '601398',
                name: '工商银行',
                price: 6.20,
                changePct: 1.50,
                volumeRatio: 1.20,
                turnover: 0.15,
                group: '默认',
                signal: null,
              },
            ],
            groups: ['默认'],
          });
        }

        if (url.includes('/api/market/quotes')) {
          return respond({
            data: {
              diff: [
                {
                  f12: '601398',
                  f13: 1,
                  f14: '工商银行',
                  f2: 6.20,
                  f3: 1.50,
                  f6: 500000000,
                  f8: 0.15,
                  f10: 1.20,
                  f17: 6.15,
                  f124: 1729065600,
                  source: 'test',
                  sourceId: 'tencent',
                },
                {
                  f12: '515050',
                  f13: 1,
                  f14: '5G通信ETF',
                  f2: 1.20,
                  f3: 1.20,
                  f6: 200000000,
                  f8: 1.50,
                  f10: 1.00,
                  f17: 1.18,
                  f124: 1729065600,
                  source: 'test',
                  sourceId: 'tencent',
                },
                {
                  f12: '510300',
                  f13: 1,
                  f14: '300ETF',
                  f2: 4.00,
                  f3: 0.80,
                  f6: 800000000,
                  f8: 0.50,
                  f10: 1.10,
                  f17: 3.98,
                  f124: 1729065600,
                  source: 'test',
                  sourceId: 'tencent',
                },
              ],
            },
          });
        }

        if (url.includes('/api/quant/chain/stock/')) {
          return respond({
            data: {
              status: 'available',
              chainId: 'chain_bank_01',
              chainName: '银行产业链',
              nodeName: '工商银行',
              peerStockCodes: ['600036', '601288'],
            },
          });
        }

        if (url.includes('/api/quant/chain/')) {
          return respond({
            data: {
              status: 'available',
              chainName: '银行产业链',
              subChains: [{ chainId: 'sub_01', chainName: '商业银行赛道' }],
              nodes: [
                { nodeId: 'n1', nodeName: '银行', tier: 'upstream', stockCodes: ['601398'] },
                { nodeId: 'n2', nodeName: '资金吸收', tier: 'midstream', stockCodes: ['601398'] },
                { nodeId: 'n3', nodeName: '金融服务', tier: 'downstream', stockCodes: ['601398'] },
              ],
            },
          });
        }

        if (url.includes('/api/quant/snapshot')) {
          return respond({ ok: true, snapshotId: 'snp_test_saved' });
        }

        if (url.includes('/api/llm')) {
          return respond({
            ok: true,
            choices: [{ message: { content: '技术面平稳，板块处于观察区间。' } }],
          });
        }

        if (url.includes('/api/market/minutes-stream')) {
          return respond({
            ok: true,
            code: '601398',
            date: '2026-10-16',
            source: 'test',
            granularity: '1m',
            cacheHit: false,
            prevClose: 6.10,
            items: [],
            retryable: false,
          });
        }

        if (url.includes('/api/market/sources')) {
          return respond({ defaultSource: 'tencent', sources: ['tencent', 'eastmoney'] });
        }

        if (url.includes('/api/rotation')) {
          return respond({ current: null });
        }

        if (url.includes('/api/side-map')) {
          return respond({});
        }

        if (url.includes('/api/workbench')) {
          return respond({ plans: [], diaries: [], notes: [] });
        }

        if (url.includes('/api/account')) {
          return respond({ accounts: [], trades: [] });
        }

        if (url.includes('/api/alerts')) {
          return respond({ rules: [], events: [] });
        }

        // 默认 /api/* 安全响应 200，杜绝漏到未启动的 3210
        return respond({ ok: true, data: [] });
      }

      // 2. 腾讯行情与 K 线接口受控响应
      if (url.includes('web.ifzq.gtimg.cn') || url.includes('fqkline/get')) {
        const param = u.searchParams.get('param') || '';
        const symbol = param.split(',')[0] || 'sh601398';
        const nameMap = { sh601398: '工商银行', sh515050: '5G通信ETF', sh510300: '300ETF' };
        const sName = nameMap[symbol] || '测试标的';
        return respond({
          code: 0,
          msg: '',
          data: {
            [symbol]: {
              day: [
                ['2026-10-10', '6.10', '6.20', '6.25', '6.05', '1000000'],
                ['2026-10-13', '6.20', '6.25', '6.30', '6.18', '1200000'],
                ['2026-10-14', '6.25', '6.20', '6.28', '6.15', '1100000'],
                ['2026-10-15', '6.20', '6.30', '6.35', '6.18', '1500000'],
                ['2026-10-16', '6.30', '6.35', '6.40', '6.25', '1400000'],
              ],
              qfqday: [
                ['2026-10-10', '6.10', '6.20', '6.25', '6.05', '1000000'],
                ['2026-10-13', '6.20', '6.25', '6.30', '6.18', '1200000'],
                ['2026-10-14', '6.25', '6.20', '6.28', '6.15', '1100000'],
                ['2026-10-15', '6.20', '6.30', '6.35', '6.18', '1500000'],
                ['2026-10-16', '6.30', '6.35', '6.40', '6.25', '1400000'],
              ],
              qt: { [symbol]: ['', sName, symbol.replace(/^[a-z]+/, ''), '6.35', '6.30', '6.30', '1400000'] },
            },
          },
        });
      }

      if (url.includes('/minute/query')) {
        const sym = u.searchParams.get('code') || 'sh601398';
        const nameMap = { sh601398: '工商银行', sh515050: '5G通信ETF', sh510300: '300ETF' };
        const sName = nameMap[sym] || '测试标的';
        return respond({
          code: 0,
          msg: '',
          data: {
            [sym]: {
              data: {
                date: '20261016',
                data: ['0930 6.20 1000 6200000', '0931 6.22 2000 12400000'],
              },
              qt: {
                [sym]: ['', sName, sym.replace(/^[a-z]+/, ''), '6.20', '6.10', '6.15', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '20261016150000'],
              },
            },
          },
        });
      }

      if (url.includes('qt.gtimg.cn')) {
        return req.respond({
          status: 200,
          contentType: 'text/plain',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: 'v_sh601398="1~工商银行~601398~6.20~6.10~6.15~1000000~500000~500000~6.20~100~6.19~200~6.18~300~6.17~400~6.16~500~6.21~100~6.22~200~6.23~300~6.24~400~6.25~500~15:00:00/6.20/1000/M/620000/1234~20261016150000~1.50~0.10~6.25~6.05~6.20/1000000/620000000~1000000~62000~0.15~12.5~20.0~6.25~6.05~3.28~20000.00~20000.00~1.20~6.71~5.49~1.20~";',
        });
      }

      // 3. 东方财富行情与板块接口受控响应
      if (
        url.includes('push2.eastmoney.com') ||
        url.includes('push2delay.eastmoney.com') ||
        url.includes('eastmoney.com/api/qt/')
      ) {
        if (controlState.simulateFault) {
          if (controlState.faultDelayMs) {
            await new Promise((r) => setTimeout(r, controlState.faultDelayMs));
          }
          return respond({ message: '模拟受控服务故障 503' }, 503);
        }

        // 批量行情 (ulist)
        if (u.pathname.includes('/ulist.np/get')) {
          return respond({
            data: {
              diff: [
                { f12: 'BK0475', f14: '银行', f3: 1.35, f104: 38, f105: 3 },
                { f12: 'BK0800', f14: '通信设备', f3: 2.15, f104: 25, f105: 5 },
                { f12: 'BK0900', f14: '5G概念', f3: 1.88, f104: 40, f105: 12 },
                { f12: '601398', f14: '工商银行', f2: 6.2, f3: 1.5, f6: 500000000, f20: 2000000000000 },
              ],
            },
          });
        }

        // 目录或成分股列表 (clist)
        if (u.pathname.includes('/clist/get')) {
          const fsParam = u.searchParams.get('fs') || '';
          if (fsParam.startsWith('b:')) {
            // 板块成分股 (包含必要字段 f2, f3, f6, f12, f14, f20)
            return respond({
              data: {
                total: 3,
                diff: [
                  { f12: '601398', f14: '工商银行', f2: 6.2, f3: 1.5, f6: 500000000, f20: 2000000000000 },
                  { f12: '600036', f14: '招商银行', f2: 38.5, f3: -0.8, f6: 300000000, f20: 1000000000000 },
                  { f12: '601288', f14: '农业银行', f2: 4.8, f3: 0.5, f6: 400000000, f20: 1500000000000 },
                ],
              },
            });
          }
          // 板块全量目录
          return respond({
            data: {
              total: 4,
              diff: [
                { f12: 'BK0475', f14: '银行', f3: 1.35, f104: 38, f105: 3 },
                { f12: 'BK0800', f14: '通信设备', f3: 2.15, f104: 25, f105: 5 },
                { f12: 'BK0900', f14: '5G概念', f3: 1.88, f104: 40, f105: 12 },
                { f12: 'BK0473', f14: '中字头', f3: 1.10, f104: 50, f105: 8 },
              ],
            },
          });
        }

        // 单标的或板块行情 (stock/get)
        if (u.pathname.includes('/stock/get')) {
          const secid = u.searchParams.get('secid') || '';
          if (secid.includes('BK0475') || secid.startsWith('90.BK')) {
            return respond({
              data: {
                f57: 'BK0475',
                f58: '银行',
                f12: 'BK0475',
                f14: '银行',
                f3: 1.35,
                f104: 38,
                f105: 3,
              },
            });
          }
          if (secid.includes('601398')) {
            return respond({
              data: {
                f58: '工商银行',
                f127: '银行',
                f128: '北京',
                f129: '中字头,银行',
                f3: 150,
                f2: 620,
              },
            });
          }
          if (secid.includes('515050')) {
            return respond({
              data: {
                f58: '5G通信ETF',
                f127: '',
                f128: '上海',
                f129: '5G概念,通信设备',
                f3: 120,
                f2: 1200,
              },
            });
          }
          if (secid.includes('510300')) {
            return respond({
              data: {
                f58: '300ETF',
                f127: '',
                f128: '上海',
                f129: '',
                f3: 80,
                f2: 4000,
              },
            });
          }
          return respond({
            data: {
              f58: '测试标的',
              f127: '银行',
              f128: '北京',
              f129: '银行',
              f3: 100,
              f2: 1000,
            },
          });
        }

        return respond({ data: {} });
      }

      req.continue();
    });
  });
}
