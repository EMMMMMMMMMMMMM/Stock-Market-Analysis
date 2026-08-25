import type { Chart } from '@antv/g2';

/** coordinate.getOptions()：x 是 insetLeft（相对绘图区）、width 是 innerWidth 减 inset；
 *  G2 视图描述符上不保留 x/paddingLeft（实测为 undefined），故绘图区左缘由调用方传入 */
interface ViewLike {
  coordinate?: { getOptions?: () => { x?: number; width?: number } };
}

/**
 * 底部 HTML 时间刻度层与绘图区左右缘对齐
 *
 * 图表手动设置 paddingLeft（容纳 y 轴百分比/价格标签）后绘图区整体左移，而刻度层按
 * 容器全宽百分比定位会整体错位（首尾刻度悬在量柱区外）。
 * 绘图区左缘 = paddingLeft + insetLeft（paddingLeft 由调用方传入，是组件自己的常量；
 * 视图在 spaceFlex 列布局中 x 相同），宽 = coordinate 宽（已扣除左右 padding 与
 * inset，即量柱/蜡烛实际绘制范围）。views 末位视图即量柱副图（刻度层正上方）。
 * 布局明细写入 ticks 元素 dataset（plotLeft/plotWidth）便于排查。
 * 注意 G2 render/forceFit 均返回 Promise，需在完成后调用；取不到布局时保持全宽兜底。
 */
export function alignTicksToPlot(
  chart: Chart,
  container: HTMLElement | null,
  ticksEl: HTMLElement | null,
  padLeft: number,
): void {
  if (!container || !ticksEl) return;
  try {
    const views = (chart.getContext() as unknown as { views?: ViewLike[] }).views ?? [];
    for (let i = views.length - 1; i >= 0; i--) {
      const opts = views[i]?.coordinate?.getOptions?.();
      if (!opts || typeof opts.width !== 'number') continue;
      const left = padLeft + (typeof opts.x === 'number' ? opts.x : 0);
      ticksEl.style.marginLeft = `${Math.round(left)}px`;
      ticksEl.style.marginRight = `${Math.max(0, Math.round(container.clientWidth - left - opts.width))}px`;
      ticksEl.dataset.plotLeft = `${Math.round(left)}`;
      ticksEl.dataset.plotWidth = `${Math.round(opts.width)}`;
      return;
    }
    ticksEl.dataset.plotLeft = 'none';
  } catch {
    ticksEl.dataset.plotLeft = 'error';
  }
}

/** render/forceFit 的 Promise 失败时把原因写入 ticks dataset，避免静默吞错难以排查 */
export function markRenderError(ticksEl: HTMLElement | null, err: unknown): void {
  if (ticksEl) ticksEl.dataset.plotLeft = `render-error: ${String(err)}`;
}
