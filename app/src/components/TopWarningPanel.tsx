/**
 * 登顶概率评分面板（V4.2 P2）：五因子加权评分可视化
 * 概率大数字 + 四档等级徽标 + 因子分解（权重/得分条/命中详情）+ 操作建议；
 * 可折叠（默认展开）；数据三态由调用方以 stateText 传入（与压力位卡片同款提示风格）
 */
import { useState } from 'react';
import type { TopSignal } from '../core/top_scoring';

/** 等级配色：低绿（安全）/ 中黄 / 高橙 / 极高红 */
const GRADE_COLOR: Record<TopSignal['grade'], string> = {
  '低': '#22c55e',
  '中': '#f5c518',
  '高': '#ff8a4c',
  '极高': '#f6465d',
};

interface Props {
  signal: TopSignal | null;
  /** 数据未就绪时的提示文案（加载中/失败/样本不足），signal 非空时忽略 */
  stateText?: string;
}

export default function TopWarningPanel({ signal, stateText }: Props) {
  const [open, setOpen] = useState(true);
  const showData = signal != null && signal.factors.length > 0;

  return (
    <section id="top-warning" className="panel sec" style={{ marginBottom: 16 }}>
      <div className="sec-title">
        登顶概率评分
        <span className="tag tag-warn">V4.2 P2</span>
        <span className="tw-sub">形态30% · 压力位20% · 背离20% · 动量15% · 量能15%</span>
        {showData && (
          <button
            type="button"
            className="tw-fold"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
          >
            {open ? '收起' : '展开'}
          </button>
        )}
      </div>
      {!showData ? (
        <div className="res-empty">{stateText ?? '暂无评分数据'}</div>
      ) : signal && open ? (
        <div className="tw-body">
          <div className="tw-head">
            <div className="tw-score">
              <b className="num">{signal.probability}</b>
              <span className="tw-score-unit">/100</span>
            </div>
            <span className="tw-grade" style={{ color: GRADE_COLOR[signal.grade], borderColor: GRADE_COLOR[signal.grade] }}>
              {signal.grade}
            </span>
            <div className="tw-momentum" title={`动量状态：${signal.momentum}`}>{signal.momentum}</div>
          </div>
          <div className="tw-factors">
            {signal.factors.map((f) => (
              <div key={f.key} className="tw-factor">
                <span className="tw-f-name">{f.name}</span>
                <span className="num tw-f-weight">{Math.round(f.weight * 100)}%</span>
                <div className="tw-f-bar">
                  <div
                    className="tw-f-fill"
                    style={{ width: `${f.score}%`, background: f.score >= 60 ? '#f6465d' : f.score >= 30 ? '#ff8a4c' : '#8b93a7' }}
                  />
                </div>
                <span className="num tw-f-score">{f.score}</span>
                <span className="tw-f-detail">{f.detail}</span>
              </div>
            ))}
          </div>
          <div className="tw-suggestion">
            <span className="tw-sug-label">操作建议</span>
            {signal.suggestion}
            <span className="tw-sug-note num">持仓风险预警 · 非做空指令 · 与 V4.1 信号不互斥</span>
          </div>
        </div>
      ) : (
        <div className="res-empty">{signal ? `登顶概率 ${signal.probability}（${signal.grade}）· ${signal.suggestion}` : ''}</div>
      )}
    </section>
  );
}
