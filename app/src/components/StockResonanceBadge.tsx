import { useEffect, useState } from 'react';
import { fetchStockResonanceData } from '../api/marketPanels';

interface Props {
  stockCode: string;
  changePct?: number;
  volumeRatio?: number;
}

interface ResonanceInfo {
  sectorName: string;
  sectorScore: number;
  roleLabel: string;
  roleType: string;
  resonanceLabel: string;
}

/** 模块级内存缓存，避免频繁轮询时重复发起相同请求 */
const resonanceCache = new Map<string, ResonanceInfo>();

/**
 * 自选股行内展示：所属板块、身位与共振状态单元格组件
 * 设计方案 v1.1 第十七节 StockCenter 自选协同
 */
export default function StockResonanceBadge({ stockCode, changePct = 0, volumeRatio = 1.0 }: Props) {
  const [info, setInfo] = useState<ResonanceInfo | null>(() => resonanceCache.get(stockCode) ?? null);

  useEffect(() => {
    if (resonanceCache.has(stockCode)) {
      setInfo(resonanceCache.get(stockCode)!);
      return;
    }
    let alive = true;
    fetchStockResonanceData(stockCode, changePct, volumeRatio)
      .then((res) => {
        if (!alive) return;
        if (res.status === 'success') {
          const item: ResonanceInfo = {
            sectorName: res.sectorName,
            sectorScore: res.sectorScore,
            roleLabel: res.role.label,
            roleType: res.role.role,
            resonanceLabel: res.resonance.stateLabel,
          };
          resonanceCache.set(stockCode, item);
          setInfo(item);
        } else {
          setInfo(null);
        }
      })
      .catch(() => {
        // 请求失败保留空态占位
      });
    return () => {
      alive = false;
    };
  }, [stockCode, changePct, volumeRatio]);

  if (!info) {
    return (
      <>
        <td style={{ color: 'var(--text-faint)', fontSize: 12 }}>—</td>
        <td style={{ color: 'var(--text-faint)', fontSize: 12 }}>—</td>
      </>
    );
  }

  const roleCls =
    info.roleType === 'emotion_core'
      ? 'tag-up'
      : info.roleType === 'capacity_core'
      ? 'tag-accent'
      : '';

  return (
    <>
      {/* 所属板块与身位角色 */}
      <td>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'nowrap' }}>
          <span className="tag" style={{ fontSize: 11, padding: '1px 5px' }}>
            {info.sectorName}
          </span>
          <span className={`tag ${roleCls}`} style={{ fontSize: 11, padding: '1px 5px' }}>
            {info.roleLabel}
          </span>
        </div>
      </td>
      {/* 板块与个股共振状态 */}
      <td>
        <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--accent-color)' }}>
          {info.resonanceLabel}
        </span>
      </td>
    </>
  );
}
