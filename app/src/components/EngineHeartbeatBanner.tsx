/**
 * 引擎心跳守护与漏扫自愈组件 (EngineHeartbeatBanner)
 * 依据 docs/待实现的计划/设计方案_实盘盈利率兑现与AI自动化复盘闭环.md §2.3
 * 
 * 核心功能：
 * 1. 挂载于工作台顶部，读取引擎持久化日期 (closeScanDate / lastMinutesDate)；
 * 2. 在交易日 15:15 后检测漏扫状态，触发醒目黄色告警横幅；
 * 3. 提供「一键补跑收盘扫描」与「一键 5 分钟回补」自愈触发，三态渲染与操作反馈。
 */

import React, { useEffect, useState, useCallback } from 'react';
import { Button, Space, Alert } from 'antd';
import { WarningOutlined, SyncOutlined, CheckCircleOutlined } from '@ant-design/icons';
import { fetchEngineStatus, engineScan, type EngineStatus } from '../api/engine';
import { todayStr } from '../api/workbench';
import { antd } from '../antd-static';

export const EngineHeartbeatBanner: React.FC = () => {
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [scanningClose, setScanningClose] = useState<boolean>(false);
  const [scanningBackfill, setScanningBackfill] = useState<boolean>(false);

  const loadStatus = useCallback(async () => {
    try {
      const s = await fetchEngineStatus();
      setStatus(s);
    } catch {
      setStatus({ available: false });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStatus();
    // 盘后每 60 秒轮询一次心跳状态
    const timer = setInterval(loadStatus, 60_000);
    return () => clearInterval(timer);
  }, [loadStatus]);

  const handleScanClose = async () => {
    setScanningClose(true);
    try {
      await engineScan('close');
      antd.message.success('收盘扫描补跑成功，已刷新工作台计划与 AI 诊断');
      await loadStatus();
    } catch (err: any) {
      antd.message.error(`补跑收盘扫描失败: ${err.message || '服务异常'}`);
    } finally {
      setScanningClose(false);
    }
  };

  const handleScanBackfill = async () => {
    setScanningBackfill(true);
    try {
      await engineScan('backfill');
      antd.message.success('5分钟历史数据回补任务已触发并执行完成');
      await loadStatus();
    } catch (err: any) {
      antd.message.error(`分钟回补失败: ${err.message || '服务异常'}`);
    } finally {
      setScanningBackfill(false);
    }
  };

  if (loading || !status) return null;

  // 1. 服务离线检测
  if (!status.available) {
    return (
      <div style={{ marginBottom: 14 }}>
        <Alert
          type="error"
          showIcon
          title="本地盯盘引擎未启动"
          description="本地数据服务（端口 3210）未连接，收盘扫描、卖出协议推演与分钟落盘处于停机状态。请先在终端运行 npm start 启动服务。"
        />
      </div>
    );
  }

  const today = todayStr();
  const now = new Date();
  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  const isPostMarketWindow = currentMinutes >= 15 * 60 + 15; // 15:15 之后进入完整性巡检期

  const isTradingDay = Boolean(status.tradingDay);
  const closeDate = status.persisted?.closeScanDate;
  const minutesDate = status.persisted?.lastMinutesDate;

  // 判定是否滞后：交易日 15:15 后且持久化日期不等于今日
  const isCloseLagged = isTradingDay && isPostMarketWindow && closeDate !== today;
  const isMinutesLagged = isTradingDay && isPostMarketWindow && minutesDate !== today;

  // 若正常未漏扫，保持完全静默，不干扰界面
  if (!isCloseLagged && !isMinutesLagged) {
    return null;
  }

  const laggedItems: string[] = [];
  if (isCloseLagged) laggedItems.push(`15:05 收盘扫描 (上次: ${closeDate || '无记录'})`);
  if (isMinutesLagged) laggedItems.push(`15:10 分钟落盘 (上次: ${minutesDate || '无记录'})`);

  return (
    <div style={{ marginBottom: 14 }}>
      <Alert
        type="warning"
        icon={<WarningOutlined style={{ fontSize: 18, color: '#faad14' }} />}
        title={
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div>
              <span style={{ fontWeight: 600, fontSize: 14, color: '#ffd591', marginRight: 8 }}>
                ⚠️ 引擎运行状态告警：本日 ({today}) 存在漏扫断档风险
              </span>
              <span style={{ fontSize: 13, color: 'var(--text-faint)' }}>
                滞后项：{laggedItems.join(' · ')}
              </span>
            </div>
            <Space>
              <Button
                size="small"
                type="primary"
                icon={scanningClose ? <SyncOutlined spin /> : <CheckCircleOutlined />}
                loading={scanningClose}
                onClick={handleScanClose}
                style={{ background: '#d48806', borderColor: '#d48806' }}
              >
                一键补跑收盘扫描
              </Button>
              <Button
                size="small"
                icon={scanningBackfill ? <SyncOutlined spin /> : <SyncOutlined />}
                loading={scanningBackfill}
                onClick={handleScanBackfill}
              >
                一键 5 分钟回补
              </Button>
            </Space>
          </div>
        }
        description="本地服务因开机延迟或系统休眠导致收盘定时任务未如期触发。点击自愈按钮即可即时补跑，杜绝止损与数据落盘断档。"
        style={{ border: '1px solid #d48806', background: 'rgba(212, 136, 6, 0.12)' }}
      />
    </div>
  );
};
