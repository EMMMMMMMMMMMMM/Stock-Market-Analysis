import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import crossSpawn from "cross-spawn";
import { startManaged, stopManaged } from "./execution-service.mjs";
import { resolveCodexModel } from "./codex-model.mjs";
import { modelConnectionProgress } from './network-events.mjs';

const ACTIVE = new Map();
const CANCELED = new Set();

const WORKFLOW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    planTitle: { type: "string" },
    tasks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          objective: { type: "string" },
          sourceSections: { type: "array", items: { type: "string" } },
          acceptanceCriteria: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                id: { type: "string" },
                text: { type: "string" },
                source: { type: "string" }
              },
              required: ["id", "text", "source"]
            }
          },
          dependsOn: { type: "array", items: { type: "string" } },
          maxRounds: { type: "integer", minimum: 1, maximum: 10 }
        },
        required: [
          "id", "title", "objective", "sourceSections",
          "acceptanceCriteria", "dependsOn", "maxRounds"
        ]
      }
    }
  },
  required: ["planTitle", "tasks"]
};

const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    verdict: { type: "string", enum: ["PASS", "FAIL", "BLOCKED"] },
    summary: { type: "string" },
    criteriaResults: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          status: { type: "string", enum: ["PASS", "FAIL", "UNKNOWN"] },
          evidence: { type: "string" }
        },
        required: ["id", "status", "evidence"]
      }
    },
    issues: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
          criterionId: { type: "string" },
          title: { type: "string" },
          expected: { type: "string" },
          actual: { type: "string" },
          evidence: { type: "string" },
          requiredAction: { type: "string" }
        },
        required: [
          "id", "severity", "criterionId", "title",
          "expected", "actual", "evidence", "requiredAction"
        ]
      }
    },
    nonBlockingNotes: { type: "array", items: { type: "string" } }
  },
  required: [
    "verdict", "summary", "criteriaResults",
    "issues", "nonBlockingNotes"
  ]
};

function spawn(command, args, options = {}) {
  if (process.platform === "win32" && /\.mjs$/i.test(command)) {
    args = [command, ...args];
    command = process.execPath;
  }
  return crossSpawn(command, args, {
    ...options,
    shell: false,
    windowsHide: true,
    detached: process.platform !== "win32"
  });
}

export async function runCapture(command, args, { cwd, input = null, key = null, identity = null } = {}) {
  const managed = key ? await startManaged(command, args, { cwd, key, identity }) : null;
  try { return await new Promise((resolve, reject) => {
    if (key && CANCELED.has(key)) return reject(new Error("运行已停止。"));
    const child = managed?.child || spawn(command, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"]
    });
    if (key) ACTIVE.set(key, child);

    let stdout = "";
    let stderr = "";
    // 按流解码跨分段的中文字符，避免Git差异与版本指纹随机损坏。
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (x) => stdout += x);
    child.stderr.on("data", (x) => stderr += x);
    child.on("error", (error) => {
      if (key) ACTIVE.delete(key);
      reject(error);
    });
    child.on("close", (code, signal) => {
      if (key) ACTIVE.delete(key);
      resolve({ code, signal, stdout, stderr });
    });

    if (managed) managed.begin(input);
    else { if (input !== null) child.stdin.write(input); child.stdin.end(); }
  }); } finally { if (managed) await managed.release(); }
}

async function codexJson({ cwd, prompt, schema, outputFile, key, identity }) {
  await fs.mkdir(path.dirname(outputFile), { recursive: true });
  const schemaFile = `${outputFile}.schema.json`;
  await fs.writeFile(schemaFile, JSON.stringify(schema), "utf8");

  const command = process.env.AGENTFLOW_CODEX_BIN || "codex";
  const selection = await resolveCodexModel({ command, cwd });
  await fs.writeFile(`${outputFile}.model.json`, JSON.stringify(selection, null, 2), "utf8");

  const r = await runCapture(
    command,
    [
      "exec",
      "--model", selection.model,
      "--sandbox", "read-only",
      "--output-schema", schemaFile,
      "-o", outputFile,
      "-"
    ],
    { cwd, input: prompt, key, identity }
  );

  if (r.code !== 0) {
    throw new Error(`Codex failed:\n${r.stderr || r.stdout}`);
  }
  return JSON.parse(await fs.readFile(outputFile, "utf8"));
}

export async function compilePlan({ cwd, planPath, planText, outputFile, defaultMaxRounds }) {
  const prompt = `
你是 AgentFlow 的 Plan 编译器。只理解计划，不执行代码、不修改仓库。先读取项目根目录 AGENTS.md 和 PROJECT_MEMORY.md。

原始 Markdown 是唯一事实来源。

请把它转换成顺序执行的 workflow：
1. 背景、说明、设计原则、风险说明和「不修改」等限制性清单不要单独成为 task。
2. 只把未勾选的实施 Checklist 拆为 task；已完成项、生产观察、待日期到达的验证、长期路线图说明不能重新实施。
3. 保持原计划顺序和真实依赖。
4. 每个 task 必须能独立实施和独立验收。
5. acceptanceCriteria 只能来自原文明确要求、Checklist、验收条件或该节点不可缺少的直接完成条件。
6. sourceSections 必须能定位回原 MD。
7. task id 使用 T001、T002、T003...
8. maxRounds 默认 ${defaultMaxRounds}，不得超过该上限。
9. “建议 / 以后优化 / 可选项”不得变成阻塞验收项；若计划中没有可执行的未完成项，不要虚构任务。
10. 围栏代码块、缩进代码块和行内引用中的 Checklist 是示例，不能拆为 task；支持真实列表的缩进子项。未勾选标记数不等于实施节点数，没有可执行节点也不能据此宣称整份方案已验收完成。

PLAN PATH:
${planPath}

<PLAN>
${planText}
</PLAN>
`.trim();

  return codexJson({
    cwd,
    prompt,
    schema: WORKFLOW_SCHEMA,
    outputFile,
    key: null
  });
}

export async function reviewTask({
  cwd, runId, planPath, task, executionResponse,
  before, after, outputFile, recheck = false, identity
}) {
  const prompt = `
你是 AgentFlow 的独立验收 Agent（Codex），不是实现者。先读取项目根目录 AGENTS.md、PROJECT_MEMORY.md，并按关键词路由读取相关规范。
本次必须只读检查项目，禁止修改项目文件。
最终输出格式约束不妨碍你先调用只读工具。请先实际读取文件和检查代码，再输出结构化结论；不要仅因存在输出格式约束就提前返回 BLOCKED。

原始 Plan：
${planPath}

当前节点：
${JSON.stringify(task, null, 2)}

Antigravity 本轮完成报告：
${executionResponse || "(无)"}

执行前 Git 状态：
${before.statusFile}
执行前 Patch：
${before.patchFile}

执行后 Git 状态：
${after.statusFile}
执行后 Patch：
${after.patchFile}

模式：
${recheck ? "重新独立验收，不沿用上次结论。" : "正常验收"}

必须：
1. 自己读取原 Plan 的 sourceSections。
2. 自己检查真实代码、调用链、接口、页面和相关测试。
3. 区分本轮修改与用户原有工作区改动。
4. 每个 acceptanceCriteria 都必须给 PASS / FAIL / UNKNOWN 与证据。
5. 检查遗漏、实现偏差、边界、回归、无关改动、测试有效性。
6. “代码存在”不代表功能已真正接通。
7. 只有所有必须项有足够证据通过，才能 PASS。
8. 非阻塞优化只能放 nonBlockingNotes。
9. issues 只放阻塞当前节点的问题，并给出明确 requiredAction。
10. 无法判断关键验收项时不得猜测 PASS。
`.trim();

  return codexJson({
    cwd,
    prompt,
    schema: REVIEW_SCHEMA,
    outputFile,
    key: `${runId}:codex`, identity
  });
}

function summarizeStep(step) {
  if (!step) return "Antigravity 正在执行";
  const parts = [];
  if (step.step_type) parts.push(step.step_type);
  if (step.tool_name) parts.push(step.tool_name);
  if (step.state) parts.push(step.state);
  const delta = step.text_delta?.trim();
  if (delta) parts.push(delta.slice(-220));
  return parts.join(" · ") || "Antigravity 正在执行";
}

export async function runAntigravity({
  cwd, runId, prompt, conversationId,
  logDir, autoApprove, onProgress, identity, onConnected, lastStepIndex = -1, printTimeout = '30m'
}) {
  await fs.mkdir(logDir, { recursive: true });

  const args = [
    "-p", prompt,
    "--model", "gemini-3.8-flash-high",
    // 模型标识已固定高推理档位，当前CLI不接受该模型额外传入effort。
    "--output-format", "stream-json",
    // 执行时限由原生监管统一控制，避免CLI在策略时限之前提前退出。
    "--print-timeout", printTimeout
  ];
  if (conversationId) args.push("--conversation", conversationId);
  if (autoApprove) args.push("--dangerously-skip-permissions");

  const key = `${runId}:agy`;
  if (CANCELED.has(key)) return { status: "CANCELED", error: "运行已停止。" };
  const managed = await startManaged(process.env.AGENTFLOW_AGY_BIN || "agy", args, { cwd, key, identity });
  const child = managed.child;
  ACTIVE.set(key, child);

  const eventsFile = path.join(logDir, "antigravity.events.jsonl");
  const stderrFile = path.join(logDir, "antigravity.stderr.log");

  let result = null;
  let seenConversationId = conversationId || "";
  let inputIndex = null;
  let latestStepIndex = lastStepIndex;
  let connected = false;
  let eventWrite = Promise.resolve();
  let errorWrite = Promise.resolve();
  let stderrTail = '';
  const progressWrites = [];

  const outRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  outRl.on("line", (line) => {
    eventWrite = eventWrite.then(() => fs.appendFile(eventsFile, `${line}\n`, "utf8"));
    eventWrite.catch(() => {});
    let event;
    try { event = JSON.parse(line); } catch { return; }

    seenConversationId =
      event.conversation_id ||
      event.init?.conversation_id ||
      event.result?.conversation_id ||
      seenConversationId;

    if (event.event === "step_update" && event.step_update) {
      const step = event.step_update;
      if (step.step_type === 'user_input' && step.state === 'DONE' && step.step_index > lastStepIndex) inputIndex = step.step_index;
      if (Number.isInteger(step.step_index)) latestStepIndex = Math.max(latestStepIndex, step.step_index);
      if (!connected && modelConnectionProgress(step, inputIndex)) {
        connected = true;
        const recovered = onConnected?.();
        if (recovered) progressWrites.push(recovered);
      }
      const progress = onProgress?.(summarizeStep(event.step_update));
      if (progress) progressWrites.push(progress);
    }
    if (event.event === "result") {
      result = event.result;
    }
  });

  child.stderr.on("data", (x) => {
    const text = x.toString();
    stderrTail = (stderrTail + text).slice(-8000);
    errorWrite = errorWrite.then(() => fs.appendFile(stderrFile, text, "utf8"));
    errorWrite.catch(() => {});
  });

  managed.begin();
  const exit = await managed.closed.finally(() => managed.release());
  ACTIVE.delete(key);
  await Promise.all([eventWrite, errorWrite, ...progressWrites]);

  if (!result && exit.code !== 0) {
    return {
      status: "ERROR",
      error: `Antigravity exited with code ${exit.code}${stderrTail ? `: ${stderrTail}` : ''}`,
      conversation_id: seenConversationId,
      last_step_index: latestStepIndex
    };
  }

  return {
    ...(result || {}),
    last_step_index: latestStepIndex,
    conversation_id:
      result?.conversation_id || seenConversationId || ""
  };
}

export async function stopAgent(key, cwd) {
  CANCELED.add(key);
  if (cwd) return stopManaged(cwd, key);
  const child = ACTIVE.get(key);
  if (!child?.pid) return false;
  ACTIVE.delete(key);

  if (process.platform === "win32") {
    await new Promise((resolve) => {
      const killer = crossSpawn(
        "taskkill",
        ["/PID", String(child.pid), "/T", "/F"],
        { windowsHide: true, stdio: "ignore" }
      );
      killer.on("close", resolve);
      killer.on("error", resolve);
    });
    return true;
  }

  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    try { child.kill("SIGTERM"); } catch {}
  }
  return true;
}
