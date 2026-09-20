/**
 * 轻量量化 + AI 分析闭环 v2.2 - 错误与重试组件
 * 严格三态渲染之 Error 态，展示明确原因与重试动作
 */

import React from 'react';
import { Result, Button, Typography } from 'antd';
import { ReloadOutlined, WarningOutlined } from '@ant-design/icons';

const { Text } = Typography;

interface AnalysisErrorStateProps {
  title?: string;
  errorMessage?: string;
  onRetry?: () => void;
}

export const AnalysisErrorState: React.FC<AnalysisErrorStateProps> = ({
  title = '量化分析加载异常',
  errorMessage = '数据获取超时或解析异常，请重试',
  onRetry,
}) => {
  return (
    <div style={{ padding: '40px 16px', display: 'flex', justifyContent: 'center' }}>
      <Result
        icon={<WarningOutlined style={{ color: '#faad14', fontSize: 48 }} />}
        title={<span style={{ color: '#e2e8f0', fontSize: 16 }}>{title}</span>}
        subTitle={<Text style={{ color: '#a0aec0' }}>{errorMessage}</Text>}
        extra={
          onRetry && (
            <Button
              type="primary"
              icon={<ReloadOutlined />}
              onClick={onRetry}
              style={{ background: '#3182ce', borderColor: '#3182ce' }}
            >
              重新加载
            </Button>
          )
        }
      />
    </div>
  );
};
