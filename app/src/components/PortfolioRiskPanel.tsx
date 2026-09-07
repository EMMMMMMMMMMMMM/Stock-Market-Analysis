/**
 * 组合层监控面板（L0 观察层，设计方案「组合层监控与行业地位面板」）
 * 三栏等高：① 并发持仓（回测基线水位条）② 有效独立仓（点阵换算 + 并发预演）
 * ③ 行业分布与个股地位（龙头/头部徽标，东财板块总市值排名）
 * 定位红线：观察信息非买卖信号，不联动任何交易规则；诊断基线固定引用 2026-09-07
 * 实测值（ρ=0.34 等）不随实时变化——滚动窗口无回测依据（同 SideHedgePanel 口径红线）。
 */
import { useEffect, useState } from 'react';
import type { PositionRow } from '../stores/account';
import { DIAG_BASELINE, effectivePositions, rankBadgeOf, statusLevelOf } from '../core/portfolioRisk';
import { resolveHoldingsIndustry, type HoldingIndustry } from '../api/industryRank';
import DataStateView from './DataStateView';

/** 无行业概念组的展示名（ETF / 行业解析失败，不参与扎堆判定） */
const UNCLASSIFIED = 'ETF/未分类';

/** 状态元信息（level 决定状态条左缘色点与标签色） */
const STATUS_META: Record<string, { label: string; cls: 'ok' | 'watch' | 'warn' }> = {
  ok: { label: '正常', cls: 'ok' },
  watch: { label: '关注', cls: 'watch' },
  warn: { label: '警示', cls: 'warn' },
};

/** 持仓点阵 → 有效仓点阵（floor 实心 + 余数半透明，直观呈现分散度边际递减） */
function DotRow({ n, eff }: { n: number; eff: number }) {
  const full = Math.floor(eff + 1e-9);
  const frac = eff - full;
  return (
    <span className="prf-dots">
      {Array.from({ length: n }, (_, i) => <i key={`h${i}`} className="prf-d" />)}
      <span className="prf-arrow">→</span>
      {Array.from({ length: full }, (_, i) => <i key={`e${i}`} className="prf-d e" />)}
      {frac > 0.1 && <i className="prf-d e p" />}
    </span>
  );
}

export default function PortfolioRiskPanel({ positions }: { positions: PositionRow[] }) {
  const codesKey = positions.map((p) => p.code).join(',');
  const [data, setData] = useState<Record<string, HoldingIndustry> | null>(null); // null=加载中
  const [failed, setFailed] = useState(false);
  const [previewN, setPreviewN] = useState<number | null>(null);

  useEffect(() => {
    if (!codesKey) return;
    let cancelled = false;
    setData(null); setFailed(false); setPreviewN(null);
    resolveHoldingsIndustry(codesKey.split(','))
      .then((d) => { if (!cancelled) setData(d); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [codesKey]);

  if (!positions.length) return null;

  const concurrent = positions.length;
  const effective = effectivePositions(concurrent, DIAG_BASELINE.rho);

  // 行业分组（按持仓数降序；无行业组排最后不参与扎堆判定）
  const groupMap = new Map<string, PositionRow[]>();
  for (const p of positions) {
    const key = data?.[p.code]?.industry || UNCLASSIFIED;
    if (!groupMap.has(key)) groupMap.set(key, []);
    groupMap.get(key)!.push(p);
  }
  const groups = [...groupMap.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const industryGroups = groups.filter(([k]) => k !== UNCLASSIFIED);
  const maxIndustryCount = industryGroups[0]?.[1].length ?? 0;
  const crowded = industryGroups.filter(([, v]) => v.length >= 2);

  const status = statusLevelOf({ concurrent, effective, maxIndustryCount });
  const meta = STATUS_META[status];

  // 状态触发原因（观察提示，不含操作建议）
  const reasons: string[] = [];
  if (concurrent >= 10) reasons.push(`并发持仓 ${concurrent} 只 ≥ 10`);
  if (maxIndustryCount >= 3) reasons.push(`单行业 ${maxIndustryCount} 只 ≥ 3`);
  if (crowded.length > 0 && maxIndustryCount < 3) reasons.push(crowded.map(([k, v]) => `${k} ${v.length} 只扎堆`).join('、'));
  if (effective < 2) reasons.push(`有效独立仓 ${effective.toFixed(1)} 只 < 2`);
  if (reasons.length === 0) reasons.push(`无行业扎堆，有效独立仓 ${effective.toFixed(1)} 只 ≥ 2`);

  // 并发预演与水位条
  const showN = previewN ?? concurrent;
  const showEff = effectivePositions(showN, DIAG_BASELINE.rho);
  const axisMax = Math.max(DIAG_BASELINE.p90, concurrent) * 1.1;
  const posOf = (v: number) => `${Math.min(100, (v / axisMax) * 100)}%`;

  const maxGroupCount = groups[0]?.[1].length ?? 1;

  return (
    <div className="panel sec" style={{ marginTop: 14 }}>
      <div className="sec-title">
        组合层监控
        <span className="tag tag-warn">观察层</span>
        <span className="tag">非买卖信号</span>
      </div>
      {failed ? (
        <DataStateView state="fail" onRetry={() => {
          setFailed(false);
          resolveHoldingsIndustry(codesKey.split(',')).then(setData).catch(() => setFailed(true));
        }} />
      ) : !data ? (
        <DataStateView state="loading" onRetry={() => {}} />
      ) : (
        <>
          <div className="prf-grid">
            {/* ① 并发持仓 */}
            <div className="prf-block">
              <div className="prf-cap">并发持仓</div>
              <div className="prf-big">{concurrent} <em>只</em></div>
              <div className="prf-track">
                <i className="prf-fill" style={{ width: posOf(concurrent) }} />
                <span className="prf-cur" style={{ left: posOf(concurrent) }} />
                <i className="prf-tick" style={{ left: posOf(DIAG_BASELINE.median) }} />
                <i className="prf-tick" style={{ left: posOf(DIAG_BASELINE.mean) }} />
                <i className="prf-tick" style={{ left: posOf(DIAG_BASELINE.p90) }} />
              </div>
              <div className="prf-cap">回测基线刻度：中位 {DIAG_BASELINE.median} · 均值 {DIAG_BASELINE.mean} · P90 {DIAG_BASELINE.p90}（15 年诊断实测）</div>
            </div>
            {/* ② 有效独立仓 */}
            <div className="prf-block">
              <div className="prf-cap">有效独立仓 <span className="prf-cap-r">N÷(1+(N−1)×ρ) · ρ={DIAG_BASELINE.rho} 池中位实测</span></div>
              <div className="prf-big">{effective.toFixed(1)} <em>只</em></div>
              <DotRow n={showN} eff={showEff} />
              <div className="prf-btns">
                <span className="prf-cap-r">并发预演</span>
                {[0, 3, 5, 8, 12].map((n) => (
                  <button key={n} type="button" className={`prf-btn${(n === 0 ? previewN === null : previewN === n) ? ' on' : ''}`}
                    onClick={() => setPreviewN(n === 0 ? null : n)}>
                    {n === 0 ? '当前' : n}
                  </button>
                ))}
              </div>
            </div>
            {/* ③ 行业分布与地位 */}
            <div className="prf-block">
              <div className="prf-cap">行业分布与个股地位 <span className="prf-cap-r">行业内总市值排名</span></div>
              {groups.map(([name, rows]) => {
                const isInd = name !== UNCLASSIFIED;
                return (
                  <div key={name} className="prf-indgrp">
                    <div className={`prf-ind${isInd && rows.length >= 2 ? ' hot' : ''}`}>
                      <span className="prf-ind-name" title={isInd ? name : 'ETF 或行业解析失败，不计入扎堆判定'}>{name}</span>
                      <span className="prf-ind-bar"><i style={{ width: `${(rows.length / maxGroupCount) * 100}%` }} /></span>
                      <span className="prf-ind-n">{rows.length} 只</span>
                      {isInd && rows.length >= 2 && <span className="tag tag-warn prf-ind-tag">扎堆</span>}
                    </div>
                    <div className="prf-stocks">
                      {rows.map((p) => {
                        const m = data[p.code]?.member;
                        const badge = m ? rankBadgeOf(m.rank) : null;
                        return (
                          <span key={p.code} className="prf-stock">
                            {p.name}
                            {m && (
                              <em className={`prf-badge${badge === '龙头' ? ' top' : ''}`}
                                title={m.total > 0 ? `行业内总市值第 ${m.rank} / ${m.total} 名` : `行业内总市值第 ${m.rank} 名`}>
                                {badge ?? `第${m.rank}`}
                              </em>
                            )}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
          {/* 状态条 */}
          <div className={`prf-status ${meta.cls}`}>
            <b>{meta.label}</b>
            <span>{reasons.join(' · ')}{effective < 2 && concurrent > 1 && '，表面分散实际趋同'}</span>
          </div>
          <p className="proto-note">
            口径：ρ 与并发基线为 2026-09-07 组合层诊断实测（49 股 15 年、简化口径，固定引用）；行业地位为东财板块总市值排名（龙头=第 1、头部=2~5）。
            本面板为观察层信息，不产生任何交易规则；并发上限等行业约束须另行立项、先过 IS/OOS 双段检验。
          </p>
        </>
      )}
    </div>
  );
}
