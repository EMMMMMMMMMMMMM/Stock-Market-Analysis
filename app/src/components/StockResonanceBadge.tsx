import { useStockResonance } from '../hooks/useStockResonance';
import ResonanceRetryButton from './ResonanceRetryButton';
import { SectorLink } from './SectorLink';

interface Props {
  stockCode: string;
  changePct?: number;
  volumeRatio?: number;
}

/** 自选股行内板块、身位和共振，按代码隔离请求结果并保留明确的失败态。 */
export default function StockResonanceBadge({ stockCode, changePct, volumeRatio }: Props) {
  const { data: result, pending, retry } = useStockResonance(stockCode, changePct, volumeRatio);
  const hasVolumeRatio = Number.isFinite(volumeRatio) && (volumeRatio ?? 0) > 0;
  if (!result) {
    return <><td>板块测算中…</td><td>—</td></>;
  }
  if (result.status === 'source_failed') {
    return <>
      <td><span title={result.error}>板块数据失败</span> <ResonanceRetryButton pending={pending} onRetry={retry} /></td>
      <td>不可判断</td>
    </>;
  }
  if (result.status === 'no_sector') {
    return <><td>{result.sectorName || '未关联行业'}</td><td>不适用</td></>;
  }

  const roleCls = result.role.role === 'emotion_core' ? 'tag-up'
    : result.role.role === 'capacity_core' ? 'tag-accent' : '';
  return <>
    <td>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'nowrap' }}>
        <SectorLink
          name={result.sectorName}
          code={result.sectorCode ?? undefined}
          className="tag"
          style={{ fontSize: 11, padding: '1px 5px' }}
        />
        <span className={`tag ${roleCls}`} style={{ fontSize: 11, padding: '1px 5px' }}>{result.role.label}</span>
      </div>
    </td>
    <td><span style={{ fontSize: 12, fontWeight: 500, color: 'var(--accent-color)' }}>
      {hasVolumeRatio ? result.resonance?.stateLabel ?? '数据不足不可判断' : '数据不足不可判断'}
    </span>{!result.resonance && <span title={result.resonanceMissingReason}>
      {' '}<ResonanceRetryButton pending={pending} onRetry={retry} />
    </span>}</td>
  </>;
}
