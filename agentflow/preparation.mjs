import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { compilePlan } from "./agents.mjs";
import { validateWorkflow } from "./contracts.mjs";

export async function preparePlan(flow, planPath, { workflow, planHash } = {}) {
  const plan = await flow.readPlan(planPath);
  const mode = flow.config.mode;
  const preparedId = `plan_${crypto.createHash("sha256").update(JSON.stringify([planPath, plan.hash, mode, flow.config.maxReviewRounds, workflow || null])).digest("hex").slice(0, 16)}`;
  const file = path.join(flow.runtimeDir, "prepared", `${preparedId}.json`);
  if (workflow && planHash !== plan.hash) throw new Error("计划哈希不匹配，请重新读取原计划再提交节点。");
  if (!workflow) {
    try { return JSON.parse(await fs.readFile(file, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  if (!workflow && mode === "conversation") {
    return {
      mode, planPath, planHash: plan.hash, planFile: plan.full,
      maxRounds: flow.config.maxReviewRounds,
      instructions: "当前 Codex 先读 AGENTS.md、PROJECT_MEMORY.md 与 docs/规范/规范_AgentFlow控制.md，按任务行为、改动路径和关键词联合路由读取命中模块，并在清单记录已读章节／来源；无法判断先只读定位，必要正文缺失不编造已读。读取规则不构成启动授权。再读取原计划，仅将未完成实施项编为节点，排除代码示例、已完成项、可选项和未来观察；保留章节定位、验收条件与顺序依赖。用同一工具提交 workflow 与 planHash，再按用户已有范围和启动授权处理；未获启动授权时展示节点并等待用户确认开始。"
    };
  }
  const compiled = workflow || await compilePlan({
    cwd: flow.projectRoot, planPath, planText: plan.text,
    outputFile: path.join(flow.runtimeDir, "prepared", `${preparedId}.workflow.json`),
    defaultMaxRounds: flow.config.maxReviewRounds
  });
  const validated = validateWorkflow(compiled, flow.config.maxReviewRounds);
  const prepared = { preparedId, mode, planPath, planHash: plan.hash, ...validated };
  await flow.writeRunJson(file, prepared);
  return prepared;
}
