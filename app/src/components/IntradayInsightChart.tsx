import { useEffect, useRef, useState } from 'react';
import { Button, Space } from 'antd';
import type { IntradayItem, SurgeMarker, TradeMark } from '../core/types';
import type { IntradaySignalPoint } from '../core/indicators';
import { canPlayIntradayAfterClose, computeIntradayMetrics } from '../core/intradayInsight';
import IntradayChartSVG from './IntradayChartSVG';

interface Props { code: string; data: IntradayItem[]; signals: IntradaySignalPoint[]; formingTime: string | null; stopLine: { value: number } | null; tradeMarks: TradeMark[]; surgeMarkers: SurgeMarker[]; showInsight: boolean; playbackEnabled: boolean }

export default function IntradayInsightChart(props: Props) {
  const [position, setPosition] = useState<number | null>(null);
  const [paused, setPaused] = useState(false);
  const raf = useRef(0);
  const last = useRef(0);
  useEffect(() => {
    if (position == null || paused) return;
    const step = (time: number) => {
      if (time - last.current >= 25) {
        setPosition((p) => p == null || p >= props.data.length ? null : p + 1);
        last.current = time;
      }
      raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf.current);
  }, [position == null, paused, props.data.length]);
  useEffect(() => { setPosition(null); }, [props.code]);
  const visible = position == null ? props.data : props.data.slice(0, Math.max(1, position));
  const endTime = visible.at(-1)?.time;
  const marks = props.showInsight ? computeIntradayMetrics(props.data).marks : [];
  return <div>
    <IntradayChartSVG data={visible} code={props.code} height={420}
      signals={props.signals.filter((s) => position == null || s.time <= endTime!)} formingTime={props.formingTime}
      stopLine={props.stopLine} tradeMarks={props.tradeMarks.filter((m) => position == null || !m.time || m.time <= endTime!)}
      surgeMarkers={props.surgeMarkers.filter((m) => position == null || m.time <= endTime!)}
      insightMarks={marks.filter((m) => position == null || m.point.time <= endTime!)}
      onChartClick={() => {
        const canPlay = canPlayIntradayAfterClose(new Date(), props.data);
        if (props.playbackEnabled && canPlay && position == null) { setPosition(1); setPaused(false); }
      }} />
    {position != null && <Space><Button size="small" onClick={() => setPaused((p) => !p)}>{paused ? '继续' : '暂停'}</Button>
      <Button size="small" onClick={() => setPosition(null)}>停止</Button></Space>}
  </div>;
}
