import { useEffect, useState } from 'react';
import { Alert, Button, Input, Modal, Skeleton, Space } from 'antd';
import { fetchDailyKLine } from '../api/market';
import { alignNormalizedSeries, computeRelativeStrength, diagnoseContrastMetrics, type ContrastPoint } from '../core/contrastAnalyzer';

export interface PresetCase {
  id: string;
  name: string;
  desc: string;
  codeA: string;
  codeB: string;
  baseDate: string;
}

export const PRESET_CONTRAST_CASES: PresetCase[] = [
  {
    id: 'case_a',
    name: '场景A：李逵 vs 李鬼',
    desc: '300308 中际旭创(主升) vs 603083 剑桥科技(跟风)',
    codeA: '300308',
    codeB: '603083',
    baseDate: '2024-02-08',
  },
  {
    id: 'case_b',
    name: '场景B：成长进攻 vs 避险防守',
    desc: '300059 东方财富(进攻) vs 601398 工商银行(防守)',
    codeA: '300059',
    codeB: '601398',
    baseDate: '2024-09-24',
  },
  {
    id: 'case_c',
    name: '场景C：同门分化',
    desc: '300750 宁德时代(龙头) vs 002812 恩捷股份(掉队)',
    codeA: '300750',
    codeB: '002812',
    baseDate: '2024-02-08',
  },
];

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
  const [codeA, setCodeA] = useState(code);
  const [other, setOther] = useState('');
  const [date, setDate] = useState('');
  const [activePreset, setActivePreset] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [points, setPoints] = useState<ContrastPoint[]>([]);
  const [diagnosis, setDiagnosis] = useState<Diagnosis[]>([]);

  useEffect(() => {
    if (open) {
      setActivePreset(null);
      setCodeA(code);
      setOther('');
      setDate('');
      setError('');
      setPoints([]);
      setDiagnosis([]);
    }
  }, [open, code]);

  const executeRun = async (targetA: string, targetB: string, targetDate: string) => {
    if (!/^\d{6}$/.test(targetA) || !/^\d{6}$/.test(targetB) || !/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
      setError('请输入六位股票代码和基准日');
      return;
    }
    setLoading(true);
    setError('');
    setPoints([]);
    try {
      const [a, b] = await Promise.all([fetchDailyKLine(targetA, 800), fetchDailyKLine(targetB, 800)]);
      const series = alignNormalizedSeries(a, b, targetDate);
      if (series.length < 5) throw new Error('共同交易日不足 5 根，或基准日没有共同成交');
      const da = diagnoseContrastMetrics(a, targetDate);
      const db = diagnoseContrastMetrics(b, targetDate);
      if (!da || !db) throw new Error('诊断所需的前后行情样本不足');
      setPoints(series);
      setDiagnosis([da, db]);
    } catch (e) {
      setError(e instanceof Error ? e.message : '行情拉取失败');
    } finally {
      setLoading(false);
    }
  };

  const run = () => executeRun(codeA, other, date);

  const selectPreset = (preset: PresetCase) => {
    setActivePreset(preset.id);
    setCodeA(preset.codeA);
    setOther(preset.codeB);
    setDate(preset.baseDate);
    executeRun(preset.codeA, preset.codeB, preset.baseDate);
  };

  const resetCustom = () => {
    setActivePreset(null);
    setCodeA(code);
    setOther('');
    setDate('');
    setError('');
    setPoints([]);
    setDiagnosis([]);
  };

  const currentPreset = PRESET_CONTRAST_CASES.find((p) => p.id === activePreset);
  const values = points.flatMap((p) => [p.a, p.b]);
  const lo = Math.min(100, ...values);
  const hi = Math.max(100, ...values);
  const spread = Math.max(1, hi - lo);
  const plotY = (v: number) => 235 - ((v - lo) / spread) * 180;
  const plot = (key: 'a' | 'b') => points.map((p, i) => `${40 + i * 31},${plotY(p[key])}`).join(' ');

  return (
    <Modal title="强弱反差透视" open={open} onCancel={onClose} footer={null} width={820}>
      <div style={{ marginBottom: 12 }}>
        <Space wrap size={[8, 8]}>
          <span style={{ color: '#9aa5b8', fontSize: 13 }}>预设经典案例：</span>
          {PRESET_CONTRAST_CASES.map((preset) => (
            <Button
              key={preset.id}
              size="small"
              type={activePreset === preset.id ? 'primary' : 'default'}
              onClick={() => selectPreset(preset)}
            >
              {preset.name}
            </Button>
          ))}
          {activePreset && (
            <Button size="small" onClick={resetCustom}>
              重置为当前标的自选
            </Button>
          )}
        </Space>
      </div>

      <Space wrap>
        <span className="tag tag-neutral">A：<span className="num">{codeA}</span></span>
        <Input
          aria-label="B 侧股票代码"
          placeholder="B 侧六位代码"
          value={other}
          onChange={(e) => {
            setOther(e.target.value);
            if (activePreset) setActivePreset(null);
          }}
          style={{ width: 150 }}
        />
        <Input
          aria-label="对比基准日"
          placeholder="YYYY-MM-DD"
          value={date}
          onChange={(e) => {
            setDate(e.target.value);
            if (activePreset) setActivePreset(null);
          }}
          style={{ width: 160 }}
        />
        <Button type="primary" onClick={run}>
          运行对比
        </Button>
      </Space>

      <p style={{ color: '#8b93a7', marginTop: 8, marginBottom: 12 }}>
        {currentPreset
          ? `【${currentPreset.name}】${currentPreset.desc} · 归一化对比基准日及之后 20 个共同交易日。`
          : '支持点击上方预设经典案例快速透视，或自定义输入 B 侧代码与基准日进行强弱对齐对比。'}
      </p>

      {loading ? (
        <Skeleton active />
      ) : error ? (
        <Alert type="error" title={error} action={<Button onClick={run}>重试</Button>} />
      ) : points.length ? (
        <>
          <div style={{ overflowX: 'auto' }}>
            <svg viewBox="0 0 700 280" width="100%" role="img" aria-label="双股归一化强弱曲线">
              <line x1="40" x2="680" y1={plotY(100)} y2={plotY(100)} stroke="#68748a" strokeDasharray="4 4" />
              <polyline points={plot('a')} fill="none" stroke="#f6465d" strokeWidth="2" />
              <polyline points={plot('b')} fill="none" stroke="#35a0ff" strokeWidth="2" />
              <text x="42" y="24" fill="#f6465d">A：{codeA}</text>
              <text x="200" y="24" fill="#35a0ff">B：{other}</text>
            </svg>
          </div>
          <p>末日相对强度 A/B：{computeRelativeStrength(points)?.toFixed(3)}；共同交易日 {points.length} 个</p>
          <Space align="start" wrap>
            <RadarChart diagnosis={diagnosis} labels={[`A ${codeA}`, `B ${other}`]} />
            {diagnosis.map((d, i) => (
              <div key={i} style={{ padding: 12, background: '#1a1f2c', borderRadius: 6 }}>
                <b>{i ? `B ${other}` : `A ${codeA}`}</b>
                <div>量价背离：{d.volumePriceDivergence ? '是' : '否'}</div>
                <div>首周量比：{d.volumeRatio.toFixed(2)}</div>
                <div>上影比例：{(d.upperWick * 100).toFixed(1)}%</div>
                <div>2.5ATR 止损距离：{d.stopDistancePct?.toFixed(1) ?? '—'}%</div>
              </div>
            ))}
          </Space>
        </>
      ) : null}
    </Modal>
  );
}

