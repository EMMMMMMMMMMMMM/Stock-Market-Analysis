/**
 * 交易录入「关联计划」下拉（P2 执行偏差台账 · 挂接点二）
 * - 列出与录入股票代码、方向匹配的待执行引擎 B/S 计划（人工终态 missed/blocked 不再列出）
 * - 唯一/最新匹配自动默认选中，可改选可清除；候选随 code/direction 联动重算
 * - 仅前端展示与选择：基准价锁定在提交时由 Account 页用 resolveBase 完成
 */
import { useEffect, useMemo } from 'react';
import { Form, Select } from 'antd';
import type { PlanItem } from '../api/workbench';

/** 待执行引擎计划口径：B/S 信号 + 未落人工终态 + 带台账结构化字段（前向积累，旧计划不入账） */
export function isExecutablePlan(p: PlanItem): boolean {
  return p.source === 'engine'
    && (p.signalType === 'B' || p.signalType === 'S')
    && p.execStatus !== 'missed' && p.execStatus !== 'blocked'
    && (p.execDate != null || p.sigClose != null || p.planPrice != null);
}

interface Props {
  plans: PlanItem[];
}

const AI_REVIEW_LABEL: Record<string, string> = {
  green: '未见明确异常',
  yellow: '需人工复核',
  red: '重大排雷风险',
  unknown: '状态未知',
};

export default function TradePlanSelect({ plans }: Props) {
  const form = Form.useFormInstance();
  const code = Form.useWatch('code', form);
  const direction = Form.useWatch('direction', form);

  const options = useMemo(() => {
    if (!code || !direction) return [];
    const sig = direction === 'buy' ? 'B' : 'S';
    return plans
      .filter((p) => isExecutablePlan(p) && p.signalType === sig && p.code === code)
      .map((p) => {
        const aiTag = p.aiReviewStatus ? ` · [AI: ${AI_REVIEW_LABEL[p.aiReviewStatus] || p.aiReviewStatus}]` : '';
        return {
          value: p.id,
          label: `${p.signalType}·${p.codeName ?? p.code} ${p.date}`
            + `${p.execDate ? ` → 执行 ${p.execDate}` : ''}`
            + `${p.planPrice ? ` · 挂单 ${p.planPrice}` : ''}`
            + `${p.planQty ? ` · 计划 ${p.planQty} 股` : ''}`
            + aiTag,
        };
      });
  }, [plans, code, direction]);

  // code/方向切换后：旧选择失效则重置；有匹配时默认选中最新一条（plans 新→旧排列，首条最新）
  useEffect(() => {
    const cur = form.getFieldValue('planId') as string | undefined;
    if (options.length === 0) {
      if (cur != null) form.setFieldsValue({ planId: undefined });
      return;
    }
    if (cur == null || !options.some((o) => o.value === cur)) {
      form.setFieldsValue({ planId: options[0].value });
    }
  }, [options, form]);

  return (
    <Form.Item
      name="planId"
      label="关联计划（选填）"
      extra="关联后自动锁定基准价，记录滑点/完成度/延迟，进入执行偏差台账（观察层，不影响信号）"
    >
      <Select
        allowClear
        placeholder={options.length ? '选择待执行计划' : '该股票无待执行引擎计划'}
        options={options}
        notFoundContent="无匹配计划"
      />
    </Form.Item>
  );
}
