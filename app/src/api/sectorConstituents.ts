/**
 * 板块全量成分股拉取与完整性校验模块
 * 遵循严格三态、纯真实读源、零 Mock 回退、中文注释与 ≤400 行红线
 */
import { emGet } from './market';

export interface SectorConstituentRaw {
  code: string;
  name: string;
  price: number;
  changePct: number;
  amount: number;    // 成交额（元）
  marketCap: number; // 总市值（元）
}

export interface FullSectorConstituentsResult {
  members: SectorConstituentRaw[];
  totalMembers: number;
  totalSectorAmount: number;
  declaredTotal: number;
  isComplete: boolean;
  completenessStatus: 'complete' | 'incomplete' | 'empty' | 'error';
  incompleteReason?: string;
}

interface ClistStockResp {
  data?: {
    total?: number;
    diff?: {
      f2?: number;   // 最新价
      f3?: number;   // 涨跌幅 %
      f6?: number;   // 成交额（元）
      f12?: string;  // 股票代码
      f14?: string;  // 股票名称
      f20?: number;  // 总市值（元）
    }[];
  };
}

/**
 * 拉取指定板块全量成分股（依据 total 自动分页拉取，覆盖全量成分，严格校验成交额与市值）
 */
export async function fetchFullSectorConstituents(
  boardCode: string,
  signal?: AbortSignal
): Promise<FullSectorConstituentsResult | null> {
  const clean = boardCode.replace(/^90\./, '');
  try {
    const pageSize = 100;
    let page = 1;
    let declaredTotal = 0;
    type ClistItem = NonNullable<NonNullable<ClistStockResp['data']>['diff']>[number];
    const allRows: ClistItem[] = [];
    const seenCodes = new Set<string>();

    do {
      signal?.throwIfAborted();
      const j = await emGet<ClistStockResp>(
        `/api/qt/clist/get?pn=${page}&pz=${pageSize}&po=1&np=1&fltt=2&invt=2&fid=f3&fs=b:${clean}&fields=f2,f3,f6,f12,f14,f20`,
        signal
      );
      if (page === 1) {
        declaredTotal = j.data?.total ?? 0;
      }
      const diff = j.data?.diff ?? [];
      if (!diff || diff.length === 0) break;

      for (const item of diff) {
        if (item.f12 && !seenCodes.has(item.f12)) {
          seenCodes.add(item.f12);
          allRows.push(item);
        }
      }

      if (allRows.length >= declaredTotal || diff.length === 0) break;
      page++;
    } while (page <= 25); // 最多 25 页 (2500 只)

    if (declaredTotal === 0 && allRows.length === 0) {
      return {
        members: [],
        totalMembers: 0,
        totalSectorAmount: 0,
        declaredTotal: 0,
        isComplete: false,
        completenessStatus: 'empty',
        incompleteReason: '该板块成分股为空',
      };
    }

    // 严格过滤掉缺少成交额或市值的非标准记录
    const validRows = allRows.filter(
      (s) => !!s.f12 && !!s.f14 && typeof s.f2 === 'number' && typeof s.f6 === 'number' && typeof s.f20 === 'number'
    );

    const isCountFull = declaredTotal > 0 && allRows.length >= declaredTotal;
    const isFieldsValid = validRows.length === allRows.length && validRows.length > 0;
    const isComplete = isCountFull && isFieldsValid;

    let incompleteReason: string | undefined;
    if (!isCountFull) {
      incompleteReason = `板块成分股数量不足（已获取 ${allRows.length} 只 / 声明共 ${declaredTotal} 只）`;
    } else if (!isFieldsValid) {
      incompleteReason = `部分成分股缺失关键字段（有效 ${validRows.length} 只 / 共 ${allRows.length} 只）`;
    }

    let totalSectorAmount = 0;
    const members: SectorConstituentRaw[] = validRows.map((r) => {
      const amt = Number(r.f6 ?? 0);
      totalSectorAmount += amt;
      return {
        code: String(r.f12!),
        name: String(r.f14!),
        price: Number(r.f2!),
        changePct: Number(r.f3 ?? 0),
        amount: amt,
        marketCap: Number(r.f20 ?? 0),
      };
    });

    return {
      members,
      totalMembers: members.length,
      totalSectorAmount,
      declaredTotal,
      isComplete,
      completenessStatus: isComplete ? 'complete' : 'incomplete',
      incompleteReason,
    };
  } catch {
    return {
      members: [],
      totalMembers: 0,
      totalSectorAmount: 0,
      declaredTotal: 0,
      isComplete: false,
      completenessStatus: 'error',
      incompleteReason: '板块成分数据接口异常',
    };
  }
}
