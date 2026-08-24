import type { App } from 'antd';
import type { MessageInstance } from 'antd/es/message/interface';

/** antd 6 起 useNotification 不再导出 HookAPI，直接从 useApp 推导注入类型 */
type NotificationAPI = ReturnType<typeof App.useApp>['notification'];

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
