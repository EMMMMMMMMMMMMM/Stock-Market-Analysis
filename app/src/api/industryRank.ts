/**
 * 行业排名数据接口（组合层监控面板用，设计方案「组合层监控与行业地位面板」）
 * 链路：/api/side-map 缓存 + fetchSector 补拉行业名 → 板块列表(名称→BK代码) → 板块成分(总市值降序) → 个股行业内排名
 * 板块列表与成分均为模块级内存缓存（会话内不变，面板二次打开零请求）；全部为东财 push2 同源接口。
 */
import { emGet, fetchSector } from './market';
import { matchIndustryBoard } from '../core/portfolioRisk';
import { withRequestDeadline } from './requestDeadline';

/** 板块成分成员（rank 为行业内总市值排名，total 为成分总数） */
export interface BoardMember {
  code: string;
  name: string;
  rank: number;
  total: number;
}

/** 单只持仓的行业解析结果（industry=null 表示无行业概念如 ETF；member=null 表示排名不可得，降级不编造） */
export interface HoldingIndustry {
  industry: string | null;
  member: BoardMember | null;
}

/* 模块级缓存：板块表（名称→BK代码） */
let boardMapPromise: Promise<Record<string, string>> | null = null;

/** 行业板块列表（m:90+t:2 分页拉全约 500 个，失败清缓存供下次重试） */
export function fetchIndustryBoardMap(): Promise<Record<string, string>> {
  if (!boardMapPromise) {
    const request = withRequestDeadline(async (signal) => {
      const map: Record<string, string> = {};
      for (let pn = 1; pn <= 6; pn++) {
        signal.throwIfAborted();
        const j = await emGet<{ data?: { diff?: { f12: string; f14: string }[]; total?: number } }>(
          `/api/qt/clist/get?pn=${pn}&pz=100&po=1&np=1&fltt=2&fid=f3&fs=m:90+t:2&fields=f12,f14`,
          signal,
        );
        const diff = j.data?.diff ?? [];
        for (const s of diff) map[String(s.f14)] = String(s.f12);
        if (pn * 100 >= (j.data?.total ?? 0)) break;
      }
      return map;
    }, '行业板块映射请求超时');
    boardMapPromise = request;
    request.catch(() => { if (boardMapPromise === request) boardMapPromise = null; });
  }
  return boardMapPromise;
}

/* 模块级缓存：各板块成分（BK代码 → 成员数组） */
const memberCache = new Map<string, Promise<BoardMember[]>>();

/** 板块成分按总市值降序（fid=f20；单行业成分极端超 500 只时截断，排名只影响 2~5 头部档位判定，足够） */
export function fetchBoardMembers(bk: string): Promise<BoardMember[]> {
  let p = memberCache.get(bk);
  if (!p) {
    p = (async () => {
      const out: BoardMember[] = [];
      for (let pn = 1; pn <= 5; pn++) {
        const j = await emGet<{ data?: { diff?: { f12: string; f14: string }[]; total?: number } }>(
          `/api/qt/clist/get?pn=${pn}&pz=100&po=1&np=1&fltt=2&fid=f20&fs=b:${bk}&fields=f12,f14,f20`,
        );
        const diff = j.data?.diff ?? [];
        const total = j.data?.total ?? 0;
        diff.forEach((s, i) => out.push({ code: String(s.f12), name: String(s.f14), rank: (pn - 1) * 100 + i + 1, total }));
        if (pn * 100 >= total) break;
      }
      return out;
    })();
    p.catch(() => memberCache.delete(bk));
    memberCache.set(bk, p);
  }
  return p;
}

/** 批量解析持仓行业与排名：side-map 缓存里的行业名优先（免逐股请求），缺失补拉 fetchSector；行业名→BK 匹配失败降级 member=null */
export async function resolveHoldingsIndustry(codes: string[]): Promise<Record<string, HoldingIndustry>> {
  const industryOf = new Map<string, string>(); // code → 行业名（缓存+补拉合并）
  try {
    const r = await fetch('/api/side-map');
    const j = r.ok ? await r.json() : null;
    for (const code of codes) {
      const ind = j?.stocks?.[code]?.industry;
      if (ind) industryOf.set(code, ind);
    }
  } catch { /* 缓存不可用走全量补拉 */ }

  await Promise.all(codes.map(async (code) => {
    if (industryOf.has(code)) return;
    try {
      const s = await fetchSector(code);
      if (s.industry) industryOf.set(code, s.industry);
    } catch { /* 行业名不可得 → 该股降级为无行业组 */ }
  }));

  const boardMap = await fetchIndustryBoardMap();
  const result: Record<string, HoldingIndustry> = {};
  await Promise.all(codes.map(async (code) => {
    const industry = industryOf.get(code) ?? null;
    if (!industry) { result[code] = { industry: null, member: null }; return; }
    const bk = matchIndustryBoard(industry, boardMap);
    if (!bk) { result[code] = { industry, member: null }; return; }
    try {
      const members = await fetchBoardMembers(bk);
      result[code] = { industry, member: members.find((m) => m.code === code) ?? null };
    } catch {
      result[code] = { industry, member: null };
    }
  }));
  return result;
}
