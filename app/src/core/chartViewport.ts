export interface ChartWindow { start: number; end: number }

export function computeAnchoredZoomWindow(
  current: ChartWindow, total: number, ratio: number, deltaY: number, deltaMode = 0,
  minBars = 20,
): ChartWindow {
  if (total <= 0 || deltaY === 0) return current;
  const r = Math.max(0, Math.min(1, ratio));
  const normalized = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? 600 : 1);
  const factor = Math.exp(Math.max(-240, Math.min(240, normalized)) * 0.001);
  const oldSize = current.end - current.start;
  const size = Math.max(Math.min(minBars, total), Math.min(total, Math.round(oldSize * factor)));
  if (size === oldSize) return current;
  const anchor = current.start + r * (oldSize - 1);
  const start = Math.max(0, Math.min(total - size, Math.round(anchor - r * (size - 1))));
  return { start, end: start + size };
}
