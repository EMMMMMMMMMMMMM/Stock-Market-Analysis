/**
 * 交易工作台数据层（P1-4）
 * - 待办日历（财报披露/限售解禁/分红除权）：东财数据中心 datacenter-web
 *   （响应带 ACAO: * 浏览器可直连，直连失败降级本地 server /api/dcenter 代理）
 * - 工作台数据（今日计划/交易日记/个股笔记）：本地服务 /api/workbench 持久化
 */
import { getJSON } from './market';
import type { ExecMissReason, ExecPlanStatus, ExecSignalScope } from '../core/executionLedger';

/** 今日计划项（盘前清单第四步，服务端持久化） */
export interface PlanItem {
  id: string;
  text: string;            // 计划内容
  code?: string;           // 关联股票代码（可选）
  codeName?: string;       // 关联股票名称
  done: boolean;           // 是否完成
  date: string;            // 归属日期 YYYY-MM-DD（只展示当日计划）
  createdAt: string;
  source?: 'manual' | 'engine';         // 来源：手写 vs 服务端引擎自动生成（P3-3）
  signalType?: 'B' | 'S' | 'T-buy' | 'T-sell'; // 引擎计划附带的信号类型
  // —— P2 执行偏差台账（2026-09-10，可选字段旧数据零影响）——
  signalDate?: string;      // 信号K线归属日（周K=信号周收盘日/协议日K=信号日；区别于计划创建日 date）
  sigClose?: number;         // 信号K线收盘价（引擎写入，非绘图标注价）
  execDate?: string;         // 预期执行日（交易日历口径，引擎写入）
  execOpen?: number;         // 执行日开盘价快照（执行日当天行情首次可见时锁定）
  planPrice?: number;        // 计划/挂单价（手填；留空以执行日开盘价为基准）
  planQty?: number;          // 计划数量（手填；留空不计算完成度）
  execStatus?: ExecPlanStatus;       // 人工确认状态（filled/partial 由台账派生）
  missReason?: ExecMissReason | null;  // 未成交原因；null=撤销落定时显式清除（JSON 传输丢 undefined，清字段必须传 null）
  signalScope?: ExecSignalScope;     // 计划来源细分（周K B/S · 协议日K S · 止损 S）
  // —— AI 诊断与排雷闭环（2026-09-21 观察层隔离引用字段）——
  aiSnapshotId?: string;                                   // 关联 SQLite 不可变快照 ID
  aiReviewStatus?: 'green' | 'yellow' | 'red' | 'unknown'; // 诊断状态（green=未见明确异常，yellow=需人工复核，red=重大排雷风险，unknown=状态未知）
  aiReviewedAt?: string;                                   // 诊断生成时间戳
  aiDataQuality?: 'complete' | 'partial' | 'unavailable';  // 数据完整度
  // —— AI 人工复核与执行纪律闭环（2026-09-23 观察层隔离引用字段）——
  riskReviewedAt?: string;                                 // 人工复核时间戳
  riskReviewDecision?: 'execute' | 'watch' | 'manual-skip'; // 人工复核决策：照常执行 / 观察执行 / 人工跳过
  riskReviewNote?: string;                                 // 人工复核备注或跳过原因
  riskReviewSnapshotId?: string;                           // 人工复核锁定的不可变快照 ID（必须与 aiSnapshotId 一致方有效）
}

/** 交易日记情绪标记 */
export type DiaryMood = 'calm' | 'confident' | 'hesitant' | 'anxious' | 'excited' | 'regretful';

/** 交易日记条目（服务端按日期+来源 upsert） */
export interface DiaryEntry {
  id: string;
  date: string;            // YYYY-MM-DD
  mood: DiaryMood;         // 情绪标记
  pnlAttribution: string;  // 盈亏归因
  review: string;          // 复盘笔记
  createdAt: string;
  source?: 'manual' | 'auto'; // 来源：手写 vs 引擎盘后自动日报（P3-4）
}

/** 个股笔记（按代码 upsert，买入逻辑/目标价/卖出条件） */
export interface StockNote {
  code: string;
  name: string;
  buyLogic: string;        // 买入逻辑
  targetPrice?: number;    // 目标价
  sellCondition: string;   // 卖出条件
  updatedAt: string;
}

/** 待办日历事件类型 */
export type CalendarKind = 'earnings' | 'lifts' | 'dividends';

/** 待办日历事件（三类统一结构） */
export interface CalendarItem {
  kind: CalendarKind;
  code: string;
  name: string;
  date: string;   // YYYY-MM-DD
  detail: string; // 事件描述
}

/** 东财数据中心响应（result 为 null 表示无数据，非错误） */
interface DcResp {
  result?: { data?: Record<string, unknown>[] } | null;
}

/** datacenter-web 查询参数（直连与本地代理共用一套组装） */
function dcQuery(reportName: string, columns: string, filter: string, sortColumns: string): string {
  const qs = new URLSearchParams({
    reportName, columns, filter, sortColumns,
    sortTypes: '1', pageSize: '200', pageNumber: '1',
    source: 'WEB', client: 'WEB',
  });
  return qs.toString();
}

/**
 * 请求东财数据中心：先浏览器直连（ACAO: *），失败降级本地服务 /api/dcenter 代理
 * result 为 null（无数据）时返回空数组，网络两层都失败抛错
 */
async function dcGet(query: string): Promise<Record<string, unknown>[]> {
  const url = `https://datacenter-web.eastmoney.com/api/data/v1/get?${query}`;
  let j: DcResp;
  try {
    j = await getJSON<DcResp>(url, { referrerPolicy: 'no-referrer' });
  } catch {
    j = await getJSON<DcResp>(`/api/dcenter?${query}`);
  }
  const rows = j.result?.data;
  return Array.isArray(rows) ? rows : [];
}

/** 日期字符串 YYYY-MM-DD（东财返回 "YYYY-MM-DD 00:00:00"，取前 10 位） */
const ymd = (v: unknown) => String(v ?? '').slice(0, 10);

/** 当天日期 YYYY-MM-DD */
export function todayStr(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 代码集合转东财 in 过滤片段：(SECURITY_CODE in ("600519","000001")) */
const codesIn = (codes: string[]) => `(SECURITY_CODE in (${codes.map((c) => `"${c}"`).join(',')}))`;

/**
 * 拉取财报预约披露（未来已约未披露）
 * detail 如「2026年 半年报披露」
 */
export async function fetchEarnings(codes: string[]): Promise<CalendarItem[]> {
  if (codes.length === 0) return [];
  const query = dcQuery(
    'RPT_PUBLIC_BS_APPOIN',
    'SECURITY_CODE,SECURITY_NAME_ABBR,REPORT_TYPE_NAME,APPOINT_PUBLISH_DATE',
    `${codesIn(codes)}(APPOINT_PUBLISH_DATE>='${todayStr()}')(IS_PUBLISH="0")`,
    'APPOINT_PUBLISH_DATE',
  );
  const rows = await dcGet(query);
  return rows.map((r) => ({
    kind: 'earnings' as const,
    code: String(r.SECURITY_CODE ?? ''),
    name: String(r.SECURITY_NAME_ABBR ?? ''),
    date: ymd(r.APPOINT_PUBLISH_DATE),
    detail: `${String(r.REPORT_TYPE_NAME ?? '定期报告')}披露`,
  })).filter((x) => x.code && x.date);
}

/**
 * 拉取限售解禁（今日及以后）
 * detail 如「解禁 1692.9 万元 · 占总股本 0.43% · 股权激励限售股份」
 */
export async function fetchLifts(codes: string[]): Promise<CalendarItem[]> {
  if (codes.length === 0) return [];
  const query = dcQuery(
    'RPT_LIFT_STAGE',
    'SECURITY_CODE,SECURITY_NAME_ABBR,FREE_DATE,LIFT_MARKET_CAP,TOTAL_RATIO,FREE_SHARES_TYPE',
    `${codesIn(codes)}(FREE_DATE>='${todayStr()}')`,
    'FREE_DATE',
  );
  const rows = await dcGet(query);
  return rows.map((r) => {
    const cap = typeof r.LIFT_MARKET_CAP === 'number' ? r.LIFT_MARKET_CAP : null;
    const ratio = typeof r.TOTAL_RATIO === 'number' ? r.TOTAL_RATIO * 100 : null;
    const parts = ['解禁'];
    if (cap != null) parts.push(`${cap >= 10000 ? `${(cap / 10000).toFixed(2)} 亿` : `${cap.toFixed(1)} 万`}元市值`);
    if (ratio != null) parts.push(`占总股本 ${ratio.toFixed(2)}%`);
    if (r.FREE_SHARES_TYPE) parts.push(String(r.FREE_SHARES_TYPE));
    return {
      kind: 'lifts' as const,
      code: String(r.SECURITY_CODE ?? ''),
      name: String(r.SECURITY_NAME_ABBR ?? ''),
      date: ymd(r.FREE_DATE),
      detail: parts.join(' · '),
    };
  }).filter((x) => x.code && x.date);
}

/**
 * 拉取分红除权除息（今日及以后）
 * detail 如「除权除息 10派2.50元(含税)」
 */
export async function fetchDividends(codes: string[]): Promise<CalendarItem[]> {
  if (codes.length === 0) return [];
  const query = dcQuery(
    'RPT_SHAREBONUS_DET',
    'SECURITY_CODE,SECURITY_NAME_ABBR,EX_DIVIDEND_DATE,IMPL_PLAN_PROFILE',
    `${codesIn(codes)}(EX_DIVIDEND_DATE>='${todayStr()}')`,
    'EX_DIVIDEND_DATE',
  );
  const rows = await dcGet(query);
  return rows.map((r) => ({
    kind: 'dividends' as const,
    code: String(r.SECURITY_CODE ?? ''),
    name: String(r.SECURITY_NAME_ABBR ?? ''),
    date: ymd(r.EX_DIVIDEND_DATE),
    detail: `除权除息 ${String(r.IMPL_PLAN_PROFILE ?? '')}`.trim(),
  })).filter((x) => x.code && x.date);
}
