import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CheckCircleOutlined, WarningOutlined, CalculatorOutlined, EyeOutlined, HistoryOutlined } from '@ant-design/icons';
import {
  fetchStockResonanceData,
} from '../api/marketPanels';
import type { ResonanceResult } from '../core/resonance';
import type { StockRoleResult } from '../core/stockRole';
import { useWatchlist } from '../stores/watchlist';
import { antd } from '../antd-static';

interface Props {
  stockCode: string;
  stockName: string;
  stockChangePct: number;
  onOpenProfiler?: (code: string) => void;
  onSectorResolved?: (sectorCode: string | null, sectorName: string) => void;
}

/**
 * 个股与板块共振卡组件（设计方案 v1.1 第十一节、第十六节）
 * 放置于个股详情页 StockDetail 中，展示身位、共振状态、事实证据与快速操作
 */
export default function ResonanceCard({ stockCode, stockName, stockChangePct, onOpenProfiler, onSectorResolved }: Props) {
  const navigate = useNavigate();
  const addStock = useWatchlist((s) => s.addStock);
  const [data, setData] = useState<{
    sectorName: string;
    sectorCode: string | null;
    sectorScore: number;
    role: StockRoleResult;
    resonance: ResonanceResult;
  } | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    fetchStockResonanceData(stockCode, stockChangePct)
      .then((res) => {
        if (alive) {
          setData(res);
          setLoading(false);
          onSectorResolved?.(res.sectorCode, res.sectorName);
        }
      })
      .catch(() => {
        if (alive) {
          setLoading(false);
          onSectorResolved?.(null, '');
        }
      });
    return () => {
      alive = false;
    };
  }, [stockCode, stockChangePct]);

  const handleToWorkbench = () => {
    navigate(`/workbench?code=${stockCode}`);
  };

  const handleAddWatch = () => {
    addStock({ code: stockCode, name: stockName, group: '观察池', signal: null });
    antd.message.success(`已将 ${stockName}(${stockCode}) 加入观察池`);
  };

  if (loading) {
    return (
      <div className="panel sec" style={{ padding: '14px 18px', fontSize: 13, color: 'var(--text-faint)' }}>
        板块共振与身位测算中…
      </div>
    );
  }

  if (!data) return null;

  const { sectorName, sectorScore, role, resonance } = data;

  return (
    <div className="panel sec" style={{ marginBottom: 16 }}>
      {/* 顶部标题与身位徽章 */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontWeight: 600, fontSize: 14 }}>所属板块与共振分析</span>
          <span className="tag tag-accent">{sectorName}</span>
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
