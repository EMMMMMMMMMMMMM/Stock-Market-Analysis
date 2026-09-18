import { useEffect, useState } from 'react';
import { SyncOutlined } from '@ant-design/icons';
import {
  fetchMarketBreadthData,
  type MarketBreadthFullData,
} from '../api/marketPanels';
import { SENTIMENT_STATE_DESC, getEnvironmentMeta } from '../core/marketBreadth';

interface Props {
  onRefreshTrigger?: () => void;
}

/** 数字千分位格式化 */
const fmtNum = (v: number) => Math.round(v).toLocaleString('zh-CN');

/**
 * 市场水温与环境状态全景卡（设计方案 v1.1 第四节、第十五节）
 * 包含：两市成交额相对强度、市场宽度、连板梯队高度、环境状态定性诊断
 */
export default function MarketEnvironmentPanel({ onRefreshTrigger }: Props) {
  const [data, setData] = useState<MarketBreadthFullData | null>(null);
  const [status, setStatus] = useState<'loading' | 'ok' | 'fail'>('loading');

  const load = () => {
    setStatus('loading');
    fetchMarketBreadthData()
      .then((res) => {
        setData(res);
        setStatus('ok');
      })
      .catch(() => {
        setStatus('fail');
      });
  };

  useEffect(() => {
    load();
    const timer = setInterval(load, 30_000);
    return () => clearInterval(timer);
  }, []);

  const handleRefresh = () => {
    load();
    onRefreshTrigger?.();
  };

  if (status === 'loading' && !data) {
    return (
      <div className="panel sec" style={{ padding: '24px 20px', textAlign: 'center', color: 'var(--text-faint)' }}>
        <SyncOutlined spin style={{ marginRight: 8 }} />
        <span>市场水温与全景数据加载中…</span>
      </div>
    );
  }

  if (status === 'fail' && !data) {
    return (
      <div className="panel sec" style={{ padding: '20px', textAlign: 'center' }}>
        <span style={{ color: 'var(--text-faint)', marginRight: 12 }}>市场水温拉取失败</span>
        <button className="ghost-btn" onClick={handleRefresh}>
          <SyncOutlined /> 重新拉取
        </button>
      </div>
    );
  }

  if (!data) return null;

  const envMeta = data.environment.label
    ? { label: data.environment.label, tagCls: data.environment.tagCls, desc: data.environment.desc }
    : getEnvironmentMeta(data.environment.state, data.volumeRatio.vr);
  const sentimentMeta = SENTIMENT_STATE_DESC[data.sentiment.state];

  return (
    <div className="panel sec" style={{ marginBottom: 16 }}>
      {/* 顶部标题与状态标签栏 */}
      <div className="sec-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span>市场水温与宏观环境全景</span>
          <span className={`tag ${envMeta.tagCls}`} title={envMeta.desc}>
            环境: {envMeta.label}
          </span>
          <span className={`tag ${sentimentMeta.tagCls}`} title={sentimentMeta.desc}>
            情绪: {sentimentMeta.label}
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: 12, color: 'var(--text-faint)' }}>
          <span>数据时间: {data.updatedAt} · 30s 自动刷新</span>
          <button className="ghost-btn" style={{ padding: '2px 8px', fontSize: 12 }} onClick={handleRefresh}>
            <SyncOutlined /> 刷新
          </button>
        </div>
      </div>

      {/* 三栏核心指标卡网格 */}
      <div className="stat-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)', marginTop: 12 }}>
        {/* 1. 成交量能与相对强度 */}
        <div className="stat-card" style={{ background: 'rgba(255, 255, 255, 0.02)' }}>
          <div className="stat-label">两市成交额</div>
          <div className="num stat-value" style={{ fontSize: 22, marginTop: 4 }}>
            {fmtNum(data.turnover)} <span style={{ fontSize: 13, fontWeight: 'normal' }}>亿元</span>
          </div>
          <div style={{ fontSize: 12, marginTop: 6, color: 'var(--text-faint)' }}>
            量能比:{' '}
            {data.volumeRatio.vr != null ? (
              <b className="num" style={{ color: data.volumeRatio.vr >= 1.1 ? 'var(--up-color)' : 'var(--down-color)' }}>
                {data.volumeRatio.vr}x
              </b>
            ) : (
              <span style={{ color: 'var(--text-faint)' }}>基准不足</span>
            )}
            <span style={{ marginLeft: 6 }}>({data.volumeRatio.desc})</span>
          </div>
        </div>

        {/* 2. 市场宽度与涨跌梯队 */}
        <div className="stat-card" style={{ background: 'rgba(255, 255, 255, 0.02)' }}>
          <div className="stat-label">市场宽度与涨跌</div>
          <div className="num stat-value" style={{ fontSize: 20, marginTop: 4 }}>
            <span className="up">{fmtNum(data.upCount)}</span>
            <span style={{ color: 'var(--text-faint)', margin: '0 6px' }}>:</span>
            <span className="down">{fmtNum(data.downCount)}</span>
            <span style={{ fontSize: 12, color: 'var(--text-faint)', marginLeft: 8 }}>
              ({(data.breadth.breadthRatio * 100).toFixed(0)}% 涨)
            </span>
          </div>
          <div style={{ fontSize: 12, marginTop: 6, color: 'var(--text-faint)' }}>
            大涨&gt;5%: <b className="num up">{fmtNum(data.breadth.strongRatio * data.breadth.totalCount)}</b>
            <span style={{ margin: '0 6px' }}>|</span>
            大跌&lt;-5%: <b className="num down">{fmtNum(data.breadth.weakRatio * data.breadth.totalCount)}</b>
          </div>
        </div>

        {/* 3. 连板高度与短线梯队 */}
        <div className="stat-card" style={{ background: 'rgba(255, 255, 255, 0.02)' }}>
          <div className="stat-label">涨停梯队与封板率</div>
          <div className="num stat-value" style={{ fontSize: 20, marginTop: 4 }}>
            <span className="up">涨停 {data.limitUpCount}</span>
            <span style={{ color: 'var(--text-faint)', margin: '0 6px' }}>/</span>
            <span className="down">跌停 {data.limitDownCount}</span>
          </div>
          <div style={{ fontSize: 12, marginTop: 6, color: 'var(--text-faint)' }}>
            炸板率:{' '}
            {data.sentiment.brokenBoardRate != null ? (
              <b className="num">{(data.sentiment.brokenBoardRate * 100).toFixed(1)}%</b>
            ) : (
              <span style={{ color: 'var(--text-faint)' }}>— (数据暂缺)</span>
            )}
            {data.limitTiers[0] && (
              <span style={{ marginLeft: 8 }}>· 最高板: <b className="num up">{data.limitTiers[0].top}</b></span>
            )}
          </div>
        </div>
      </div>

      {/* 底部：环境与情绪诊断依据事实陈述 */}
      <div style={{ marginTop: 12, padding: '8px 12px', background: 'rgba(255, 255, 255, 0.015)', borderRadius: 4, fontSize: 12 }}>
        <span style={{ color: 'var(--text-faint)', marginRight: 6 }}>💡 结构诊断依据:</span>
        <span>
          {[...data.environment.reasons, ...data.sentiment.reasons].slice(0, 3).join('；')}。
        </span>
      </div>
    </div>
  );
}
