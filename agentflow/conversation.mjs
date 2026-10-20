import crypto from "node:crypto";

const STOP_PHASES = new Set(["HANDOFF_REQUIRED", "AWAITING_REVIEW", "WAITING_USER", "BLOCKED", "COMPLETED", "ERROR", "STOPPED", "PAUSING"]);
const ACTION_LABELS = {
  next: "继续下一节点",
  recheck: "重新验收当前节点",
  continue_fix: "继续整改",
  extend_rounds: '按明确授权追加一轮',
  stop: "停止",
  accept_changes: "核查并显式接纳仓库变化",
  resolve_stalled: "核查相关修改并提交整改策略"
};

export function summarizePlans(plans) {
  const disclaimer = "扫描只读取 Checklist 标记，不代表整份方案已验收完成；标记数不等于实施节点数，归档还须满足项目归档闸门。";
  if (!plans.length) return `目前未扫描到含未勾选 Checklist 的候选计划。${disclaimer}`;
  return [
    `找到 ${plans.length} 个候选计划，请让用户在对话中选择具体文件：`,
    ...plans.map((plan) => `${plan.id}. ${plan.name}（未勾选标记 ${plan.pendingCount} 项；${plan.path}）`),
    disclaimer
  ].join("\n");
}

export function summarizePrepared(prepared) {
  if (!prepared.tasks) return `${prepared.instructions}\n计划：${prepared.planPath}\n内容哈希：${prepared.planHash}`;
  return [
    `计划：${prepared.planTitle}（${prepared.planPath}）`,
    `解析出 ${prepared.tasks.length} 个节点：`,
    ...prepared.tasks.map((task, index) => [
      `${index + 1}. ${task.id} ${task.title}`,
      `   目标：${task.objective}`,
      `   依赖：${task.dependsOn?.length ? task.dependsOn.join("、") : "无"}`,
      `   验收：${task.acceptanceCriteria?.map((item) => item.text).join("；") || "未列出"}`
    ].join("\n")),
    "请在对话中展示节点，等待用户明确确认开始。"
  ].join("\n");
}

export function cursorForSnapshot(snapshot) {
  if (!snapshot) return "";
  const relevant = {
    phase: snapshot.phase,
    currentTaskIndex: snapshot.currentTaskIndex,
    completedTasks: snapshot.completedTasks,
    round: snapshot.round,
    reviewRequestId: snapshot.reviewRequestId,
    handoffId: snapshot.handoff?.id,
    controllerEpoch: snapshot.controllerEpoch,
    gateReason: snapshot.gateReason,
    networkRetry: snapshot.networkRetry,
    reviewVerdict: snapshot.lastReview?.verdict,
    reviewSummary: snapshot.lastReview?.summary
  };
  return crypto.createHash("sha256").update(JSON.stringify(relevant)).digest("hex").slice(0, 20);
}

export function summarizeSnapshot(snapshot) {
  if (!snapshot) return "目前没有 AgentFlow 运行记录。";
  const task = snapshot.currentTask;
  const lines = [
    `计划：${snapshot.plan.title}`,
    `状态：${snapshot.phase}；已完成 ${snapshot.completedTasks}/${snapshot.totalTasks} 个节点。`
  ];
  if (task) {
    lines.push(`当前节点：${task.id} ${task.title}；第 ${snapshot.round} 轮。`);
    if (task.objective) lines.push(`要实现：${task.objective}`);
  }
  if (snapshot.agent) lines.push(`当前执行者：${snapshot.agent}`);
  if (snapshot.activity) lines.push(`进度：${snapshot.activity}`);
  if (snapshot.lastReview) {
    lines.push(`Codex 验收：${snapshot.lastReview.verdict}；${snapshot.lastReview.summary}`);
    for (const item of snapshot.lastReview.issues || []) {
      lines.push(`待修复：${item.title}；${item.requiredAction}`);
    }
  }
  if (snapshot.phase === "HANDOFF_REQUIRED") {
    lines.push("调用 agentflow_handoff 取得短交接并预约，通过桌面 create_thread 在同一项目创建新对话，接手后旧对话停止控制。");
  } else if (snapshot.phase === "AWAITING_REVIEW") {
    lines.push("调用 agentflow_review_context，由当前 Codex 对话独立验收，再提交 agentflow_submit_review；无需启动额外验收进程。");
  } else if (snapshot.phase === "WAITING_USER") {
    lines.push("当前节点已通过，流程已暂停。请让用户在对话中选择继续下一节点、重新验收或停止。");
  } else if (snapshot.phase === "BLOCKED") {
    lines.push(`流程已阻塞。原因：${snapshot.gateReason || "未说明"}。`);
  } else if (snapshot.phase === "COMPLETED") {
    lines.push("本次运行的全部节点已完成；这不代表整份方案已验收完成或可以归档，仍须核对原方案和归档闸门。");
  } else if (snapshot.phase === "ERROR" || snapshot.phase === "STOPPED") {
    lines.push(`流程已${snapshot.phase === "ERROR" ? "出错" : "停止"}。`);
  }
  if (snapshot.phase === "STOPPING") lines.push("仍在确认停止；确认退出前不能启动另一批次。");
  if (snapshot.acceptedVersion) lines.push(`验收通过的代码版本：${snapshot.acceptedVersion.fingerprint.slice(0, 12)}；后续修改需要复验。`);
  const actions = snapshot.allowedActions?.filter((action) => ACTION_LABELS[action]) || [];
  if (actions.length) lines.push(`可选操作：${actions.map((action) => ACTION_LABELS[action]).join("、")}。`);
  return lines.join("\n");
}

export async function waitForSnapshot(flow, runId, afterCursor, timeoutMs = 20000) {
  const duration = Math.min(25000, Math.max(0, timeoutMs));
  const deadline = Date.now() + duration;
  while (true) {
    const snapshot = await flow.status(runId);
    if (!snapshot) return { snapshot: null, cursor: "", changed: false };
    const cursor = cursorForSnapshot(snapshot);
    if (!afterCursor || cursor !== afterCursor || STOP_PHASES.has(snapshot.phase) || Date.now() >= deadline) {
      const changed = !afterCursor || cursor !== afterCursor;
      return { snapshot: changed || STOP_PHASES.has(snapshot.phase) ? snapshot : null, cursor, changed };
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, Math.max(0, deadline - Date.now()))));
  }
}
