import { useState } from 'react';
import { Alert, Button, Input, Modal, Skeleton, Space, Tag } from 'antd';
import { fetchDailyKLine } from '../api/market';
import { alignNormalizedSeries, computeRelativeStrength, diagnoseContrastMetrics, type ContrastPoint } from '../core/contrastAnalyzer';

interface Props { code: string; open: boolean; onClose: () => void }
type Diagnosis = NonNullable<ReturnType<typeof diagnoseContrastMetrics>>;

function scoreDiagnosis(d: Diagnosis) {
  return {
    volume: Math.max(0, Math.min(100, 100 - Math.abs(d.volumeRatio - 1.2) * 45)),
    wick: Math.max(0, Math.min(100, 100 - d.upperWick * 120)),
    stop: d.stopDistancePct == null ? 50 : Math.max(0, Math.min(100, 100 - d.stopDistancePct * 4)),
    divergence: d.volumePriceDivergence ? 25 : 85,
  };
}

function RadarChart({ diagnosis, labels }: { diagnosis: Diagnosis[]; labels: [string, string] }) {
  const axes = [
    ['量能承接', 'volume'],
    ['上影压制', 'wick'],
    ['止损余量', 'stop'],
    ['背离风险', 'divergence'],
  ] as const;
  const cx = 140;
  const cy = 116;
  const radius = 72;
  const point = (index: number, value: number) => {
    const angle = -Math.PI / 2 + (index / axes.length) * Math.PI * 2;
    const r = radius * (value / 100);
    return `${cx + Math.cos(angle) * r},${cy + Math.sin(angle) * r}`;
  };
  const polygon = (d: Diagnosis) => {
    const score = scoreDiagnosis(d);
    return axes.map(([, key], index) => point(index, score[key])).join(' ');
  };
  return (
    <svg viewBox="0 0 280 240" width="280" height="240" role="img" aria-label="承接力对比雷达">
      {[0.33, 0.66, 1].map((level) => (
        <polygon key={level} points={axes.map((_, index) => point(index, level * 100)).join(' ')} fill="none" stroke="#2d3748" />
      ))}
      {axes.map(([label], index) => {
        const [x, y] = point(index, 112).split(',').map(Number);
        return <text key={label} x={x} y={y} fill="#9aa5b8" fontSize="11" textAnchor="middle" dominantBaseline="middle">{label}</text>;
      })}
      {diagnosis[0] && <polygon points={polygon(diagnosis[0])} fill="#f6465d33" stroke="#f6465d" strokeWidth="2" />}
      {diagnosis[1] && <polygon points={polygon(diagnosis[1])} fill="#35a0ff33" stroke="#35a0ff" strokeWidth="2" />}
      <text x="12" y="22" fill="#f6465d" fontSize="12">{labels[0]}</text>
      <text x="12" y="40" fill="#35a0ff" fontSize="12">{labels[1]}</text>
    </svg>
  );
}

export default function CapitalContrastModal({ code, open, onClose }: Props) {
  const [other, setOther] = useState('');
  const [date, setDate] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [points, setPoints] = useState<ContrastPoint[]>([]);
  const [diagnosis, setDiagnosis] = useState<Diagnosis[]>([]);
  const run = async () => {
    if (!/^\d{6}$/.test(other) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) { setError('请输入六位股票代码和基准日'); return; }
    setLoading(true); setError(''); setPoints([]);
    try {
      const [a, b] = await Promise.all([fetchDailyKLine(code, 320), fetchDailyKLine(other, 320)]);
      const series = alignNormalizedSeries(a, b, date);
      if (series.length < 5) throw new Error('共同交易日不足 5 根，或基准日没有共同成交');
      const da = diagnoseContrastMetrics(a, date);
      const db = diagnoseContrastMetrics(b, date);
      if (!da || !db) throw new Error('诊断所需的前后行情样本不足');
      setPoints(series); setDiagnosis([da, db]);
    } catch (e) { setError(e instanceof Error ? e.message : '行情拉取失败'); }
    finally { setLoading(false); }
  };
  const values = points.flatMap((p) => [p.a, p.b]);
  const lo = Math.min(100, ...values);
  const hi = Math.max(100, ...values);
  const spread = Math.max(1, hi - lo);
  const plotY = (v: number) => 235 - ((v - lo) / spread) * 180;
  const plot = (key: 'a' | 'b') => points.map((p, i) => `${40 + i * 31},${plotY(p[key])}`).join(' ');
  return <Modal title="强弱反差透视" open={open} onCancel={onClose} footer={null} width={820}>
    <Space wrap><Tag>A：{code}</Tag><Input aria-label="B 侧股票代码" placeholder="B 侧六位代码" value={other} onChange={(e) => setOther(e.target.value)} style={{ width: 150 }} />
      <Input aria-label="对比基准日" placeholder="YYYY-MM-DD" value={date} onChange={(e) => setDate(e.target.value)} style={{ width: 160 }} />
      <Button type="primary" onClick={run}>运行对比</Button></Space>
    <p style={{ color: '#8b93a7' }}>预设案例待配置；当前支持自选两股。按基准日及之后 20 个共同交易日对齐。</p>
    {loading ? <Skeleton active /> : error ? <Alert type="error" title={error} action={<Button onClick={run}>重试</Button>} /> : points.length ? <>
      <div style={{ overflowX: 'auto' }}><svg viewBox="0 0 700 280" width="100%" role="img" aria-label="双股归一化强弱曲线">
        <line x1="40" x2="680" y1={plotY(100)} y2={plotY(100)} stroke="#68748a" strokeDasharray="4 4" />
        <polyline points={plot('a')} fill="none" stroke="#f6465d" strokeWidth="2" />
        <polyline points={plot('b')} fill="none" stroke="#35a0ff" strokeWidth="2" />
        <text x="42" y="24" fill="#f6465d">A：{code}</text><text x="200" y="24" fill="#35a0ff">B：{other}</text>
      </svg></div>
      <p>末日相对强度 A/B：{computeRelativeStrength(points)?.toFixed(3)}；共同交易日 {points.length} 个</p>
      <Space align="start" wrap>
        <RadarChart diagnosis={diagnosis} labels={[`A ${code}`, `B ${other}`]} />
        {diagnosis.map((d, i) => <div key={i} style={{ padding: 12, background: '#1a1f2c', borderRadius: 6 }}>
          <b>{i ? `B ${other}` : `A ${code}`}</b><div>量价背离：{d.volumePriceDivergence ? '是' : '否'}</div>
          <div>首周量比：{d.volumeRatio.toFixed(2)}</div><div>上影比例：{(d.upperWick * 100).toFixed(1)}%</div>
          <div>2.5ATR 止损距离：{d.stopDistancePct?.toFixed(1) ?? '—'}%</div></div>)}
      </Space>
    </> : null}
  </Modal>;
}
