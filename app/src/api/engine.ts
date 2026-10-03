/**
 * 服务端常驻引擎接口（P3-1d）
 * 状态轮询 + 手动触发扫描（测试用），本地数据服务 3210 未启动时抛错由调用方降级
 */

/** 引擎运行状态（GET /api/engine/status；引擎未加载时 available=false） */
export interface EngineStatus {
  available: boolean;
  reason?: string;
  node?: string;
  started?: boolean;
  tradingDay?: boolean;
  marketOpen?: boolean;
  lastScan?: { intraday: string | null; close: string | null; report: string | null };
  stats?: {
    intradayScans: number;
    closeScans: number;
    reports: number;
    events: number;
    quoteFails: number;
    klineFails: number;
  };
  pushedToday?: number;
  lastError?: string | null;
  schedule?: { intradayIntervalSec: number; closeAt: string; reportAt: string };
  lastMinutesAudit?: {
    date?: string;
    checked?: number;
    ok?: boolean;
    repaired?: boolean;
    issues?: Array<{ code: string; issue: string }>;
  };
  persisted?: {
    closeScanDate?: string | null;
    lastMinutesDate?: string | null;
    lastMinutesAuditDate?: string | null;
    lastMinutesAuditOk?: boolean | null;
    lastSellProtoDate?: string | null;
  };
}

async function jsonOf<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = await res.json();
      if (j?.error) msg = String(j.error);
    } catch { /* 非 JSON 错误体保留状态码 */ }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

/** 查询引擎运行状态 */
export async function fetchEngineStatus(signal?: AbortSignal): Promise<EngineStatus> {
  return jsonOf<EngineStatus>(await fetch('/api/engine/status', { signal }));
}

/** 手动触发引擎扫描（intraday 盘中 / close 收盘 / report 日报 / backfill 5分钟回补 / audit 分钟巡检 / sellproto 卖出协议 / all 全部） */
export async function engineScan(
  type: 'intraday' | 'close' | 'report' | 'all' | 'backfill' | 'audit' | 'sellproto' | 'minutes',
): Promise<Record<string, unknown>> {
  return jsonOf<Record<string, unknown>>(await fetch('/api/engine/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type }),
  }));
}

/** 卖出协议观察窗条目（异动观察窗注记用，仅取窗口判定所需字段） */
export interface SellProtocolStock {
  code: string;
  daysSince: number;   // 信号日至今交易日数
  windowDays: number;  // 观察窗长
}

/** 卖出协议视图（引擎每日 15:12 落盘 data/sell_protocol.json；未生成/服务未启动时 available=false） */
export async function fetchSellProtocol(): Promise<{ available?: boolean; stocks?: SellProtocolStock[] }> {
  return jsonOf(await fetch('/api/sell-protocol'));
}

/** ISO 时间 → "MM-DD HH:mm"（本地时区） */
export function fmtScanTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
