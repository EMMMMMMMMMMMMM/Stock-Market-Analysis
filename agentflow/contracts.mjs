import { z } from "zod";
import { repairPlanSchema, validateRepairPlan } from "./repair-plan.mjs";

const text = z.string().trim().min(1);
const criterionSchema = z.object({ id: text, text, source: text }).strict();
export const taskSchema = z.object({
  id: z.string().regex(/^T\d{3,}$/, "节点编号须为 T001 格式"),
  title: text,
  objective: text,
  sourceSections: z.array(text).min(1),
  acceptanceCriteria: z.array(criterionSchema).min(1),
  dependsOn: z.array(text),
  maxRounds: z.number().int().min(1).max(10)
}).strict();
export const workflowSchema = z.object({ planTitle: text, tasks: z.array(taskSchema).min(1) }).strict();
export const reviewSchema = z.object({
  verdict: z.enum(["PASS", "FAIL", "BLOCKED"]),
  summary: text,
  criteriaResults: z.array(z.object({
    id: text, status: z.enum(["PASS", "FAIL", "UNKNOWN"]), evidence: text
  }).strict()),
  issues: z.array(z.object({
    id: text, severity: z.enum(["critical", "high", "medium", "low"]),
    criterionId: text, title: text, expected: text, actual: text, evidence: text, requiredAction: text
  }).strict()),
  nonBlockingNotes: z.array(text),
  repairPlan: repairPlanSchema.optional(),
  planUpdateVerified: text.optional()
}).strict();

export const policySchema = z.object({
  autoAdvance: z.boolean().default(false),
  rotateChats: z.boolean().default(true),
  detailedFixes: z.boolean().default(true),
  rotateAfterFailures: z.number().int().min(2).max(10).default(2),
  maxReviewsPerChat: z.number().int().min(1).max(20).default(3),
  maxHandoffs: z.number().int().min(1).max(20).default(6),
  maxRounds: z.number().int().min(1).max(10).optional(),
  maxExecutions: z.number().int().min(1).max(1000).default(30),
  tokenLimitScope: z.enum(["round", "task", "batch"]).default("round"),
  maxTotalTokens: z.number().int().min(1).nullable().default(1000000)
    .describe("当前作用域Token上限；默认每轮独立1000000，历史总账保留；显式task/batch兼容旧策略，null表示不限"),
  timeLimitScope: z.enum(["execution", "batch"]).default("execution"),
  maxDurationMs: z.number().int().min(1000).max(86400000).default(3600000),
  maxStalledFailures: z.number().int().min(2).max(10).default(3),
  finalReview: z.boolean().default(true),
  userConstraints: z.array(text).default([]),
  authorizationSource: text.optional()
}).strict();

export function validateWorkflow(input, maxRounds) {
  const workflow = workflowSchema.parse(input);
  const seen = new Set();
  for (const task of workflow.tasks) {
    if (seen.has(task.id)) throw new Error("节点编号不能重复。");
    if (task.dependsOn.some((id) => !seen.has(id))) throw new Error("依赖必须引用前序节点。");
    if (new Set(task.acceptanceCriteria.map((item) => item.id)).size !== task.acceptanceCriteria.length) {
      throw new Error("验收条件编号不能重复。");
    }
    task.maxRounds = Math.min(task.maxRounds, maxRounds);
    seen.add(task.id);
  }
  return workflow;
}

export function validateReview(input, task, requirePlan = false) {
  const review = reviewSchema.parse(input);
  const expected = new Set(task.acceptanceCriteria.map((item) => item.id));
  const actual = new Set(review.criteriaResults.map((item) => item.id));
  if (actual.size !== review.criteriaResults.length || actual.size !== expected.size
    || [...actual].some((id) => !expected.has(id))) throw new Error("必须逐项裁定当前节点的全部验收条件，编号不能重复或越界。");
  if (new Set(review.issues.map((item) => item.id)).size !== review.issues.length
    || review.issues.some((item) => !expected.has(item.criterionId))) throw new Error("阻塞问题必须绑定当前验收条件，编号不能重复。");
  if (review.verdict === "PASS" && (review.issues.length || review.criteriaResults.some((item) => item.status !== "PASS"))) {
    throw new Error("PASS 要求所有验收项有证据通过且没有阻塞问题。");
  }
  if (review.verdict === "FAIL" && !review.issues.length) throw new Error("FAIL 必须给出可执行的阻塞整改问题。");
  if (review.verdict === "FAIL" && requirePlan) review.repairPlan = validateRepairPlan(review.repairPlan, review.issues);
  return review;
}
