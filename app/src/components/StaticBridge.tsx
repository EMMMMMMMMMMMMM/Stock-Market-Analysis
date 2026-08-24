import { useEffect } from 'react';
import { App as AntdApp } from 'antd';
import { bindAntd } from '../antd-static';

/** 注入 antd 上下文化的 message / notification 实例（消除 v5 静态 API 警告） */
export default function StaticBridge() {
  const { message, notification } = AntdApp.useApp();
  useEffect(() => {
    bindAntd(message, notification);
  }, [message, notification]);
  return null;
}
