/**
 * 个股与 ETF 板块归属与上下游产业链面板 (components/StockSectorChainPanel.tsx)
 * 职责：
 * 1. 组合呈现所属板块、概念与真实板块今日涨跌幅 (AC001, AC002)
 * 2. 行业与概念标签统一复用 SectorLink，支持路由跳转与键盘交互 (AC003)
 * 3. 产业链环节深度复用 SectorLink，命中板块后可导航 (AC003)
 * 4. 宽基 ETF 展示跟踪指数行情入口，不强行生成细分产业链 (AC001)
 * 5. 主题 ETF 明确区分标的跟踪指数与关联主题赛道 (AC001)
 * 6. 完备三态：加载骨架 / 真实数据 / 失败重试
 */
import React, { useMemo } from 'react';
import { Skeleton, Button, Alert } from 'antd';
import { ReloadOutlined, InfoCircleOutlined } from '@ant-design/icons';
import { Link, useInRouterContext } from 'react-router-dom';
import { SectorLink } from './SectorLink';
import { resolveEtfRelation } from '../core/sectorNavigation';
import type { ChainResult, ChainNode } from '../core/sector';

/** 系统支持直接跳转指数行情的标准代码集合 (如 sh000300, sz399006 等) */
const SUPPORTED_INDEX_CODES = new Set([
  'sh000300',
  'sz399006',
  'sh000688',
  'sh000905',
  'sh000016',
]);

export interface StockSectorChainPanelProps {
  /** 股票或 ETF 代码（如 "600519" 或 "515050"） */
  stockCode: string;
  /** 股票或 ETF 名称 */
  stockName: string;
  /** 是否为 ETF */
  isEtf?: boolean;
  /** 所属行业名称 */
  industry?: string | null;
  /** 所属概念列表 */
  concepts?: string[];
  /** 真实板块今日涨跌幅（缺失为 null，严禁以 0 伪造） */
  sectorChangePct?: number | null;
  /** 行业/概念数据加载状态 */
  sectorStatus?: 'loading' | 'success' | 'error';
  /** 行业/概念加载失败时的错误信息 */
  sectorError?: string | null;
  /** 重试拉取板块信息回调 */
  onRetrySector?: () => void;
  /** 已加载的产业链数据结果 */
  chainLoaded?: ChainResult | null;
  /** 产业链节点阶段列表 */
  chain?: ChainNode[];
  /** 产业链加载中标志 */
  chainLoading?: boolean;
}

export const StockSectorChainPanel: React.FC<StockSectorChainPanelProps> = ({
  stockCode,
  stockName,
  isEtf = false,
  industry,
  concepts = [],
  sectorChangePct,
  sectorStatus = 'success',
  sectorError,
  onRetrySector,
  chainLoaded,
  chain = [],
  chainLoading = false,
}) => {
  // 检测当前是否处于 React Router 上下文（支持 SPA 路由或测试/静态环境兜底）
  const inRouter = useInRouterContext();

  // 解析 ETF 关系（宽基 vs 主题 vs 未收录）
  const etfRelation = useMemo(() => {
    if (!isEtf) return null;
    return resolveEtfRelation(stockCode, stockName);
  }, [isEtf, stockCode, stockName]);

  // 板块归属三态渲染（ETF 标的专属视图，不再渲染个股口径的行业与概念空态）
  const renderSectorSection = () => {
    if (isEtf) return null;

    if (sectorStatus === 'loading') {
      return (
        <div style={{ padding: '8px 0' }}>
          <Skeleton active paragraph={{ rows: 1 }} />
        </div>
      );
    }

    if (sectorStatus === 'error') {
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0' }}>
          <span className="tag tag-warn">板块数据获取失败</span>
          {sectorError && (
            <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>({sectorError})</span>
          )}
          {onRetrySector && (
            <Button
              type="link"
              size="small"
              icon={<ReloadOutlined />}
              onClick={onRetrySector}
              style={{ padding: 0 }}
            >
              重试
            </Button>
          )}
        </div>
      );
    }

    // 成功态：展示行业、概念与板块今日涨跌幅
    return (
      <div className="sector-badges" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        {industry && (
          <SectorLink
            name={industry}
            className="tag tag-accent"
            title={`所属行业：${industry}`}
          />
        )}
        {concepts.map((c) => (
          <SectorLink
            key={c}
            name={c}
            className="tag"
            style={{ background: 'rgba(255, 255, 255, 0.05)' }}
          />
        ))}
        {!industry && concepts.length === 0 && (
          <span style={{ fontSize: 12, color: 'var(--text-dim)' }}>暂无所属行业与概念</span>
        )}
        {/* 板块今日涨跌幅：缺失显示“—”，绝不补0 */}
        <span
          className={`num sector-pct ${
            sectorChangePct != null
              ? sectorChangePct > 0
                ? 'up'
                : sectorChangePct < 0
                  ? 'down'
                  : 'flat'
              : 'flat'
          }`}
          style={{ marginLeft: 4, fontSize: 12 }}
        >
          板块今日{' '}
          {sectorChangePct != null
            ? `${sectorChangePct >= 0 ? '+' : ''}${sectorChangePct.toFixed(2)}%`
            : '—'}
        </span>
      </div>
    );
  };

  // ETF 跟踪指数与关联板块说明卡
  const renderEtfInfo = () => {
    if (!etfRelation) return null;

    return (
      <div
        style={{
          marginTop: 12,
          padding: '10px 14px',
          background: 'rgba(76, 141, 255, 0.05)',
          border: '1px solid rgba(76, 141, 255, 0.2)',
          borderRadius: 6,
          fontSize: 12,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
          <InfoCircleOutlined style={{ color: 'var(--accent)' }} />
          <span style={{ fontWeight: 600, color: 'var(--text)' }}>
            {etfRelation.relationType === 'broad_index'
              ? '宽基指数跟踪'
              : etfRelation.relationType === 'theme_index'
                ? '主题 ETF 标的'
                : 'ETF 关联信息'}
          </span>
          {etfRelation.isVerified ? (
            <span className="tag tag-sm tag-accent">官方资料核验</span>
          ) : (
            <span className="tag tag-sm tag-neutral">未官方核验</span>
          )}
        </div>

        {etfRelation.targetIndex && (() => {
          const prefix = (etfRelation.targetIndex.marketPrefix || '').toLowerCase();
          const fullCode = `${prefix}${etfRelation.targetIndex.code}`;
          const isRouteSupported = (prefix === 'sh' || prefix === 'sz') && SUPPORTED_INDEX_CODES.has(fullCode);

          return (
            <div style={{ color: 'var(--text-dim)', marginTop: 4 }}>
              跟踪指数：
              {isRouteSupported ? (
                inRouter ? (
                  <Link
                    to={`/stock/${fullCode}`}
                    style={{
                      color: 'var(--accent)',
                      marginLeft: 4,
                      fontWeight: 600,
                      textDecoration: 'underline',
                    }}
                  >
                    {etfRelation.targetIndex.name} ({etfRelation.targetIndex.code})
                  </Link>
                ) : (
                  <a
                    href={`/stock/${fullCode}`}
                    style={{
                      color: 'var(--accent)',
                      marginLeft: 4,
                      fontWeight: 600,
                      textDecoration: 'underline',
                    }}
                  >
                    {etfRelation.targetIndex.name} ({etfRelation.targetIndex.code})
                  </a>
                )
              ) : (
                <b style={{ color: 'var(--text)', marginLeft: 4 }}>
                  {etfRelation.targetIndex.name} ({etfRelation.targetIndex.code})
                  <span style={{ fontSize: 12, color: 'var(--text-faint)', fontWeight: 'normal', marginLeft: 6 }}>
                    （指数行情暂未直接收录）
                  </span>
                </b>
              )}
            </div>
          );
        })()}

        {etfRelation.themeSectorKeywords && etfRelation.themeSectorKeywords.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
            <span style={{ color: 'var(--text-dim)' }}>关联主题赛道：</span>
            {etfRelation.themeSectorKeywords.map((kw) => (
              <SectorLink key={kw} name={kw} className="tag tag-accent" />
            ))}
          </div>
        )}

        {etfRelation.notice && (
          <div style={{ color: 'var(--text-faint)', marginTop: 4 }}>{etfRelation.notice}</div>
        )}
      </div>
    );
  };

  // 产业链区块渲染（区分宽基与候选主题 ETF）
  const renderChainFlow = () => {
    // 宽基或未建立产业链映射的 ETF
    if (etfRelation && !etfRelation.hasChain) {
      if (etfRelation.relationType === 'broad_index') {
        return (
          <div style={{ marginTop: 12 }}>
            <Alert
              type="info"
              showIcon
              title="宽基指数无需细分产业链"
              description="该标的为宽基综合指数 ETF（如沪深300/创业板指），成分股覆盖多行业全市场，请参考上方跟踪指数及持仓分布。"
            />
          </div>
        );
      }
      return (
        <div style={{ marginTop: 12 }}>
          <Alert
            type="info"
            showIcon
            title="暂无产业链映射"
            description="该 ETF 尚未建立官方产业链映射，可参考上方候选主题检索。"
          />
        </div>
      );
    }

    return (
      <>
        <div className="chain-head" style={{ marginTop: 14, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span className="chain-label" style={{ fontWeight: 600 }}>上下游产业链</span>
          {chainLoaded && (
            <span
              className={`tag ${
                chainLoaded.source === 'ai'
                  ? 'tag-accent'
                  : chainLoaded.source === 'local'
                    ? ''
                    : 'tag-warn'
              }`}
            >
              {chainLoaded.source === 'ai'
                ? 'AI 生成'
                : chainLoaded.source === 'local'
                  ? '本地字典'
                  : '兜底'}
            </span>
          )}
        </div>

        {chainLoading ? (
          <div style={{ padding: '16px 0' }}>
            <Skeleton active paragraph={{ rows: 2 }} />
          </div>
        ) : chain.length === 0 ? (
          <div className="placeholder-box" style={{ padding: 16, marginTop: 8 }}>
            <p>
              {chainLoaded?.source === 'fallback' || chainLoaded?.chain?.length === 0
                ? '暂未匹配到上下游产业链数据'
                : '产业链检索中…'}
            </p>
          </div>
        ) : (
          <div className="chain-flow" style={{ marginTop: 8 }}>
            {chain.map((node, i) => (
              <div className="chain-node" key={node.stage}>
                <div className="chain-stage">{node.stage}</div>
                <div className="chain-title">{node.title}</div>
                <div className="chain-items" style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {node.items.map((it) => (
                    <SectorLink
                      key={it}
                      name={it}
                      className="chain-item"
                      style={{ cursor: 'pointer' }}
                    />
                  ))}
                </div>
                {i < chain.length - 1 && <div className="chain-arrow">→</div>}
              </div>
            ))}
          </div>
        )}
      </>
    );
  };

  return (
    <section className="panel sec stock-sector-chain-panel" style={{ marginBottom: 16 }}>
      {/* 顶部标题区（保持左对齐，防止 ::before 装饰条撕裂） */}
      <div className="sec-title" style={{ display: 'flex', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>{isEtf ? 'ETF 标的指数与关联赛道' : '板块归属与上下游产业链'}</span>
          <span
            className={`tag ${
              sectorStatus === 'success'
                ? 'tag-accent'
                : sectorStatus === 'error'
                  ? 'tag-warn'
                  : ''
            }`}
          >
            {sectorStatus === 'success'
              ? '真实'
              : sectorStatus === 'error'
                ? '获取失败'
                : '加载中'}
          </span>
        </div>
      </div>

      {/* 板块与概念徽章 */}
      {renderSectorSection()}

      {/* ETF 特性信息 */}
      {renderEtfInfo()}

      {/* 上下游产业链流程 */}
      {renderChainFlow()}
    </section>
  );
};

export default StockSectorChainPanel;
