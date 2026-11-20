/**
 * 快捷成交对拍录入模态框 (QuickTradeModal)
 * 依据 docs/已实现的计划/设计方案_实盘盈利率兑现与AI自动化复盘闭环.md §2.2
 * 
 * 核心功能：
 * 1. 展示信号收盘价、基准价与开盘滑点预算建议 (executionAdvisor)；
 * 2. 实时测算实际成交价与基准价之间的滑点 bp 及税费预估；
 * 3. 提交后自动写入交易记录 (TradeRecord) 并关联更新台账执行状态。
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Modal, Form, Select, InputNumber, DatePicker, TimePicker, Alert } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { buildStructuredPlanClosurePatch, type ExecRow } from '../core/executionLedger';
import { recordTelemetryMetric } from '../core/telemetry';
import { computeExecutionAdvice } from '../core/executionAdvisor';
import { useAccount, calcFees } from '../stores/account';
import { useWorkbench } from '../stores/workbench';
import { antd } from '../antd-static';

interface Props {
  open: boolean;
  onClose: () => void;
  row: ExecRow | null;
  name: string;
}

export const QuickTradeModal: React.FC<Props> = ({ open, onClose, row, name }) => {
  const [form] = Form.useForm();
  const accounts = useAccount((s) => s.accounts);
  const addTrade = useAccount((s) => s.addTrade);
  const updatePlan = useWorkbench((s) => s.updatePlan);

  const [submitting, setSubmitting] = useState(false);
  const watchedPrice = Form.useWatch('price', form);
  const watchedQty = Form.useWatch('qty', form);

  // 初始化表单
  useEffect(() => {
    if (open && row) {
      const defaultAcc = accounts[0]?.id;
      const initialPrice = row.basePrice || row.planPrice || 10.0;
      form.setFieldsValue({
        accountId: defaultAcc,
        price: initialPrice,
        qty: 100,
        date: dayjs(),
      });
    }
  }, [open, row, accounts, form]);

  const basePrice = row?.basePrice || row?.planPrice || 10.0;
  const direction = row?.signalType === 'S' ? 'sell' : 'buy';
  const hasOpenPrice = Boolean(row?.sigClose && row?.execOpen && row.sigClose > 0 && row.execOpen > 0);

  // 真实开盘滑点预算建议 (sigClose -> execOpen)
  const advice = useMemo(() => {
    if (!row || !hasOpenPrice) return null;
    return computeExecutionAdvice({
      sigClose: row.sigClose!,
      openPrice: row.execOpen!,
      direction,
    });
  }, [row, hasOpenPrice, direction]);

  // 实时滑点与费用计算
  const { slipBp, feeCalc } = useMemo(() => {
    const p = typeof watchedPrice === 'number' && watchedPrice > 0 ? watchedPrice : basePrice;
    const q = typeof watchedQty === 'number' && watchedQty > 0 ? watchedQty : 100;
    let bp = 0;
    if (basePrice > 0) {
      bp = direction === 'buy'
        ? Math.round(((p - basePrice) / basePrice) * 10000)
        : Math.round(((basePrice - p) / basePrice) * 10000);
    }
    const fees = calcFees(direction, p, q);
    return { slipBp: bp, feeCalc: fees };
  }, [watchedPrice, watchedQty, basePrice, direction]);

  const handleSubmit = async () => {
    if (!row) return;

    // 1. 客户端表单校验：必填项校验失败由 AntD 提示并退出，不计入闭环失败指标
    let values: any;
    try {
      values = await form.validateFields();
    } catch {
      return;
    }

    // 2. 真实执行成交录入与计划闭环，失败时记录 closureActionFails
    try {
      setSubmitting(true);
      const dateStr = (values.date as Dayjs).format('YYYY-MM-DD');
      const timeStr = values.clock ? `${dateStr} ${(values.clock as Dayjs).format('HH:mm')}` : dateStr;

      await addTrade({
        id: `t${Date.now()}`,
        accountId: values.accountId,
        code: row.code,
        name,
        direction,
        price: values.price,
        qty: values.qty,
        time: timeStr,
        commission: feeCalc.commission,
        stampTax: feeCalc.stampTax,
        transferFee: feeCalc.transferFee,
        planId: row.planId,
        planPrice: row.planPrice ?? undefined,
        basePrice: row.basePrice ?? undefined,
        baseSource: row.baseSource ?? undefined,
        baseDate: (row.execDate || row.sigDate) ?? undefined,
      });

      // 联动将计划标记为已成交闭环
      await updatePlan(row.planId, buildStructuredPlanClosurePatch('filled'));

      antd.message.success('实盘成交已录入，执行偏差台账已同步更新');
      onClose();
    } catch (err: any) {
      recordTelemetryMetric('closureActionFails');
      if (err.message) antd.message.error(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  if (!row) return null;

  return (
    <Modal
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <span>快捷成交对拍录入</span>
          <span className={`tag tag-sm ${direction === 'buy' ? 'tag-fail' : 'tag-pass'}`}>
            {direction === 'buy' ? '买入' : '卖出'}
          </span>
          <span style={{ fontSize: 14, color: 'var(--text-faint)' }}>
            {name} ({row.code})
          </span>
        </div>
      }
      open={open}
      onOk={handleSubmit}
      onCancel={onClose}
      confirmLoading={submitting}
      okText="确认入账"
      cancelText="取消"
      destroyOnHidden
      width={520}
    >
      {/* 开盘滑点预算与缺失提示 */}
      {!hasOpenPrice ? (
        <Alert
          type="info"
          showIcon
          title="【开盘滑点预算】开盘价缺失，无法预算"
          description="该计划尚未锁定执行日开盘价快照（execOpen），无法计算开盘缺口预算；实际成交仍可按基准价测算实时滑点。"
          style={{ marginBottom: 16 }}
        />
      ) : advice && (
        <Alert
          type={advice.budgetLevel === 'danger' ? 'error' : advice.budgetLevel === 'warning' ? 'warning' : 'info'}
          title={`【开盘滑点预算】${advice.statusLabel}：${advice.message}`}
          style={{ marginBottom: 16 }}
          showIcon
        />
      )}

      <div style={{ background: '#1a1f2c', padding: '10px 14px', borderRadius: 6, marginBottom: 16, fontSize: 12 }}>
        {/* 1. 预算滑点分栏 */}
        <div style={{ borderBottom: '1px solid rgba(255,255,255,0.08)', paddingBottom: 6, marginBottom: 6 }}>
          <div style={{ fontWeight: 600, color: 'var(--text-bright)', marginBottom: 4 }}>
            开盘滑点预算（信号收盘 → 开盘锁定）
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
            <span style={{ color: 'var(--text-faint)' }}>信号收盘价：</span>
            <span className="num">{row.sigClose != null ? `${row.sigClose.toFixed(2)} 元` : '—'}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
            <span style={{ color: 'var(--text-faint)' }}>执行日开盘价：</span>
            <span className="num">{row.execOpen != null ? `${row.execOpen.toFixed(2)} 元` : '缺失'}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span style={{ color: 'var(--text-faint)' }}>预算开盘滑点：</span>
            <span className={`num ${advice ? (advice.slipBpEst >= 0 ? 'up' : 'down') : ''}`} style={{ fontWeight: 600 }}>
              {advice ? `${advice.gapPct >= 0 ? '+' : ''}${advice.gapPct}% (${advice.slipBpEst >= 0 ? `+${advice.slipBpEst}` : advice.slipBpEst} bp)` : '无法预算'}
            </span>
          </div>
        </div>

        {/* 2. 实际成交测算分栏 */}
        <div>
          <div style={{ fontWeight: 600, color: 'var(--text-bright)', marginBottom: 4 }}>
            实际成交测算（基准价 → 录入成交价）
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
            <span style={{ color: 'var(--text-faint)' }}>基准价（{row.baseSource || 'open'}）：</span>
            <span className="num" style={{ fontWeight: 600 }}>{basePrice.toFixed(2)} 元</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
            <span style={{ color: 'var(--text-faint)' }}>实时实际滑点：</span>
            <span className={`num ${slipBp >= 0 ? 'up' : 'down'}`} style={{ fontWeight: 600 }}>
              {slipBp >= 0 ? `+${slipBp}` : slipBp} bp ({slipBp > 0 ? '不利/买贵' : '有利/低买'})
            </span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span style={{ color: 'var(--text-faint)' }}>税费总计预估：</span>
            <span className="num" style={{ color: 'var(--warn)' }}>
              {(feeCalc.commission + feeCalc.stampTax + feeCalc.transferFee).toFixed(2)} 元
            </span>
          </div>
        </div>
      </div>

      <Form form={form} layout="vertical">
        <Form.Item name="accountId" label="关联账户" rules={[{ required: true, message: '请选择账户' }]}>
          <Select
            options={accounts.map((a) => ({ value: a.id, label: `${a.name}（可用 ¥${a.available.toLocaleString()}）` }))}
            placeholder={accounts.length ? '选择账户' : '无可用账户'}
          />
        </Form.Item>

        <div style={{ display: 'flex', gap: 12 }}>
          <Form.Item name="price" label="实际成交价" rules={[{ required: true, message: '必填' }]} style={{ flex: 1 }}>
            <InputNumber style={{ width: '100%' }} min={0.01} step={0.01} precision={2} />
          </Form.Item>
          <Form.Item name="qty" label="成交数量 (股)" rules={[{ required: true, message: '必填' }]} style={{ flex: 1 }}>
            <InputNumber style={{ width: '100%' }} min={100} step={100} />
          </Form.Item>
        </div>

        <div style={{ display: 'flex', gap: 12 }}>
          <Form.Item name="date" label="成交日期" rules={[{ required: true, message: '必填' }]} style={{ flex: 1 }}>
            <DatePicker style={{ width: '100%' }} format="YYYY-MM-DD" allowClear={false} />
          </Form.Item>
          <Form.Item name="clock" label="成交时刻 (选填)" style={{ flex: 1 }}>
            <TimePicker style={{ width: '100%' }} format="HH:mm" placeholder="如 09:35" />
          </Form.Item>
        </div>
      </Form>
    </Modal>
  );
};
