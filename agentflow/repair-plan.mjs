import { z } from "zod";

const text = z.string().trim().min(1);
export const repairPlanSchema = z.object({
  summary: text,
  changes: z.array(z.object({
    issueId: text, file: text, line: z.number().int().min(1), symbol: text,
    trigger: text, cause: text, impact: text,
    steps: z.array(text).min(1),
    acceptance: z.object({ normal: text, abnormal: text, boundary: text }).strict(),
    verification: z.array(z.object({ command: text, expected: text }).strict()).min(1)
  }).strict()).min(1)
}).strict();

export function validateRepairPlan(input, issues) {
  const plan = repairPlanSchema.parse(input);
  const expected = new Set(issues.map((item) => item.id));
  const actual = new Set(plan.changes.map((item) => item.issueId));
  if (actual.size !== expected.size || [...actual].some((id) => !expected.has(id))) {
    throw new Error("整改计划必须覆盖全部阻塞问题，不能添加无关问题。");
  }
  if (plan.changes.some((item) => item.file.startsWith("/") || item.file.split(/[\\/]/).includes(".."))) {
    throw new Error("整改位置必须使用项目内相对文件路径。");
  }
  return plan;
}

export function renderRepairPlan(review, task, round) {
  const plan = review.repairPlan;
  return [
    `# ${task.id} 第 ${round} 轮独立验收整改计划`, "", plan.summary, "",
    "## 准备", "", "- [ ] 读取项目规范、当前节点原文及以下具体位置；保留已有工作区改动。", "",
    "## 实现", "",
    ...plan.changes.flatMap((change) => {
      const issue = review.issues.find((item) => item.id === change.issueId);
      return [
        `### ${change.issueId} ${issue.title}（${issue.severity}）`, "",
        `位置：${change.file}:${change.line}；函数／入口：${change.symbol}`,
        `触发：${change.trigger}`, `成因：${change.cause}`, `影响：${change.impact}`,
        `预期：${issue.expected}`, `实际：${issue.actual}`, `证据：${issue.evidence}`, "",
        ...change.steps.map((step) => `- [ ] ${step}`), ""
      ];
    }),
    "## 验证", "",
    ...plan.changes.flatMap((change) => [
      `### ${change.issueId} 验收标准`, "",
      `- [ ] 正常场景：${change.acceptance.normal}`,
      `- [ ] 异常场景：${change.acceptance.abnormal}`,
      `- [ ] 边界场景：${change.acceptance.boundary}`,
      ...change.verification.map((check) => `- [ ] 验证：${check.command}；预期：${check.expected}`), ""
    ]),
    "完成后提交修改文件、实际验证结果和未验证项，由 Codex 独立复验；不得自行判定 PASS 或进入后续节点。", ""
  ].join("\n");
}
