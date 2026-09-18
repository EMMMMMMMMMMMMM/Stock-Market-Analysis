import { useEffect, useMemo, useRef, useState } from 'react';
import { InputNumber, Select } from 'antd';
import { SyncOutlined } from '@ant-design/icons';
import { usePositionConfig, tierSizeOf } from '../stores/position';
import { useAccount } from '../stores/account';
import { fetchQuotes, fetchKLine } from '../api/market';
import { atrSeries, atrRatioOf, engineWeeklySignals, isEtfCode, tier41, type Tier41 } from '../core/indicators';

/**
 * 单股仓位计算器（P3-2）
 * - ATR 风险预算法：建议股数 = ⌊(账户资金 × 单笔风险上限%) ÷ (入场价 − 止损价)⌋，向下取整到整百股（1 手）
 * - 分级口径对照：V4.1 分级系数（用户可覆盖）× 账户资金 ÷ 入场价
 * - 止损缺省 = 入场价 − 2.5×周ATR（与引擎初始止损同口径；有引擎持仓时预填其止损线）
 */
export interface SizerInputs {
  code?: string;
  name?: string;
  price?: number | null;   // 预填入场价（现价）
  atr?: number | null;     // 周K ATR14
  stop?: number | null;    // 预填止损价（引擎持仓止损线优先）
  tier?: Tier41 | null;    // V4.1 分级（分级口径对照）
}

/** 计算器主体：给定预填值的纯表单 + 实时输出 */
export default function PositionSizer({ code, name, price, atr, stop, tier }: SizerInputs) {
  const cfg = usePositionConfig();
  const accounts = useAccount((s) => s.accounts);
  const accountsTotal = accounts.reduce((a, x) => a + x.total, 0);
  const capital = cfg.capital ?? accountsTotal;

  // 本地可调输入：仅预填值「从无到有」时采纳一次，避免行情轮询刷新打断手动修改
  const [px, setPx] = useState<number | null>(price ?? null);
  const [sp, setSp] = useState<number | null>(stop ?? null);
  const priceSeen = useRef(price != null);
  const stopSeen = useRef(stop != null);
  useEffect(() => {
    if (price != null && !priceSeen.current) { setPx(price); priceSeen.current = true; }
  }, [price]);
  useEffect(() => {
    if (stop != null && !stopSeen.current) { setSp(stop); stopSeen.current = true; }
  }, [stop]);

  // 止损缺省：入场价 − 2.5×周ATR
  const stopEff = sp ?? (px != null && atr != null ? +(px - 2.5 * atr).toFixed(2) : null);

  const result = useMemo(() => {
    if (capital <= 0 || px == null || px <= 0) return null;
    const riskAmt = capital * cfg.riskPct / 100;
    if (stopEff == null) return { kind: 'no-stop' as const, riskAmt };
    const perShare = px - stopEff;
    if (perShare <= 0) return { kind: 'bad-stop' as const, riskAmt };
    const rawShares = Math.floor(riskAmt / perShare);
    const shares = Math.floor(rawShares / 100) * 100; // 向下取整到整百股（A 股 1 手）
    return {
      kind: 'ok' as const,
      riskAmt,
      shares,
      maxLoss: +(shares * perShare).toFixed(2),
      capitalPct: +((shares * px) / capital * 100).toFixed(1),
      stopDistPct: +(perShare / px * 100).toFixed(1),
    };
  }, [capital, cfg.riskPct, px, stopEff]);

  const tierSize = tier ? tierSizeOf(cfg, tier.level) : null;
  const tierShares = tierSize != null && px != null && px > 0 ? Math.floor(capital * tierSize / px / 100) * 100 : null;

  const reset = () => {
    setPx(price ?? null);
    setSp(stop ?? null);
  };

  return (
    <div className="sizer-wrap">
      <div className="sizer-inputs">
        <label className="sizer-field">
          <span>账户资金</span>
          <InputNumber
            className="num"
            min={0}
            value={cfg.capital ?? (accountsTotal > 0 ? accountsTotal : null)}
            placeholder={accountsTotal > 0 ? String(accountsTotal) : '填写账户资金'}
            onChange={(v) => cfg.setCapital(typeof v === 'number' && v > 0 ? v : null)}
          />
          {cfg.capital != null && <button className="link-btn" onClick={() => cfg.setCapital(null)}>跟随账户页</button>}
        </label>
        <label className="sizer-field">
          <span>单笔风险上限 %</span>
          <InputNumber className="num" min={0.1} max={10} step={0.1} value={cfg.riskPct} onChange={(v) => cfg.setRiskPct(typeof v === 'number' ? v : cfg.riskPct)} />
        </label>
        <label className="sizer-field">
          <span>入场价</span>
          <InputNumber className="num" min={0.01} step={0.01} value={px} onChange={(v) => setPx(typeof v === 'number' ? v : null)} />
        </label>
        <label className="sizer-field">
          <span>止损价{atr != null && sp == null ? '（入场 − 2.5ATR）' : ''}</span>
          <InputNumber className="num" min={0.01} step={0.01} value={stopEff} onChange={(v) => setSp(typeof v === 'number' ? v : null)} />
        </label>
        <button className="ghost-btn" onClick={reset}><SyncOutlined /> 用现价重置</button>
      </div>

      <div className="sizer-outs">
        {result?.kind !== 'ok' ? (
          <div className="sizer-warn">
            {result == null && '请填写账户资金与入场价'}
            {result?.kind === 'no-stop' && '止损价缺失：填写止损价或提供周K ATR 自动推算'}
            {result?.kind === 'bad-stop' && '止损价须低于入场价（做多口径）'}
          </div>
        ) : (
          <>
            <div className="sizer-out"><span>建议股数</span><b className="num">{result.shares.toLocaleString()} 股</b><i>{Math.floor(result.shares / 100)} 手</i></div>
            <div className="sizer-out"><span>单笔最大亏损</span><b className="num down">-{result.maxLoss.toLocaleString()} 元</b><i>风险预算 {result.riskAmt.toFixed(0)} 元</i></div>
            <div className="sizer-out"><span>占用资金</span><b className="num">{result.capitalPct}%</b><i>{(result.shares * (px ?? 0)).toLocaleString()} 元</i></div>
            <div className="sizer-out"><span>距止损</span><b className="num">{result.stopDistPct}%</b><i>止损 {stopEff?.toFixed(2)}</i></div>
            {tier && (
              <div className="sizer-out">
                <span>分级口径对照</span>
                <b className="num">{tierShares != null ? `${tierShares.toLocaleString()} 股` : '—'}</b>
                <i>{tier.level} 级 × {tierSize?.toFixed(1)} 资金</i>
              </div>
            )}
          </>
        )}
      </div>
      <div className="sizer-note num">
        {code ? `${name ?? code}(${code}) · ` : ''}周ATR {atr != null ? atr.toFixed(2) : '—'}
        {tier ? ` · ${tier.level} 级（atrRatio ${tier.atrRatio ?? '—'}）` : ''} · 风险预算法按整手向下取整，实际以可用资金与挂单价为准
      </div>
    </div>
  );
}

/* ==================== 独立模式（工作台入口）：自选股票 → 自动拉行情/周K ==================== */

/** 单股计算数据缓存（code → 行情价/周ATR/引擎止损/分级），会话级 */
const sizerCache = new Map<string, { price: number | null; atr: number | null; stop: number | null; tier: Tier41 | null }>();

/**
 * 仓位计算器卡片：选择股票后自动拉取现价与周K（ATR/分级/引擎止损），内嵌 PositionSizer
 * options 为可选股票（自选 + 持仓），由调用方传入
 */
export function PositionSizerCard({ options, initialCode }: { options: { value: string; label: string }[]; initialCode?: string }) {
  const [code, setCode] = useState<string | undefined>(initialCode);
  useEffect(() => {
    if (initialCode) setCode(initialCode);
  }, [initialCode]);
  // fetched 仅作“当前代码拉取完成”的重渲染触发（数据本体进会话缓存，跨选择复用）
  const [fetched, setFetched] = useState<{ code: string; out: { price: number | null; atr: number | null; stop: number | null; tier: Tier41 | null } } | null>(null);
  const name = options.find((o) => o.value === code)?.label;
  // 会话缓存命中直接在渲染期取值（避免 effect 内同步 setState）
  const cached = code ? sizerCache.get(code) : undefined;
  const shown = (fetched != null && fetched.code === code ? fetched.out : null) ?? cached ?? null;
  const loading = !!code && !shown;

  useEffect(() => {
    if (!code || sizerCache.get(code)) return;
    let alive = true;
    (async () => {
      const out = { price: null as number | null, atr: null as number | null, stop: null as number | null, tier: null as Tier41 | null };
      try {
        const quotes = await fetchQuotes([code]);
        out.price = quotes[code]?.price ?? null;
      } catch { /* 行情失败保留 null，计算器可手动填价 */ }
      try {
        const week: Awaited<ReturnType<typeof fetchKLine>> = await fetchKLine(code, 'week', 320);
        const atr = atrSeries(week).at(-1);
        out.atr = atr ?? null;
        out.tier = tier41(atrRatioOf(week), isEtfCode(code));
        out.stop = engineWeeklySignals(week).openTrade?.stop ?? null;
      } catch { /* 周K 失败分级/止损缺省 */ }
      if (!alive) return;
      sizerCache.set(code, out);
      setFetched({ code, out });
    })();
    return () => { alive = false; };
  }, [code]);

  return (
    <div>
      <div className="sizer-inputs" style={{ marginBottom: 8 }}>
        <label className="sizer-field" style={{ minWidth: 220 }}>
          <span>选择股票</span>
          <Select
            showSearch
            allowClear
            optionFilterProp="label"
            placeholder="自选 / 持仓股票"
            style={{ minWidth: 200 }}
            value={code}
            onChange={setCode}
            options={options}
          />
        </label>
        {loading && <span className="tag">拉取行情与周K…</span>}
        {code && !loading && shown && <span className="tag tag-accent">{shown.tier ? `${shown.tier.level} 级` : '分级缺失'}</span>}
      </div>
      {code && shown ? (
        <PositionSizer code={code} name={name?.replace(/\s*\(.*/, '')} price={shown.price} atr={shown.atr} stop={shown.stop} tier={shown.tier} />
      ) : (
        <div className="sizer-warn">{!code ? '选择股票后自动填入现价、周ATR 与引擎止损线' : '数据拉取中…'}</div>
      )}
    </div>
  );
}
