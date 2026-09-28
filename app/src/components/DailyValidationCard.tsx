import { useEffect, useRef, useState } from 'react';
import { SyncOutlined } from '@ant-design/icons';
import { fetchDailyValidation, type DailyValidationPayload } from '../api/marketPanels';
import { VALIDATION_OUTCOME_META, type ValidationOutcome } from '../core/validation';

/** 涨跌着色 */
function pctClass(v: number) { return v >= 0 ? 'up' : 'down'; }
function pctText(v: number) { return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`; }

interface Props {
  date?: string; // 可选指定基准日期，未指定默认查今日/前日
}

/**
 * 前日主线与强势板块今日量化验证追踪卡片（设计方案 v1.1 第二十一节）
 * 严格基于次日 15:00 收盘后自动对拍落盘的真实量化裁定（延续/分化/退潮/修复）
 */
export default function DailyValidationCard({ date }: Props) {
  const [data, setData] = useState<DailyValidationPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [openTarget, setOpenTarget] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const loadData = () => {
    // 取消前一个进行中的请求
    if (abortRef.current) abortRef.current.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    setLoading(true);
    fetch('/api/research/validation/dates', { signal: ctrl.signal })
      .catch((err) => {
        if (err?.name === 'AbortError') throw err;
        return fetch('http://localhost:3210/api/research/validation/dates', { signal: ctrl.signal }).catch(() => null);
      })
      .then((r) => (r && typeof r.json === 'function' ? r.json() : null))
      .then((res) => {
        if (ctrl.signal.aborted) return;
        const targetDate = date || res?.dates?.[0];
        if (!targetDate) {
          setData(null);
          setLoading(false);
          return;
        }
        return fetchDailyValidation(targetDate);
      })
      .then((payload) => {
        if (ctrl.signal.aborted) return;
        if (payload) setData(payload);
        setLoading(false);
      })
      .catch((e) => {
        if (e?.name === 'AbortError') return;
        setData(null);
        setLoading(false);
      });
  };

  useEffect(() => {
    loadData();
    return () => {
      if (abortRef.current) abortRef.current.abort();
    };
  }, [date]);

  if (loading) {
    return (
      <section className="panel sec daily-validation-card" style={{ marginTop: 12 }}>
        <div style={{ padding: '20px 0', textAlign: 'center', color: 'var(--text-faint)', fontSize: 13 }}>
          <SyncOutlined spin style={{ marginRight: 8 }} />
          <span>次日复盘量化验证对拍加载中…</span>
        </div>
      </section>
    );
  }

  if (!data || !data.records || data.records.length === 0) {
    return (
      <section className="panel sec daily-validation-card" style={{ marginTop: 12 }}>
        <div className="sec-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span>前日主线今日量化验证追踪</span>
          <button className="ghost-btn" style={{ padding: '1px 6px', fontSize: 11 }} onClick={loadData}>
            <SyncOutlined /> 刷新
          </button>
        </div>
        <div style={{ padding: '16px 0', textAlign: 'center', color: 'var(--text-faint)', fontSize: 12 }}>
          <span>暂无已结算的次日量化复盘记录（由系统在交易日 15:05 收盘后自动结算）</span>
        </div>
      </section>
    );
  }

  const { baseDate, validationDate } = data.meta;

  return (
    <section className="panel sec daily-validation-card" style={{ marginTop: 12 }}>
      <div className="sec-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>前日强势方向今日量化验证追踪</span>
          <span className="num" style={{ fontSize: 11, color: 'var(--text-faint)' }}>
            基准日 {baseDate} → 验证日 {validationDate}
          </span>
        </div>
        <button className="ghost-btn" style={{ padding: '1px 6px', fontSize: 11 }} onClick={loadData}>
          <SyncOutlined /> 刷新
        </button>
      </div>

      <div style={{ marginTop: 8, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 10 }}>
        {data.records.map((r) => {
          const meta = VALIDATION_OUTCOME_META[r.outcome as ValidationOutcome] || {
            label: r.outcome,
            tagCls: 'tag',
            desc: '',
          };
          const isOpen = openTarget === r.targetCode;

          return (
            <div
              key={r.targetCode}
              style={{
                background: 'rgba(255, 255, 255, 0.02)',
                border: '1px solid var(--border)',
                borderRadius: 6,
                padding: '10px 12px',
                cursor: 'pointer',
              }}
              onClick={() => setOpenTarget(isOpen ? null : r.targetCode)}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontWeight: 600 }}>{r.targetName}</span>
                  <span className={`tag ${meta.tagCls}`} style={{ fontSize: 11 }}>
                    {meta.label}
                  </span>
                </div>
                <div className="num" style={{ fontSize: 13 }}>
                  次日表现: <span className={pctClass(r.t1ChangePct)}>{pctText(r.t1ChangePct)}</span>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-faint)' }}>
                <span>前日评分: {r.prevStrengthScore}分 ({r.prevLifecycle})</span>
                <span>涨幅分位数: 前 {(r.t1RankPct * 100).toFixed(0)}%</span>
              </div>

              {isOpen && (
                <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px dashed var(--border)', fontSize: 11, color: 'var(--text)' }}>
                  <div style={{ color: 'var(--text-faint)', marginBottom: 2 }}>💡 量化裁定依据：</div>
                  {r.reasons.map((reason, i) => (
                    <div key={i} style={{ lineHeight: 1.5 }}>• {reason}</div>
                  ))}
                  <div style={{ color: 'var(--text-faint)', marginTop: 4 }}>
                    说明: {meta.desc}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <p className="sr-foot num" style={{ marginTop: 8 }}>
        严格依据 §21.2 冻结的四大硬量化判据（主线延续/板块分化/板块退潮/弱转强修复）· 次日 15:00 收盘价对拍裁定
      </p>
    </section>
  );
}
