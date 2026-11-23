/**
 * liveMinuteFetcher.mjs · 真实多源 1 分钟 OHLCV 抓取与解析模块（东财主源 + 腾讯备源）
 *
 * 职责：
 * 1. 按项目既有接口格式抓取东财 (push2his_klt1) 与腾讯 (ifzq_mkline_m1) 1 分钟真实 OHLCV；
 * 2. 遵循防 WAF 约束：附带浏览器 UA/Referer、8 秒请求超时、有限并发与指数退避重试；
 * 3. 严格区分盘中实时采集 (live_capture) 与盘后补抓恢复 (historical_recovery)，严禁伪造盘中 first_seen_at；
 * 4. 纯逻辑解析函数独立导出，便于 Vitest 无网隔离单测；单文件严格控制在 400 行以内。
 */

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
};

export const EASTMONEY_1M_CONTRACT = {
  sourceId: 'eastmoney_1m_ohlcv',
  provider: 'eastmoney',
  feed: 'push2his_klt1',
  granularity: '1m',
  shape: 'minute_bar',
  clockSemantics: 'shanghai_interval_end',
  volumeUnit: 'lots',
};

export const TENCENT_1M_CONTRACT = {
  sourceId: 'tencent_1m_ohlcv',
  provider: 'tencent',
  feed: 'ifzq_mkline_m1',
  granularity: '1m',
  shape: 'minute_bar',
  clockSemantics: 'shanghai_interval_end',
  volumeUnit: 'lots',
};

/**
 * 将交易所与六位代码映射为东财和腾讯请求标识
 */
export function buildProviderSecIds(code, exchange) {
  const cleanCode = String(code || '').trim();
  const ex = String(exchange || (cleanCode.startsWith('6') || cleanCode.startsWith('5') ? 'SH' : 'SZ')).toUpperCase();
  const emMarket = ex === 'SH' ? '1' : '0';
  const txPrefix = ex === 'SH' ? 'sh' : 'sz';
  return {
    emSecId: `${emMarket}.${cleanCode}`,
    txSecId: `${txPrefix}${cleanCode}`,
  };
}

/**
 * 按本机真实收到时间判定数据可知口径：
 * - 若收到时间晚于目标交易日 15:00:00+08:00，强制标为 historical_recovery，绝不伪造盘中首见；
 * - 若收到时间处于目标交易日收盘前，标为 live_capture。
 */
export function resolveAvailabilityBasis(tradeDate, receivedAtMs) {
  const closeMs = Date.parse(`${tradeDate}T15:00:00+08:00`);
  if (!Number.isFinite(closeMs) || receivedAtMs > closeMs) {
    return 'historical_recovery';
  }
  return 'live_capture';
}

/**
 * 解析东财 push2his klt=1 响应中的 1 分钟 OHLCV 序列并过滤到目标交易日
 */
export function parseEastmoney1mKlines(klines, tradeDate, receivedAtMs) {
  if (!Array.isArray(klines) || klines.length === 0) return [];
  const availabilityBasis = resolveAvailabilityBasis(tradeDate, receivedAtMs);
  const rows = [];

  for (const line of klines) {
    const parts = String(line || '').split(',');
    if (parts.length < 7) continue;
    const timeStr = parts[0].trim();
    if (!timeStr.startsWith(`${tradeDate} `)) continue;

    const endMs = Date.parse(`${timeStr.replace(/\s+/, 'T')}:00+08:00`);
    if (!Number.isFinite(endMs)) continue;

    const open = Number.parseFloat(parts[1]);
    const close = Number.parseFloat(parts[2]);
    const high = Number.parseFloat(parts[3]);
    const low = Number.parseFloat(parts[4]);
    const volumeLots = Number.parseFloat(parts[5]);
    const amount = Number.parseFloat(parts[6]);

    rows.push({
      tradeDate,
      intervalStart: endMs - 60000,
      intervalEnd: endMs,
      open,
      high,
      low,
      close,
      volumeRaw: Number.isFinite(volumeLots) ? volumeLots : 0,
      volumeUnit: 'lots',
      amount: Number.isFinite(amount) ? amount : null,
      firstSeenAt: receivedAtMs,
      availableAt: receivedAtMs,
      availabilityBasis,
    });
  }

  return rows;
}

/**
 * 解析腾讯 ifzq mkline m1 响应中的 1 分钟 OHLCV 序列并过滤到目标交易日
 */
export function parseTencent1mKlines(rawBars, tradeDate, receivedAtMs) {
  if (!Array.isArray(rawBars) || rawBars.length === 0) return [];
  const availabilityBasis = resolveAvailabilityBasis(tradeDate, receivedAtMs);
  const compactDate = tradeDate.replace(/-/g, '');
  const rows = [];

  for (const item of rawBars) {
    if (!Array.isArray(item) || item.length < 6) continue;
    const rawTime = String(item[0] || '').trim();
    if (!/^\d{12}$/.test(rawTime) || !rawTime.startsWith(compactDate)) continue;

    const hh = rawTime.slice(8, 10);
    const mm = rawTime.slice(10, 12);
    const endMs = Date.parse(`${tradeDate}T${hh}:${mm}:00+08:00`);
    if (!Number.isFinite(endMs)) continue;

    const open = Number.parseFloat(item[1]);
    const close = Number.parseFloat(item[2]);
    const high = Number.parseFloat(item[3]);
    const low = Number.parseFloat(item[4]);
    const volumeLots = Number.parseFloat(item[5]);

    rows.push({
      tradeDate,
      intervalStart: endMs - 60000,
      intervalEnd: endMs,
      open,
      high,
      low,
      close,
      volumeRaw: Number.isFinite(volumeLots) ? volumeLots : 0,
      volumeUnit: 'lots',
      amount: null,
      firstSeenAt: receivedAtMs,
      availableAt: receivedAtMs,
      availabilityBasis,
    });
  }

  return rows;
}

/**
 * 带超时的 JSON 请求封装
 */
async function fetchJsonWithTimeout(url, headers, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const requestAt = Date.now();
  try {
    const resp = await fetchImpl(url, { headers, signal: controller.signal });
    if (!resp.ok) {
      throw new Error(`HTTP_${resp.status}`);
    }
    const json = await resp.json();
    const receivedAt = Date.now();
    return { json, requestAt, receivedAt, latencyMs: Math.max(0, receivedAt - requestAt) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 抓取单只标的指定交易日的 1 分钟真实 OHLCV（东财主源，失败或空数据时自动降级腾讯备源）
 */
export async function fetchLive1mBarsForInstrument(inst, tradeDate, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl || fetch;
  const retries = options.retries ?? 1;
  const { emSecId, txSecId } = buildProviderSecIds(inst.code, inst.exchange);
  const errors = [];

  // 1. 优先尝试东财 push2his 1 分钟 K 线（返回完整 240 根含成交额）
  const emUrl = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${emSecId}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58&klt=1&fqt=0&end=20500101&lmt=320`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchJsonWithTimeout(
        emUrl,
        { ...DEFAULT_HEADERS, Referer: 'https://quote.eastmoney.com/' },
        timeoutMs,
        fetchImpl,
      );
      const rows = parseEastmoney1mKlines(res.json?.data?.klines, tradeDate, res.receivedAt);
      if (rows.length > 0) {
        return {
          ok: true,
          sourceContract: EASTMONEY_1M_CONTRACT,
          endpoint: 'eastmoney_klt1_live',
          paramsHash: `eastmoney_${inst.code}_${tradeDate}_1m_live`,
          requestAt: res.requestAt,
          receivedAt: res.receivedAt,
          latencyMs: res.latencyMs,
          availabilityBasis: resolveAvailabilityBasis(tradeDate, res.receivedAt),
          rows,
          fallbackUsed: false,
          errors,
        };
      }
      errors.push(`eastmoney_empty_for_${tradeDate}`);
      break;
    } catch (err) {
      errors.push(`eastmoney_attempt_${attempt + 1}:${err.message}`);
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
  }

  // 2. 主源失败或无当日数据时自动降级至腾讯 ifzq 1 分钟 K 线
  const txUrl = `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${txSecId},m1,,320`;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchJsonWithTimeout(
        txUrl,
        { ...DEFAULT_HEADERS, Referer: 'https://gu.qq.com/' },
        timeoutMs,
        fetchImpl,
      );
      const rows = parseTencent1mKlines(res.json?.data?.[txSecId]?.m1, tradeDate, res.receivedAt);
      if (rows.length > 0) {
        return {
          ok: true,
          sourceContract: TENCENT_1M_CONTRACT,
          endpoint: 'tencent_mkline_m1_live',
          paramsHash: `tencent_${inst.code}_${tradeDate}_1m_live`,
          requestAt: res.requestAt,
          receivedAt: res.receivedAt,
          latencyMs: res.latencyMs,
          availabilityBasis: resolveAvailabilityBasis(tradeDate, res.receivedAt),
          rows,
          fallbackUsed: true,
          errors,
        };
      }
      errors.push(`tencent_empty_for_${tradeDate}`);
      break;
    } catch (err) {
      errors.push(`tencent_attempt_${attempt + 1}:${err.message}`);
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
  }

  return {
    ok: false,
    reason: errors.join('|') || 'all_sources_empty',
    rows: [],
    errors,
  };
}

/**
 * 受控并发批量执行器（保护源接口配额，避免瞬间并发触发防 WAF 封禁）
 */
export async function runWithConcurrency(items, concurrency, workerFn, delayMs = 60) {
  const limit = Math.max(1, Math.min(Number(concurrency) || 3, 8));
  const results = new Array(items.length);
  let cursor = 0;

  async function nextWorker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await workerFn(items[idx], idx);
      if (delayMs > 0 && cursor < items.length) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => nextWorker());
  await Promise.all(workers);
  return results;
}
