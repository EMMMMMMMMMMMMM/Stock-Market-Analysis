/** 预警推送配置（服务端 data/push.json 持久化） */
export interface PushConfig {
  enabled: boolean;
  channel: 'serverchan' | 'smtp';
  serverchan: { key: string };
  smtp: { host: string; port: number; user: string; pass: string; from: string; to: string };
}

async function jsonOf<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = await res.json();
      if (j?.error) msg = String(j.error);
    } catch { /* 非 JSON 错误体保留 HTTP 状态码 */ }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

/** 读取推送配置 */
export async function fetchPushConfig(): Promise<PushConfig> {
  return jsonOf<PushConfig>(await fetch('/api/push/config'));
}

/** 保存推送配置（服务端按字段白名单合并） */
export async function savePushConfig(cfg: PushConfig): Promise<PushConfig> {
  return jsonOf<PushConfig>(await fetch('/api/push/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cfg),
  }));
}

/** 用已保存配置发送测试推送 */
export async function testPush(): Promise<void> {
  await jsonOf<{ ok: boolean }>(await fetch('/api/push/test', { method: 'POST' }));
}

/**
 * 预警触发推送（fire-and-forget）：未开启/服务未启动/发送失败均静默，
 * 不影响应用内通知；去重由预警引擎的当日冷却保证
 */
export function pushAlert(title: string, desp: string): void {
  fetch('/api/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, desp }),
  }).catch(() => {/* 推送是旁路链路，失败不打扰用户 */ });
}
