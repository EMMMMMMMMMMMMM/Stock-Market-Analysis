import { useState } from 'react';
import { Alert, Button, Input, Modal, Skeleton, Space, Tag } from 'antd';
import { fetchDailyKLine } from '../api/market';
import { alignNormalizedSeries, computeRelativeStrength, diagnoseContrastMetrics, type ContrastPoint } from '../core/contrastAnalyzer';

interface Props { code: string; open: boolean; onClose: () => void }

export default function CapitalContrastModal({ code, open, onClose }: Props) {
  const [other, setOther] = useState('');
  const [date, setDate] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [points, setPoints] = useState<ContrastPoint[]>([]);
  const [diagnosis, setDiagnosis] = useState<ReturnType<typeof diagnoseContrastMetrics>[]>([]);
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
      <Space wrap>{diagnosis.map((d, i) => <div key={i} style={{ padding: 12, background: '#1a1f2c', borderRadius: 6 }}>
        <b>{i ? `B ${other}` : `A ${code}`}</b><div>量价背离：{d?.volumePriceDivergence ? '是' : '否'}</div>
        <div>首周量比：{d?.volumeRatio.toFixed(2)}</div><div>上影比例：{((d?.upperWick ?? 0) * 100).toFixed(1)}%</div>
        <div>2.5ATR 止损距离：{d?.stopDistancePct?.toFixed(1) ?? '—'}%</div></div>)}</Space>
    </> : null}
  </Modal>;
}
