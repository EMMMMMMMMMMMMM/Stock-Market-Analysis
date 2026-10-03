/** 即使源忽略取消，也按时结束等待；迟到响应不会改变已返回的结果。 */
export function withRequestDeadline<T>(
  request: (signal: AbortSignal) => Promise<T>,
  errorMessage: string,
  timeoutMs = 8_000,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(errorMessage));
    }, timeoutMs);
  });
  try {
    return Promise.race([request(controller.signal), deadline]).finally(() => clearTimeout(timer));
  } catch (error) {
    clearTimeout(timer!);
    return Promise.reject(error);
  }
}
