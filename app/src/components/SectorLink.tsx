/**
 * 板块导航链接与候选消歧组件 (components/SectorLink.tsx)
 * 职责：
 * 1. 统一行业、概念、产业链环节的板块行情跳转入口 (AC001, AC003)
 * 2. 匹配成功时渲染为路由链接，支持鼠标点击与键盘操作 (Enter / Space)
 * 3. 多候选消歧：列出全部候选供用户自主选择，绝不静默选第一项
 * 4. 无匹配板块：保留原名称并标明“暂无对应板块指数”，不虚构涨幅与假链接
 * 5. 支持三态与涨跌幅渲染（缺失显示“—”，绝不以 0 补齐）
 * 6. 兼容非 Router 单元测试环境，防御性 fallback
 */
import React, { useEffect, useState, useMemo, useCallback } from 'react';
import { useInRouterContext, useNavigate, type NavigateFunction } from 'react-router-dom';
import { Popover, Spin } from 'antd';
import { resolveBoardByName, clearSectorCatalogCache } from '../api/sectorNavigation';
import type { BoardCandidate, BoardResolutionStatus } from '../core/sectorNavigation';

export interface SectorLinkProps {
  /** 板块、行业、概念或产业环节名称 */
  name: string;
  /** 已知的板块代码（如 "BK0475"），若传入则免去异步检索 */
  code?: string | null;
  /** 悬浮提示文本 */
  title?: string;
  /** 是否展示涨跌幅 */
  showChangePct?: boolean;
  /** 明确传入的涨跌幅数值（null 或 undefined 表示缺失） */
  changePct?: number | null;
  /** 额外的 CSS 类名 */
  className?: string;
  /** 自定义内联样式 */
  style?: React.CSSProperties;
  /** 是否阻止事件向上冒泡（防止触发行点击） */
  stopPropagation?: boolean;
  /** 外部传入的候选列表（若已有） */
  candidates?: BoardCandidate[];
  /** 自定义跳转前回调 */
  onNavigate?: (boardCode: string, boardName: string) => void;
}

interface SectorLinkBaseProps extends SectorLinkProps {
  navigate?: NavigateFunction | null;
}

const SectorLinkBase: React.FC<SectorLinkBaseProps> = ({
  name,
  code: propCode,
  title: propTitle,
  showChangePct = false,
  changePct,
  className = '',
  style,
  stopPropagation = true,
  candidates: propCandidates,
  onNavigate,
  navigate,
}) => {
  // 状态机：loading / exact / ambiguous / unmapped / error
  const [status, setStatus] = useState<BoardResolutionStatus | 'loading' | 'error'>('loading');
  const [resolvedCode, setResolvedCode] = useState<string | null>(propCode || null);
  const [candidates, setCandidates] = useState<BoardCandidate[]>(propCandidates || []);
  const [openPopover, setOpenPopover] = useState(false);
  const [retryTrigger, setRetryTrigger] = useState(0);

  // 若传入明确的 propCode，直接视为 exact
  useEffect(() => {
    if (propCode) {
      setResolvedCode(propCode);
      setStatus('exact');
      return;
    }
    if (!name || !name.trim()) {
      setStatus('unmapped');
      setResolvedCode(null);
      setCandidates([]);
      return;
    }

    let alive = true;
    setStatus('loading');

    resolveBoardByName(name.trim())
      .then((res) => {
        if (!alive) return;
        setStatus(res.status);
        if (res.status === 'exact' && res.matchedBoard) {
          setResolvedCode(res.matchedBoard.code);
          setCandidates([res.matchedBoard]);
        } else if (res.status === 'ambiguous') {
          setResolvedCode(null);
          setCandidates(res.candidates);
        } else {
          setResolvedCode(null);
          setCandidates([]);
        }
      })
      .catch(() => {
        if (!alive) return;
        // 区分接口故障与真实未收录：请求失败进入独立 error 态，绝不伪装成 unmapped (AC001)
        setStatus('error');
        setResolvedCode(null);
        setCandidates([]);
      });

    return () => {
      alive = false;
    };
  }, [name, propCode, retryTrigger]);

  // 跳转处理
  const handleJump = useCallback(
    (targetCode: string, targetName: string, e?: React.SyntheticEvent) => {
      if (stopPropagation && e) {
        e.stopPropagation();
      }
      onNavigate?.(targetCode, targetName);
      if (navigate) {
        navigate(`/sector/${targetCode}`);
      } else if (typeof window !== 'undefined') {
        window.location.hash = `#/sector/${targetCode}`;
      }
      setOpenPopover(false);
    },
    [navigate, stopPropagation, onNavigate],
  );

  // 键盘操作响应
  const handleKeyDown = useCallback(
    (targetCode: string, targetName: string, e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleJump(targetCode, targetName, e);
      }
    },
    [handleJump],
  );

  // 涨跌幅展示
  const renderPct = useMemo(() => {
    if (!showChangePct) return null;
    if (changePct === null || changePct === undefined) {
      return <span className="num" style={{ color: 'var(--text-dim)', marginLeft: 4 }}>—</span>;
    }
    const isUp = changePct > 0;
    const isDown = changePct < 0;
    const cls = isUp ? 'up' : isDown ? 'down' : 'flat';
    const prefix = isUp ? '+' : '';
    return (
      <span className={`num ${cls}`} style={{ marginLeft: 4, fontSize: 11, fontWeight: 500 }}>
        {prefix}{changePct.toFixed(2)}%
      </span>
    );
  }, [showChangePct, changePct]);

  // 1. 加载中状态
  if (status === 'loading') {
    return (
      <span
        className={`sector-link sector-link-loading ${className}`.trim()}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          opacity: 0.7,
          ...style,
        }}
        title={propTitle || "板块目录检索中…"}
      >
        <span>{name}</span>
        <Spin size="small" style={{ fontSize: 10 }} />
      </span>
    );
  }

  // 2. 唯一精确匹配：渲染为高亮链接，支持点击与键盘 Enter
  if (status === 'exact' && resolvedCode) {
    return (
      <a
        href={`/sector/${resolvedCode}`}
        role="link"
        tabIndex={0}
        aria-label={`板块 ${name} (${resolvedCode})`}
        title={propTitle || `板块代码：${resolvedCode} · 点击查看板块行情`}
        className={`sector-link sector-link-exact ${className}`.trim()}
        style={{
          cursor: 'pointer',
          textDecoration: 'none',
          display: 'inline-flex',
          alignItems: 'center',
          color: 'var(--accent)',
          transition: 'color 0.15s ease',
          outline: 'none',
          ...style,
        }}
        onClick={(e) => {
          e.preventDefault();
          handleJump(resolvedCode, name, e);
        }}
        onKeyDown={(e) => handleKeyDown(resolvedCode, name, e)}
      >
        <span style={{ borderBottom: '1px dashed rgba(76, 141, 255, 0.5)' }}>{name}</span>
        {renderPct}
      </a>
    );
  }

  // 3. 候选多匹配（ambiguous）：绝不静默跳转第一项，展示 Popover 候选供手动选择
  if (status === 'ambiguous' && candidates.length > 0) {
    const popoverContent = (
      <div style={{ maxWidth: 260, padding: 4 }}>
        <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 6 }}>
          「{name}」对应多个板块，请选择：
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {candidates.map((cand) => (
            <button
              key={cand.code}
              type="button"
              className="ghost-btn"
              tabIndex={0}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '4px 8px',
                fontSize: 12,
                cursor: 'pointer',
                textAlign: 'left',
                borderRadius: 4,
                border: '1px solid var(--border-soft)',
                background: 'rgba(255, 255, 255, 0.04)',
              }}
              onClick={(e) => handleJump(cand.code, cand.name, e)}
              onKeyDown={(e) => handleKeyDown(cand.code, cand.name, e)}
            >
              <span style={{ color: 'var(--text)' }}>{cand.name}</span>
              <span style={{ color: 'var(--text-dim)', fontFamily: 'var(--font-num)' }}>
                {cand.code}
              </span>
            </button>
          ))}
        </div>
      </div>
    );

    return (
      <Popover
        content={popoverContent}
        title={null}
        trigger="click"
        open={openPopover}
        onOpenChange={setOpenPopover}
      >
        <span
          role="button"
          tabIndex={0}
          aria-haspopup="dialog"
          aria-label={`多候选板块：${name}`}
          title={propTitle || `包含 ${candidates.length} 个候选板块，点击选择`}
          className={`sector-link sector-link-ambiguous ${className}`.trim()}
          style={{
            cursor: 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            color: 'var(--warn)',
            borderBottom: '1px dotted var(--warn)',
            ...style,
          }}
          onClick={(e) => {
            if (stopPropagation) e.stopPropagation();
            setOpenPopover((prev) => !prev);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setOpenPopover((prev) => !prev);
            }
          }}
        >
          <span>{name}</span>
          <span style={{ fontSize: 10, marginLeft: 2 }}>▾</span>
          {renderPct}
        </span>
      </Popover>
    );
  }

  // 4. 数据源失败态 (error)：明确展示错误与重试按钮，绝不伪装成 unmapped (AC001)
  if (status === 'error') {
    return (
      <span
        className={`sector-link sector-link-error ${className}`.trim()}
        title={propTitle || "板块检索失败，点击重试"}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          ...style,
        }}
      >
        <span style={{ color: 'var(--text-dim)' }}>{name}</span>
        <button
          type="button"
          className="sector-link-retry-btn"
          tabIndex={0}
          aria-label={`重试检索板块 ${name}`}
          onClick={(e) => {
            if (stopPropagation) e.stopPropagation();
            clearSectorCatalogCache();
            setRetryTrigger((c) => c + 1);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              if (stopPropagation) e.stopPropagation();
              clearSectorCatalogCache();
              setRetryTrigger((c) => c + 1);
            }
          }}
          style={{
            background: 'transparent',
            border: 'none',
            color: 'var(--warn, #faad14)',
            cursor: 'pointer',
            padding: '0 2px',
            fontSize: 11,
            lineHeight: 1,
            textDecoration: 'underline',
          }}
        >
          重试
        </button>
      </span>
    );
  }

  // 5. 无对应板块 (unmapped)：客观保留文字，绝不虚构涨幅与假链接
  return (
    <span
      className={`sector-link sector-link-unmapped ${className}`.trim()}
      title={propTitle || "暂无对应板块指数"}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        opacity: 0.85,
        ...style,
      }}
    >
      <span>{name}</span>
      {renderPct}
    </span>
  );
};

const RouterSectorLink: React.FC<SectorLinkProps> = (props) => {
  const navigate = useNavigate();
  return <SectorLinkBase {...props} navigate={navigate} />;
};

export const SectorLink: React.FC<SectorLinkProps> = (props) => {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return <RouterSectorLink {...props} />;
  }
  return <SectorLinkBase {...props} navigate={null} />;
};

export default SectorLink;
