import type { MessageInstance } from 'antd/es/message/interface';
import type { HookAPI as NotificationAPI } from 'antd/es/notification/useNotification';

/**
 * antd 静态方法桥：App.useApp() 实例由 StaticBridge 组件注入
 * 页面统一从这里取 message / notification，消除 v5 静态 API 警告
 */
export const antd = {
  message: null as unknown as MessageInstance,
  notification: null as unknown as NotificationAPI,
};

/** 由 StaticBridge 在挂载后调用，注入上下文化实例 */
export function bindAntd(message: MessageInstance, notification: NotificationAPI) {
  antd.message = message;
  antd.notification = notification;
}
