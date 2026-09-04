/**
 * 风格轮动与对冲参考面板（Account 持仓汇总 tab 底部，设计方案「轮动分类自动归类与风格对冲参考面板」方案②）
 * 定位红线（写死）：资产层观察信息，非买卖信号、非操作指令——3P 结论「银行的价值在资产层不在信号层」
 * 的直接落地。不做推送、不做提醒、不联动任何交易规则。
 * 数据流：/api/rotation（引擎 15:12 落盘）+ /api/side-map（方案①缓存）+ 缓存缺失持仓股前端补拉 fetchSector；
 * 三态：rotation 不可用 → ①行降级文案（②③不受影响）；加载中 → 骨架；无持仓 → 由挂载方不渲染。
 * 数字口径红线：相关系数与组合收益为 3P 固定研究窗口（2026-07-01~09-03）实测，不计算滚动相关
 * （滚动窗口选择无回测依据，固定引用已验证窗口更诚实）。
 */
import { useEffect, useState } from 'react';
import type { PositionRow } from '../stores/account';
import { fetchSector } from '../api/market';
import { sellSideOf, sideSourceOf, type RotationState, type SideSource } from '../core/sellProtocol';
import DataStateView from './DataStateView';

/** 科技侧集中度高亮阈值 %（产品假设参数、非回测验证结论——仅决定 ③ 行是否高亮，集中声明于此） */
const TECH_CONCENTRATE = 50;

/** 3P 研究固定窗口实测数字（2026-07-01~09-03；引用时必须带窗口标注，不随实时数据变化） */
const P3 = {
  window: '2026-07-01~09-03',   // 研究窗口
  corr: -0.59,                   // 银行 ETF × 创业板 AI 同日相关
  combo: -6.1,                   // 50/50 组合同期收益 %
  pureTech: -26.0,               // 纯科技同口径收益 %
  drawdownCut: 20,               // 50/50 组合相对纯科技砍掉的同类回撤 pp
};

/** 单股侧别信息（来自 /api/side-map 缓存或前端补拉判定） */
export interface SideInfo {
  side: 'bank' | 'tech' | null;
  source: SideSource;
  industry: string | null;
}

/**
 * 三侧市值聚合：科技/银行/未分类侧市值合计与占比
 * 剔除 fallbackPrice 标的出分母（10 元兜底价会扭曲占比，行情恢复后自动回归）
 */
export function aggregateSides(positions: PositionRow[], sideMap: Record<string, SideInfo>) {
  let tech = 0, bank = 0, unclassified = 0, total = 0, noPrice = 0;
  for (const p of positions) {
    if (p.fallbackPrice) { noPrice++; continue; }
    total += p.market;
    const side = sideMap[p.code]?.side;
    if (side === 'tech') tech += p.market;
    else if (side === 'bank') bank += p.market;
    else unclassified += p.market;
  }
  const pct = (v: number) => (total > 0 ? +((v / total) * 100).toFixed(1) : 0);
  return { tech, bank, unclassified, total, noPrice, techPct: pct(tech), bankPct: pct(bank), unclassPct: pct(unclassified) };
}

/** 万元化金额展示（千位分隔，≥1 万折万保留 1 位） */
const fmtWan = (v: number) => (v >= 10000 ? `${(v / 10000).toFixed(1)} 万` : v.toLocaleString('zh-CN', { maximumFractionDigits: 0 }));

/** ① 当前轮动行文案（rotation 不可用时降级提示，②③ 不依赖 rotation 照常展示） */
function rotationText(rotation: RotationState | null | undefined): string {
  if (rotation == null) return '轮动数据未生成（引擎每交易日 15:12 计算，服务启动后次一交易日可用）';
  const sideText = rotation.side === 'bank' ? '银行侧' : rotation.side === 'tech' ? '科技侧' : '均衡（|动量差| ≤ 3%）';
  const rot = rotation.rot >= 0 ? `+${rotation.rot.toFixed(1)}` : rotation.rot.toFixed(1);
  return `${sideText}（20 日动量差 ${rot}% · 银行 ${rotation.bankMom >= 0 ? '+' : ''}${rotation.bankMom.toFixed(1)}% / 科技 ${rotation.techMom >= 0 ? '+' : ''}${rotation.techMom.toFixed(1)}%，数据日期 ${rotation.date} · 引擎每交易日 15:12 更新）`;
}

/** 持仓侧别集合（仅 code 相关，避免 30s 行情轮询引起 positions 引用变化触发重复拉取） */
export default function SideHedgePanel({ positions }: { positions: PositionRow[] }) {
  const codesKey = positions.map((p) => p.code).join(',');
  const [rotation, setRotation] = useState<RotationState | null | undefined>(undefined); // undefined=加载中
  const [sideInfo, setSideInfo] = useState<Record<string, SideInfo>>({});
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!codesKey) return;
    let cancelled = false;
    setReady(false);
    const codes = codesKey.split(',');
    const jobs: Promise<void>[] = [
      fetch('/api/rotation')
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (!cancelled) setRotation(d?.current ?? null); })
        .catch(() => { if (!cancelled) setRotation(null); }),
      (async () => {
        const cache: Record<string, SideInfo> = {};
        try {
          const r = await fetch('/api/side-map');
          const j = r.ok ? await r.json() : null;
          if (j?.stocks) Object.assign(cache, j.stocks);
        } catch { /* 缓存不可用走补拉兜底 */ }
        // 缓存缺失的持仓股并行补拉（仅持仓数只，量级可忽略；失败回退代码映射现状）
        await Promise.all(codes.filter((c) => !cache[c]).map(async (code) => {
          try {
            const s = await fetchSector(code);
            const ind = s.industry || undefined;
            cache[code] = { side: sellSideOf(code, ind), source: sideSourceOf(code, ind), industry: s.industry || null };
          } catch {
            cache[code] = { side: sellSideOf(code), source: sideSourceOf(code), industry: null };
          }
        }));
        if (!cancelled) setSideInfo(cache);
      })(),
    ];
    Promise.all(jobs).finally(() => { if (!cancelled) setReady(true); });
    return () => { cancelled = true; };
  }, [codesKey]);

  if (!positions.length) return null;
  const agg = aggregateSides(positions, sideInfo);
  const techHot = agg.techPct >= TECH_CONCENTRATE;

  return (
    <div className="panel sec" style={{ marginTop: 14 }}>
      <div className="sec-title">
        风格轮动与对冲参考
        <span className="tag tag-warn">观察层</span>
        <span className="tag">非买卖信号</span>
      </div>
      {!ready ? (
        <DataStateView state="loading" onRetry={() => {}} />
      ) : (
        <>
          <div className="proto-rows">
            <div className="proto-row">
              <span className="proto-k">当前轮动</span>
              <span className="proto-v">{rotationText(rotation)}</span>
            </div>
            <div className="proto-row">
              <span className="proto-k">持仓集中度</span>
              <span className="proto-v">
                科技侧 <b className={`num ${techHot ? 'up' : ''}`}>{agg.techPct}%</b>（{fmtWan(agg.tech)}）
                {' '}· 银行侧 <span className="num">{agg.bankPct}%</span>
                {' '}· 未分类 <span className="num">{agg.unclassPct}%</span>
                {agg.noPrice > 0 && <span className="tag tag-warn" style={{ marginLeft: 8 }}>{agg.noPrice} 只无行情未计入</span>}
              </span>
            </div>
          </div>
          {techHot && (
            <div className="proto-v" style={{ fontSize: 12, color: 'var(--warn)', margin: '2px 0 0 72px' }}>
              ▍科技侧集中度 ≥ {TECH_CONCENTRATE}%，风格单边暴露偏高
            </div>
          )}
          <div className={`hedge-box${techHot ? ' hot' : ''}`}>
            {agg.techPct >= TECH_CONCENTRATE ? (
              <>对冲参考：银行 ETF 与创业板 AI 近 3 个月同日相关 <b className="num">{P3.corr}</b>（{P3.window} 窗口实测）；
                同期 50/50 组合 <b className="num">{P3.combo}%</b> vs 纯科技 <b className="num">{P3.pureTech}%</b>。
                若以银行 ETF 对冲部分科技敞口，可参考砍掉约 <b className="num">{P3.drawdownCut}pp</b> 同类回撤。</>
            ) : agg.bankPct >= TECH_CONCENTRATE ? (
              <>对冲参考：当前无对冲腿参考——轮动在银行侧时科技 ETF 反向参考意义弱，且 3P 仅验证了「科技持仓用银行对冲」的方向，不编造对称数字。</>
            ) : (
              <>对冲参考：科技/银行侧集中度均未过 {TECH_CONCENTRATE}%，暂无单边对冲需求；两侧结构失衡时此处给出 3P 固定窗口参考数字。</>
            )}
          </div>
          <p className="proto-note">
            警示：负相关为本轮风格切换产物，risk-on 段会衰减甚至转正，对冲比率不可静态沿用，须滚动监测（引擎每日更新动量差）。
            本面板为资产配置观察信息，非买卖信号（3P 研究结论：银行的价值在资产层不在信号层）。
          </p>
        </>
      )}
    </div>
  );
}
