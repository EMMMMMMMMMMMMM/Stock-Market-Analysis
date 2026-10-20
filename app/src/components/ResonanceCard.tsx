import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { CheckCircleOutlined, WarningOutlined, CalculatorOutlined, EyeOutlined, HistoryOutlined } from '@ant-design/icons';
import { useWatchlist } from '../stores/watchlist';
import { antd } from '../antd-static';

import { isEtfCode } from '../core/quant/roleScoring';
import { useStockResonance } from '../hooks/useStockResonance';
import ResonanceRetryButton from './ResonanceRetryButton';
import { SectorLink } from './SectorLink';

export interface SectorResolution {
  sectorCode: string | null;
  sectorName: string;
  status: 'success' | 'source_failed' | 'no_sector';
  error?: string;
}

interface Props {
  stockCode: string;
  stockName: string;
  stockChangePct?: number;
  volumeRatio?: number;
  onOpenProfiler?: (code: string) => void;
  onSectorResolved?: (sectorCode: string | null, sectorName: string, resolution?: SectorResolution) => void;
  retryTrigger?: number;
}

/**
 * 个股与板块共振卡组件（设计方案 v1.1 第十一节、第十六节）
 * 放置于个股详情页 StockDetail 中，展示身位、共振状态、事实证据与快速操作
 */
export default function ResonanceCard({ stockCode, stockName, stockChangePct, volumeRatio, onOpenProfiler, onSectorResolved, retryTrigger = 0 }: Props) {
  const navigate = useNavigate();
  const addStock = useWatchlist((s) => s.addStock);
  const hasVolumeRatio = typeof volumeRatio === 'number' && Number.isFinite(volumeRatio) && volumeRatio > 0;
  const isEtf = isEtfCode(stockCode);
  const { data, pending: loading, retry } = useStockResonance(stockCode, stockChangePct, volumeRatio, !isEtf, retryTrigger);
  const onResolvedRef = useRef(onSectorResolved);
  onResolvedRef.current = onSectorResolved;

  // 回调引用保鲜，父组件的内联回调不触发重复状态广播
  useEffect(() => {
    if (isEtf) {
      onResolvedRef.current?.(null, '', { sectorCode: null, sectorName: '', status: 'no_sector' });
      return;
    }
    if (!data) return;
    const resolvedCode = data.status === 'success' ? data.sectorCode : null;
    const resolvedName = data.status === 'source_failed' ? '' : data.sectorName;
    onResolvedRef.current?.(resolvedCode, resolvedName, {
      sectorCode: resolvedCode, sectorName: resolvedName, status: data.status,
      error: data.status === 'source_failed' ? data.error : undefined,
    });
  }, [stockCode, data, isEtf]);

  const handleToWorkbench = () => {
    navigate(`/workbench?code=${stockCode}`);
  };

  const handleAddWatch = () => {
    addStock({ code: stockCode, name: stockName, group: '观察池', signal: null });
    antd.message.success(`已将 ${stockName}(${stockCode}) 加入观察池`);
  };

  if (isEtf) {
    return null;
  }

  if (loading && !data) {
    return (
      <div className="panel sec resonance-card" style={{ padding: '14px 18px', fontSize: 13, color: 'var(--text-faint)' }}>
        板块共振与身位测算中…
      </div>
    );
  }

  // 1. 数据源失败面板：明确显示错误原因与重试按钮，绝不伪造 60 分
  if (data?.status === 'source_failed') {
    const errorMsg = data?.status === 'source_failed' ? data.error : '数据接口请求失败';
    return (
      <div className="panel sec resonance-card" style={{ padding: '14px 18px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <WarningOutlined style={{ color: '#ed8936' }} />
          <span style={{ fontSize: 13, color: 'var(--text-faint)' }}>板块共振与身位数据源失败（{errorMsg}）</span>
        </div>
        <ResonanceRetryButton pending={loading} onRetry={retry} />
      </div>
    );
  }

  // 2. 查无归属面板：确实无行业归属，展示清晰说明，零假分
  if (data?.status === 'no_sector') {
    return (
      <div className="panel sec resonance-card" style={{ padding: '14px 18px', marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontWeight: 600, fontSize: 14 }}>所属板块与共振分析</span>
          <span className="tag tag-faint">未关联行业</span>
          <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>该标的暂无申万/东财所属行业板块，不参与板块共振与身位测算</span>
        </div>
      </div>
    );
  }

  if (!data || data.status !== 'success') return null;

  const { sectorName, sectorScore, role, resonance: latestResonance } = data;
  const resonance = hasVolumeRatio ? latestResonance : null;

  return (
    <div className="panel sec resonance-card" style={{ marginBottom: 16 }}>
      {/* 顶部标题与身位徽章 */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 600, fontSize: 14 }}>所属板块与共振分析</span>
          <SectorLink
            name={sectorName}
            code={data.sectorCode}
            className="tag tag-accent"
          />
          <span className="tag tag-up">{role.label}</span>
          <span className="num" style={{ fontSize: 12, color: 'var(--text-faint)' }}>
            板块强度: {sectorScore}分
          </span>
        </div>

        {/* 快捷加速操作区 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <button className="ghost-btn" style={{ fontSize: 12, padding: '3px 8px' }} onClick={handleAddWatch}>
            <EyeOutlined /> 加观察池
          </button>
          <button className="ghost-btn" style={{ fontSize: 12, padding: '3px 8px' }} onClick={handleToWorkbench}>
            <CalculatorOutlined /> 带入工作台
          </button>
          <button
            className="ghost-btn"
            style={{ fontSize: 12, padding: '3px 8px' }}
            onClick={() => onOpenProfiler?.(stockCode)}
          >
            <HistoryOutlined /> 反推情境
          </button>
        </div>
      </div>

      {/* 共振评级横条 */}
      <div
        style={{
          marginTop: 10,
          padding: '10px 14px',
          background: 'rgba(255, 255, 255, 0.02)',
          borderRadius: 4,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span style={{ fontSize: 13 }}>共振状态:</span>
          <span style={{ fontWeight: 'bold', fontSize: 14, color: 'var(--up-color)' }}>
            {resonance?.stateLabel ?? '数据不足不可判断'}
          </span>
          <span className="num" style={{ fontSize: 12, color: 'var(--text-faint)' }}>
            {resonance ? `(共振得分: ${resonance.score}分)` : `(${data.resonanceMissingReason || '量价数据未就绪'})`}
          </span>
          {!resonance && <ResonanceRetryButton pending={loading} onRetry={retry} />}
        </div>
      </div>

      {/* 事实证据清单 */}
      {resonance && resonance.evidence.length > 0 && (
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--text-faint)', display: 'flex', flexDirection: 'column', gap: 4 }}>
          {resonance.evidence.map((ev, idx) => (
            <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <CheckCircleOutlined style={{ color: 'var(--accent-color)' }} />
              <span>{ev}</span>
            </div>
          ))}
        </div>
      )}

      {/* 量价风险提示 */}
      {resonance && resonance.riskAlerts.length > 0 && (
        <div style={{ marginTop: 8, padding: '6px 10px', background: 'rgba(255, 160, 0, 0.08)', borderRadius: 4, fontSize: 12, color: '#ffb300' }}>
          {resonance.riskAlerts.map((rk, idx) => (
            <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <WarningOutlined />
              <span>{rk}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
