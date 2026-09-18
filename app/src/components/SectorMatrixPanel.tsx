import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { fetchSectorStocksWithRoles, type SectorMemberWithRole } from '../api/marketPanels';
import { STOCK_ROLE_DESC, type StockRoleType } from '../core/stockRole';

interface Props {
  boardCode?: string | null;
  boardName?: string;
  currentCode: string;
}

const ROLES: StockRoleType[] = [
  'emotion_core',
  'limit_core',
  'capacity_core',
  'trend_core',
  'starter',
  'follower',
];

/** 涨跌幅着色 */
function pctClass(v: number) { return v >= 0 ? 'up' : 'down'; }
function pctText(v: number) { return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`; }

/**
 * 板块身位矩阵卡片（设计方案 v1.1 第十六节）
 * 放置于个股详情页底部或板块栏，展示同板块内 6 类身位代表股
 * 严格依据当前个股真实所属行业板块，绝不硬编码兜底通信设备
 */
export default function SectorMatrixPanel({ boardCode, boardName, currentCode }: Props) {
  const navigate = useNavigate();
  const [members, setMembers] = useState<SectorMemberWithRole[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!boardCode) {
      setMembers([]);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    fetchSectorStocksWithRoles(boardCode, 20)
      .then((res) => {
        if (alive) {
          setMembers(res);
          setLoading(false);
        }
      })
      .catch(() => {
        if (alive) {
          setMembers([]);
          setLoading(false);
        }
      });
    return () => {
      alive = false;
    };
  }, [boardCode]);

  if (!boardCode) {
    return (
      <div className="panel sec" style={{ padding: '14px 18px', marginBottom: 16, fontSize: 13, color: 'var(--text-faint)' }}>
        未检测到当前股票所属行业板块的身位矩阵（需股票被纳入行业板块成分）
      </div>
    );
  }

  if (loading) {
    return (
      <div className="panel sec" style={{ padding: '12px 16px', marginBottom: 16, fontSize: 12, color: 'var(--text-faint)' }}>
        板块身位矩阵加载中…
      </div>
    );
  }

  if (members.length === 0) return null;

  // 按身位分类聚合
  const roleGroups: Partial<Record<StockRoleType, SectorMemberWithRole[]>> = {};
  for (const m of members) {
    const r = m.role.role;
    if (!roleGroups[r]) roleGroups[r] = [];
    roleGroups[r]!.push(m);
  }

  return (
    <div className="panel sec" style={{ marginBottom: 16 }}>
      <div className="sec-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span>同板块身位矩阵与联动{boardName ? `（${boardName}）` : ''}</span>
        <span style={{ fontSize: 12, color: 'var(--text-faint)', fontWeight: 'normal' }}>
          点击个股切换详情
        </span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10, marginTop: 10 }}>
        {ROLES.map((roleKey) => {
          const meta = STOCK_ROLE_DESC[roleKey];
          const items = roleGroups[roleKey] || [];
          if (items.length === 0) return null;

          return (
            <div
              key={roleKey}
              style={{
                background: 'rgba(255, 255, 255, 0.02)',
                borderRadius: 4,
                padding: '8px 10px',
                border: '1px solid rgba(255, 255, 255, 0.04)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <span className={`tag ${meta.tagCls}`} style={{ fontSize: 11, padding: '0 5px' }}>
                  {meta.label}
                </span>
                <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>{items.length} 只</span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {items.slice(0, 3).map((stock) => {
                  const isCurrent = stock.code === currentCode;
                  return (
                    <button
                      key={stock.code}
                      className="sr-stock"
                      onClick={() => navigate(`/stock/${stock.code}`)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '3px 6px',
                        borderRadius: 3,
                        background: isCurrent ? 'rgba(255, 255, 255, 0.08)' : undefined,
                        border: isCurrent ? '1px solid var(--accent-color)' : 'none',
                      }}
                    >
                      <span style={{ fontWeight: isCurrent ? 'bold' : 500 }}>
                        {stock.name} {isCurrent && '(当前)'}
                      </span>
                      <span className={`num ${pctClass(stock.changePct)}`} style={{ fontSize: 12 }}>
                        {pctText(stock.changePct)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
