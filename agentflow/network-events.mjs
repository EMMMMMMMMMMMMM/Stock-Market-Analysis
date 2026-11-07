/** 只有当前新请求之后的模型生成才证明恢复；初始化、工具及历史重放均不算。 */
export function modelConnectionProgress(step, inputIndex) {
  return Number.isInteger(inputIndex) && step?.step_index > inputIndex
    && step.step_type === 'agent_response'
    && ((step.state === 'DONE' && Number.isFinite(step.usage?.total_tokens) && step.usage.total_tokens > 0)
      || (step.state === 'ACTIVE' && !!step.text_delta?.trim()));
}
