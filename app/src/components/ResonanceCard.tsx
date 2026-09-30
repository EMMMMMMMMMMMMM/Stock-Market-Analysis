import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CheckCircleOutlined, WarningOutlined, CalculatorOutlined, EyeOutlined, HistoryOutlined } from '@ant-design/icons';
import type { StockResonanceResult } from '../api/marketPanels';
import {
  fetchStockResonanceData,
} from '../api/marketPanels';
import { useWatchlist } from '../stores/watchlist';
import { antd } from '../antd-static';

import { isEtfCode } from '../core/quant/roleScoring';

export interface SectorResolution {
  sectorCode: string | null;
  sectorName: string;
  status: 'success' | 'source_failed' | 'no_sector';
  error?: string;
}

interface Props {
  stockCode: string;
  stockName: string;
  stockChangePct: number;
  onOpenProfiler?: (code: string) => void;
  onSectorResolved?: (sectorCode: string | null, sectorName: string, resolution?: SectorResolution) => void;
  retryTrigger?: number;
}

/**
 * 个股与板块共振卡组件（设计方案 v1.1 第十一节、第十六节）
 * 放置于个股详情页 StockDetail 中，展示身位、共振状态、事实证据与快速操作
 */
export default function ResonanceCard({ stockCode, stockName, stockChangePct, onOpenProfiler, onSectorResolved, retryTrigger = 0 }: Props) {
  const navigate = useNavigate();
  const addStock = useWatchlist((s) => s.addStock);
  const [data, setData] = useState<StockResonanceResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [isStale, setIsStale] = useState(false);
  const [fetchFailed, setFetchFailed] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const prevCodeRef = useRef<string>('');
  const lastResolvedRef = useRef<{ sectorCode: string | null; sectorName: string }>({ sectorCode: null, sectorName: '' });
  const stockChangePctRef = useRef(stockChangePct);
  stockChangePctRef.current = stockChangePct;

  const isEtf = isEtfCode(stockCode);

  useEffect(() => {
    // ETF 标的不适用个股身位与板块共振，直接阻断网络风暴并上报空板块
    if (isEtf) {
      setLoading(false);
      setData(null);
      setIsStale(false);
      setFetchFailed(false);
      if (lastResolvedRef.current.sectorCode !== null || lastResolvedRef.current.sectorName !== '') {
        lastResolvedRef.current = { sectorCode: null, sectorName: '' };
        onSectorResolved?.(null, '', { sectorCode: null, sectorName: '', status: 'no_sector' });
      }
      return;
    }

    let alive = true;
    const isCodeChange = prevCodeRef.current !== stockCode;
    prevCodeRef.current = stockCode;

    // 仅在首次挂载或切换股票代码时显示加载骨架态
    if (isCodeChange) {
      setLoading(true);
      setData(null);
      setIsStale(false);
      setFetchFailed(false);
    }

    // 仅依 stockCode、retryCount 和 retryTrigger 发起网络请求，杜绝 3s 现价轮询引发请求风暴与页面抖动
    fetchStockResonanceData(stockCode, stockChangePctRef.current)
      .then((res) => {
        if (alive) {
          setData(res);
          setLoading(false);
          setIsStale(false);
          setFetchFailed(res.status === 'source_failed');
          const resolvedSecCode = res.status === 'success' ? res.sectorCode : null;
          const resolvedSecName = res.status === 'success' ? res.sectorName : (res.status === 'no_sector' ? res.sectorName : '');
          const resolution: SectorResolution = {
            sectorCode: resolvedSecCode,
            sectorName: resolvedSecName,
            status: res.status,
            error: res.status === 'source_failed' ? res.error : undefined,
          };
          lastResolvedRef.current = { sectorCode: resolvedSecCode, sectorName: resolvedSecName };
          onSectorResolved?.(resolvedSecCode, resolvedSecName, resolution);
        }
      })
      .catch((err: any) => {
        if (alive) {
          setLoading(false);
          setIsStale(true);
          setFetchFailed(true);
          const errorMsg = err?.message || '网络连接异常';
          setData({
            status: 'source_failed',
            error: errorMsg,
          });
          const resolution: SectorResolution = {
            sectorCode: null,
            sectorName: '',
            status: 'source_failed',
            error: errorMsg,
          };
          lastResolvedRef.current = { sectorCode: null, sectorName: '' };
          onSectorResolved?.(null, '', resolution);
        }
      });
    return () => {
      alive = false;
    };
  }, [stockCode, retryCount, retryTrigger, isEtf]);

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
      <div className="panel sec" style={{ padding: '14px 18px', fontSize: 13, color: 'var(--text-faint)' }}>
        板块共振与身位测算中…
      </div>
    );
  }

  // 1. 数据源失败面板：明确显示错误原因与重试按钮，绝不伪造 60 分
  if (data?.status === 'source_failed' || (fetchFailed && !data)) {
    const errorMsg = data?.status === 'source_failed' ? data.error : '数据接口请求失败';
    return (
      <div className="panel sec" style={{ padding: '14px 18px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <WarningOutlined style={{ color: '#ed8936' }} />
          <span style={{ fontSize: 13, color: 'var(--text-faint)' }}>板块共振与身位数据源失败（{errorMsg}）</span>
        </div>
        <button className="ghost-btn" style={{ padding: '2px 10px', fontSize: 12 }} onClick={() => setRetryCount((c) => c + 1)}>
          重试
        </button>
      </div>
    );
  }

  // 2. 查无归属面板：确实无行业归属，展示清晰说明，零假分
  if (data?.status === 'no_sector') {
    return (
      <div className="panel sec" style={{ padding: '14px 18px', marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontWeight: 600, fontSize: 14 }}>所属板块与共振分析</span>
          <span className="tag tag-faint">未关联行业</span>
          <span style={{ fontSize: 12, color: 'var(--text-faint)' }}>该标的暂无申万/东财所属行业板块，不参与板块共振与身位测算</span>
        </div>
      </div>
    );
  }

  if (!data || data.status !== 'success') return null;

  const { sectorName, sectorScore, role, resonance } = data;

  return (
    <div className="panel sec" style={{ marginBottom: 16 }}>
      {/* 顶部标题与身位徽章 */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 600, fontSize: 14 }}>所属板块与共振分析</span>
          <span className="tag tag-accent">{sectorName}</span>
          <span className="tag tag-up">{role.label}</span>
          <span className="num" style={{ fontSize: 12, color: 'var(--text-faint)' }}>
            板块强度: {sectorScore}分
          </span>
          {isStale && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span className="tag tag-warn" style={{ fontSize: 11 }}>刷新受阻（保留上次数据）</span>
              <button
                className="ghost-btn"
                style={{ padding: '1px 6px', fontSize: 11 }}
                onClick={() => setRetryCount((c) => c + 1)}
                title="重新拉取最新共振数据"
              >
                重试
              </button>
            </span>
          )}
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
            {resonance.stateLabel}
          </span>
          <span className="num" style={{ fontSize: 12, color: 'var(--text-faint)' }}>
            (共振得分: {resonance.score}分)
          </span>
        </div>
      </div>

      {/* 事实证据清单 */}
      {resonance.evidence.length > 0 && (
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
      {resonance.riskAlerts.length > 0 && (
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
