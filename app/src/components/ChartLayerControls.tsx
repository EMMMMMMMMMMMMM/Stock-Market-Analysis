import { Button, Checkbox, Popover, Space } from 'antd';
import type { Period } from '../core/types';

export type ChartPeriod = Period | 'intraday';
export interface ChartLayers { signals: boolean; insight: boolean; events: boolean; trades: boolean; pressure: boolean; pattern: boolean }
const LEGACY_KEY = 'stock-chart-layer-settings-v1';
const KEY = 'stock-chart-layer-settings-v2';
// 默认隐藏 B/S 标记，避免与短线埋伏/轮动视角混淆；用户仍可在「图表标注筛选」中按需开启。
export const defaultLayers: ChartLayers = { signals: false, insight: false, events: false, trades: true, pressure: true, pattern: true };

export function loadChartLayers(period: ChartPeriod): ChartLayers {
  try {
    const rawV2 = localStorage.getItem(KEY);
    if (rawV2) {
      const stored = JSON.parse(rawV2)[period];
      if (stored) delete stored.playback;
      return { ...defaultLayers, ...stored };
    }
    // 从 v1 平滑迁移：保留其他图层偏好，但将 B/S 标记重置为默认关闭。
    const rawV1 = localStorage.getItem(LEGACY_KEY);
    if (rawV1) {
      const legacy = JSON.parse(rawV1)[period];
      if (legacy) {
        delete legacy.playback;
        return { ...defaultLayers, ...legacy, signals: false };
      }
    }
    return { ...defaultLayers };
  }
  catch { return { ...defaultLayers }; }
}

export function saveChartLayers(period: ChartPeriod, layers: ChartLayers) {
  let all: Record<string, ChartLayers> = {};
  try { all = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { /* 无效旧偏好按默认重建 */ }
  localStorage.setItem(KEY, JSON.stringify({ ...all, [period]: layers }));
}

interface Props { period: ChartPeriod; value: ChartLayers; onChange: (layers: ChartLayers) => void; extra?: React.ReactNode }
export default function ChartLayerControls({ period, value, onChange, extra }: Props) {
  const toggle = (key: keyof ChartLayers, checked: boolean) => onChange({ ...value, [key]: checked });
  return <Popover title="图表标注筛选器" trigger="click" content={<div style={{ maxWidth: 320 }}>
    <Space orientation="vertical">
      <b>交易信号</b><Checkbox checked={value.signals} onChange={(e) => toggle('signals', e.target.checked)}>B/S 标记</Checkbox>
      <b>交易记录</b><Checkbox checked={value.trades} onChange={(e) => toggle('trades', e.target.checked)}>真实买卖点</Checkbox>
      {period === 'intraday' ? <><b>结构洞察</b><Checkbox checked={value.insight} onChange={(e) => toggle('insight', e.target.checked)}>最高/最低、量峰与均价线</Checkbox></>
        : <><b>压力与形态</b><Checkbox checked={value.pressure} onChange={(e) => toggle('pressure', e.target.checked)}>压力线</Checkbox>
          <Checkbox checked={value.pattern} onChange={(e) => toggle('pattern', e.target.checked)}>形态骨架</Checkbox>{extra}</>}
      <b>市场事件</b><Checkbox checked={value.events} onChange={(e) => toggle('events', e.target.checked)}>盘中异动</Checkbox>
      <Button size="small" onClick={() => onChange({ ...defaultLayers })}>恢复默认</Button>
    </Space>
  </div>}><Button size="small">图表标注筛选</Button></Popover>;
}
