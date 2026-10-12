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
      instructions: "当前 Codex 读取原计划，仅将未完成实施项编为节点，排除代码示例、已完成项、可选项和未来观察；保留章节定位、验收条件与顺序依赖。用同一工具提交 workflow 与 planHash，再展示节点并等待用户确认开始。"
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
