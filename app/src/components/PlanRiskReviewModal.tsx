/**
 * 计划 AI 排雷人工复核弹窗 (PlanRiskReviewModal)
 * 依据 docs/待实现的计划/设计方案_实盘收益兑现总控与执行纪律闭环.md §4.3
 * 
 * 核心边界：
 * 1. 人工动作，不是 AI 自动动作，严格隔离于 B/S 生产信号；
 * 2. 必须绑定当前快照版本：riskReviewSnapshotId === aiSnapshotId 视为有效复核；
 * 3. 决策为 manual-skip 时自动补全闭环字段：execStatus='missed', missReason='gaveup', done=true；
 * 4. 决策为 watch 时不阻断成交对拍；
 * 5. 快照缺失时禁止标记为当前快照已复核。
 */

import React, { useEffect, useState } from 'react';
import { Modal, Radio, Input, Alert, Form } from 'antd';
import type { PlanItem } from '../api/workbench';
import { isRiskReviewCurrent } from '../core/profitRealization';
import { isAiReviewWriteEnabled } from '../core/rolloutStages';
import { useRolloutStage } from '../hooks/useRolloutStage';
import { buildStructuredPlanClosurePatch } from '../core/executionLedger';
import { recordTelemetryMetric } from '../core/telemetry';
import { antd } from '../antd-static';

interface Props {
  open: boolean;
  onClose: () => void;
  plan: PlanItem | null;
  onSave: (planId: string, patch: Partial<PlanItem>) => Promise<void>;
}

export const PlanRiskReviewModal: React.FC<Props> = ({ open, onClose, plan, onSave }) => {
  const [form] = Form.useForm();
  const [decision, setDecision] = useState<'execute' | 'watch' | 'manual-skip'>('execute');
  const [saving, setSaving] = useState(false);

  // 响应式订阅当前灰度阶段变更（保证弹窗已打开时发生回滚即时响应重渲染）
  useRolloutStage();
  const isReviewEnabled = isAiReviewWriteEnabled();

  useEffect(() => {
    if (open && plan) {
      setDecision(plan.riskReviewDecision || 'execute');
      form.setFieldsValue({
        decision: plan.riskReviewDecision || 'execute',
        note: plan.riskReviewNote || '',
      });
    }
  }, [open, plan, form]);

  if (!plan) return null;

  const hasSnapshot = Boolean(plan.aiSnapshotId);
  const isCurrent = isRiskReviewCurrent(plan);
  const isExpired = Boolean(
    plan.riskReviewSnapshotId && plan.aiSnapshotId && plan.riskReviewSnapshotId !== plan.aiSnapshotId,
  );

  const handleSubmit = async () => {
    // 提交时实时二次强校验（防止弹窗已打开时阶段回滚导致旧弹窗闭包绕过）
    if (!isAiReviewWriteEnabled()) {
      antd.message?.warning?.('AI 复核写入功能已暂时关闭（只读模式）');
      return;
    }

    // 1. 客户端表单校验：漏填或不合规直接拦截提示，不计为闭环动作失败
    let values: any;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }

    if (!hasSnapshot) {
      antd.message?.error?.('排雷快照缺失，无法完成当前版本的复核绑定');
      return;
    }

    // 2. 真实执行复核保存闭环，失败时记录 closureActionFails
    try {
      setSaving(true);
      const chosen = values.decision as 'execute' | 'watch' | 'manual-skip';
      const now = new Date().toISOString();

      let patch: Partial<PlanItem>;
      if (chosen === 'manual-skip') {
        patch = buildStructuredPlanClosurePatch('manual-skip', {
          aiSnapshotId: plan.aiSnapshotId,
          note: values.note?.trim(),
        }) as Partial<PlanItem>;
      } else {
        patch = {
          riskReviewedAt: now,
          riskReviewDecision: chosen,
          riskReviewNote: values.note?.trim() || undefined,
          riskReviewSnapshotId: plan.aiSnapshotId,
        };
      }

      await onSave(plan.id, patch);
      antd.message?.success?.('人工复核记录已保存（不影响 B/S 底层规则）');
      onClose();
    } catch (err: any) {
      recordTelemetryMetric('closureActionFails');
      if (err.message) antd.message?.error?.(`保存失败: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>AI 排雷人工复核</span>
          <span className="tag tag-sm tag-accent">观察层记录</span>
          {plan.code && <span style={{ color: 'var(--text-faint)', fontSize: 13 }}>{plan.codeName} ({plan.code})</span>}
        </div>
      }
      onOk={handleSubmit}
      onCancel={onClose}
      confirmLoading={saving}
      okButtonProps={{ disabled: !isReviewEnabled || !hasSnapshot }}
      okText="确认复核"
      cancelText="取消"
      destroyOnHidden
      width={500}
    >
      <div style={{ marginBottom: 14, fontSize: 13, color: 'var(--text-faint)' }}>
        计划内容：<strong style={{ color: 'var(--text-bright)' }}>{plan.text}</strong>
      </div>

      {!isReviewEnabled && (
        <Alert
          type="warning"
          showIcon
          title="复核写入已关闭"
          description="AI 复核写入功能处于只读灰度保护模式，暂不可提交新复核。"
          style={{ marginBottom: 14 }}
        />
      )}

      {!hasSnapshot && (
        <Alert
          type="error"
          showIcon
          title="排雷快照缺失"
          description="该计划未关联不可变排雷快照 ID，无法锁定复核版本。请等待 15:05 引擎收盘批量扫描生成快照后再试。"
          style={{ marginBottom: 14 }}
        />
      )}

      {isExpired && (
        <Alert
          type="warning"
          showIcon
          title="历史复核已过期"
          description={`该计划的 AI 快照已刷新（原复核版本: ${plan.riskReviewSnapshotId?.slice(0, 10)}...，当前版本: ${plan.aiSnapshotId?.slice(0, 10)}...）。请根据最新排雷诊断重新复核。`}
          style={{ marginBottom: 14 }}
        />
      )}

      {isCurrent && (
        <Alert
          type="success"
          showIcon
          title="当前快照已人工复核"
          description={`复核决策: ${plan.riskReviewDecision} · 时间: ${plan.riskReviewedAt ? plan.riskReviewedAt.slice(0, 16).replace('T', ' ') : '—'}${plan.riskReviewNote ? ` · 备注: ${plan.riskReviewNote}` : ''}`}
          style={{ marginBottom: 14 }}
        />
      )}

      <Form form={form} layout="vertical">
        <Form.Item
          name="decision"
          label="人工复核决策"
          rules={[{ required: true, message: '请选择人工复核决策' }]}
        >
          <Radio.Group onChange={(e) => setDecision(e.target.value)} disabled={!hasSnapshot}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <Radio value="execute">
                <span style={{ fontWeight: 600, color: 'var(--up)' }}>照常执行</span>
                <span style={{ fontSize: 12, color: 'var(--text-faint)', marginLeft: 8 }}>
                  已复核排雷诊断，未见实质破坏，照常执行此计划
                </span>
              </Radio>
              <Radio value="watch">
                <span style={{ fontWeight: 600, color: 'var(--warn)' }}>观察执行</span>
                <span style={{ fontSize: 12, color: 'var(--text-faint)', marginLeft: 8 }}>
                  存在轻微不确定性，观察执行（不阻断实盘成交对拍）
                </span>
              </Radio>
              <Radio value="manual-skip">
                <span style={{ fontWeight: 600, color: '#ff4d4f' }}>人工跳过</span>
                <span style={{ fontSize: 12, color: 'var(--text-faint)', marginLeft: 8 }}>
                  排雷风险过高或逻辑证伪，主动放弃买入（计入人工跳过闭环）
                </span>
              </Radio>
            </div>
          </Radio.Group>
        </Form.Item>

        <Form.Item
          name="note"
          label={decision === 'manual-skip' ? '跳过原因（必填）' : '复核备注（选填）'}
          rules={[{ required: decision === 'manual-skip', message: '人工跳过必须填写跳过原因' }]}
        >
          <Input.TextArea
            rows={3}
            placeholder={decision === 'manual-skip' ? '请填写跳过理由（如基本面黑天鹅、重组失败舆情等）' : '选填复盘与决策背景'}
            disabled={!hasSnapshot}
          />
        </Form.Item>
      </Form>
      <div style={{ fontSize: 11, color: 'var(--text-faint)', marginTop: 4 }}>
        注：本复核仅留痕于实盘执行纪律台账，绝不反向修改 B/S 底层量价计算逻辑。
      </div>
    </Modal>
  );
};
