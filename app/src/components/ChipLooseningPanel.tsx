/**
 * 高位量价结构拆解（纯解释工具，非预警信号）
 * 基于 chipLoosening.ts 五因子评分，用大白话展示量价结构特征。
 * 放在"顶背离与顶部形态"面板内作为可折叠子区块。
 * 硬约束：标题不使用"预警"/"筹码松动"措辞；不暗示主力行为或真实账户筹码。
 */
import { useState } from 'react';
import type { ChipLooseningSignal, ChipLooseningFactor, ChipLooseningState } from '../core/chipLoosening';

interface Props {
  signal: ChipLooseningSignal | null;
  /** 数据未就绪时的提示文案（加载中/失败/数据不足/不支持标的） */
  stateText?: string;
  /** 当前页签（分时/日K/周K/月K/年K），用于标注"来自日K" */
  period: string;
}

/** 状态 → 大白话标签 */
const STATE_LABEL: Record<ChipLooseningState, string> = {
  none: '结构正常',
  watch: '交换加速',
  warning: '承接变弱',
  confirmed: '持续异常',
};

/** 状态 → 配色 */
const STATE_COLOR: Record<ChipLooseningState, string> = {
  none: '#8b93a7',
  watch: '#f5c518',
  warning: '#ff8a4c',
  confirmed: '#f6465d',
};

/** 因子 key → 大白话解释（因子名已在 core 里设好，这里补充人话版） */
const FACTOR_PLAIN: Record<string, string> = {
  A: '最近5天成交量明显放大，说明高位换手加快',
  B: '虽然放量但价格涨不动，买盘效率在下降',
  C: '连续几天收盘偏弱、留上影线，说明上方抛压不轻',
  D: '近期成交集中在高位，成本重心在上移',
  E: '价格开始走弱，确认前面的异常不是偶然',
};

/** 分数段 → 一句话总结 */
function scoreSummary(score: number): string {
  if (score >= 70) return '量价结构异常比较明显，高位交换活跃且承接效率下降';
  if (score >= 50) return '有一些高位交换加速的迹象，但还不算特别突出';
  if (score >= 30) return '量价结构略有异常，值得留意但不必过度解读';
  return '当前量价结构没有明显异常';
}

export default function ChipLooseningPanel({ signal, stateText, period }: Props) {
  const [open, setOpen] = useState(true);
  const hasData = signal != null && signal.dataQuality.quality === 'ok';
  const isUnsupported = signal != null
    && (signal.dataQuality.quality === 'insufficient' || signal.dataQuality.quality === 'invalid')
    && !stateText;

  return (
    <div className="cl-section">
      <div className="cl-header" onClick={() => setOpen(v => !v)}>
        <span className="cl-title">高位量价结构拆解</span>
        <span className="cl-fold">{open ? '收起' : '展开'}</span>
      </div>

      {!hasData ? (
        <div className="res-empty">
          {stateText
            ?? (isUnsupported
              ? signal.dataQuality.quality === 'insufficient'
                ? '日K数据不够（至少需要 120 根），暂时没法算'
                : '该股数据有问题，算不了'
              : '暂无数据')}
        </div>
      ) : open && signal ? (
        <div className="cl-body">
          {/* 状态 + 分数 */}
          <div className="cl-head">
            <span
              className="cl-state"
              style={{ color: STATE_COLOR[signal.state], borderColor: STATE_COLOR[signal.state] }}
            >
              {STATE_LABEL[signal.state]}
            </span>
            <div className="cl-score">
              <b className="num">{signal.score}</b>
              <span className="cl-score-unit">/100</span>
            </div>
            <span className="cl-asof">
              截至 {signal.asOf}
              {period !== 'day' ? '（来自日K）' : ''}
            </span>
          </div>

          {/* 一句话总结 */}
          <div className="cl-summary">{scoreSummary(signal.score)}</div>

          {/* 因子明细：只要有因子得分大于 0，即展示得分条（纯解释工具定位：即便是结构正常，只要有细项得分也允许展开查看） */}
          {signal.factors.some((f: ChipLooseningFactor) => f.score > 0) && (
            <div className="cl-factors">
              {signal.factors.map((f: ChipLooseningFactor) => (
                f.score > 0 ? (
                  <div key={f.key} className="cl-factor">
                    <div className="cl-factor-head">
                      <span className="cl-factor-name">{f.name}</span>
                      <span className="num cl-factor-score">{f.score}/{f.maxScore}</span>
                    </div>
                    <div className="cl-factor-bar">
                      <div
                        className="cl-factor-fill"
                        style={{
                          width: `${(f.score / f.maxScore) * 100}%`,
                          background: f.score / f.maxScore >= 0.7 ? '#f6465d' : f.score / f.maxScore >= 0.4 ? '#ff8a4c' : '#8b93a7',
                        }}
                      />
                    </div>
                    <div className="cl-factor-plain">{FACTOR_PLAIN[f.key] ?? f.detail}</div>
                  </div>
                ) : null
              ))}
            </div>
          )}

          {/* 日期信息 */}
          {(signal.detectedAt || signal.confirmedAt) && (
            <div className="cl-dates num">
              {signal.detectedAt && <span>最早发现 {signal.detectedAt}</span>}
              {signal.confirmedAt && <span>确认于 {signal.confirmedAt}</span>}
              {signal.historyTruncated && <span>（数据截断，实际可能更早）</span>}
            </div>
          )}

          {/* 成本带 */}
          {signal.costBand && (
            <div className="cl-cost num">
              近20日成交成本区间 {signal.costBand.low.toFixed(2)} ~ {signal.costBand.high.toFixed(2)}，重心 {signal.costBand.center.toFixed(2)}
            </div>
          )}

          {/* 免责声明 */}
          <div className="cl-disclaimer">
            这只是根据成交量和价格推算出来的结构特征，不代表真实的主力持仓变化，也不会自动触发任何买卖操作。
          </div>
        </div>
      ) : (
        /* 折叠态：一行摘要 */
        signal && (
          <div className="cl-collapsed">
            <span style={{ color: STATE_COLOR[signal.state] }}>{STATE_LABEL[signal.state]}</span>
            <span className="num">{signal.score}分</span>
            <span className="cl-asof">截至 {signal.asOf}</span>
          </div>
        )
      )}
    </div>
  );
}
