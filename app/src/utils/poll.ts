/**
 * 新鲜度优先轮询器（防重入守卫的保底升级版，2026-09-01）
 *
 * 三层机制（以 3s 周期为例）：
 *   1. 换新：常规请求超一个周期未归（11:00:00 发起 a、11:00:03 仍无响应）→ 立即取消 a、重发 b，
 *      在途请求永远保持"最新一轮"的新鲜度，旧响应迟到也不覆盖新状态
 *   2. 宽限：替补请求（b）给一个周期宽限（11:00:06 仍无响应不重发）——连续慢响应时避免连环取消，
 *      否则响应延迟 > 周期将永远等不到任何一个响应
 *   3. 保底：任何在途请求最多存活两个周期（11:00:10 b 仍无响应）→ 强制取消重发，杜绝悬挂
 *
 * 请求结束（成功/失败/被取消）后下一轮恢复常规节奏；停止时中止在途请求并清理定时器
 */

/** fn：单轮请求体（内部 fetch 需透传 signal 实现真实取消）；immediate：启动即先跑一轮；active：每次心跳前的跳过条件（如休市） */
export function startFreshPoll(
  fn: (signal: AbortSignal) => Promise<void>,
  intervalMs: number,
  opts: { immediate?: boolean; active?: () => boolean } = {},
): () => void {
  let ctrl: AbortController | null = null;
  let isReplacement = false; // 在途请求是否为"替补"（因超时取消重发而产生）
  let graceUsed = false;     // 替补请求是否已享受过一轮宽限

  const fire = () => {
    const ac = new AbortController();
    ctrl = ac;
    graceUsed = false;
    fn(ac.signal)
      .catch(() => { /* 业务错误由 fn 自行处理；取消/网络异常静默，下轮重试 */ })
      .finally(() => { if (ctrl === ac) ctrl = null; });
  };

  const tick = () => {
    if (opts.active && !opts.active()) return;
    if (ctrl) {
      if (!isReplacement) {
        // 常规请求超一个周期未归：取消换新，新请求记为替补
        ctrl.abort();
        isReplacement = true;
        fire();
        return;
      }
      if (!graceUsed) {
        // 替补请求首轮宽限：本轮不重发
        graceUsed = true;
        return;
      }
      // 保底：替补存活满两个周期仍未归，强制取消重发（仍为替补）
      ctrl.abort();
      fire();
      return;
    }
    isReplacement = false;
    fire();
  };

  if (opts.immediate) tick();
  const id = setInterval(tick, intervalMs);
  return () => {
    ctrl?.abort();
    clearInterval(id);
  };
}
