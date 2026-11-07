import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ensureRoundBudget } from './round-budget.mjs';
import { findExecutable, snapshotGit } from "./engine-support.mjs";
import { preparePlan } from "./preparation.mjs";
import { reviewContext, submitReview } from "./review-service.mjs";
import { executeRun, controlRun, recheckRun } from "./runner.mjs";
import { parsePlanChecklist } from "./plan-checklist.mjs";
import { publicState, brief } from "./state-view.mjs";
import { withStateLock } from "./state-lock.mjs";
import { policySchema } from "./contracts.mjs";
import { handoffAction } from "./handoff-service.mjs";
import { repositoryVersion, guardOperation } from "./repository-guard.mjs";
import { stopManaged } from "./execution-service.mjs";
import { activeTask, restoreNode } from "./node-history.mjs";
import { executionIdentity, sameExecution } from "./execution-identity.mjs";
import { assertRepositoryAvailable } from "./repository-lease.mjs";

const UPDATE_LOCKS = new Map();
const ACTIVE_RUNS = new Map();
let START_QUEUE = Promise.resolve();
const RUN_ID = /^run_[a-z0-9]+_[a-f0-9]{8}$/;
const PREPARED_ID = /^plan_[a-f0-9]{16}$/;
const BUSY_PHASES = new Set(["QUEUED", "ANTIGRAVITY_EXECUTING", "CODEX_REVIEWING", "CODEX_RECHECKING", "STOPPING", "PAUSING"]);

function now() { return new Date().toISOString(); }
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}
function id(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}
async function ensureDir(dir) { await fs.mkdir(dir, { recursive: true }); }

function findGitRoot(start) {
  let p = path.resolve(start);
  while (true) {
    if (fssync.existsSync(path.join(p, ".git"))) return p;
    const up = path.dirname(p);
    if (up === p) return null;
    p = up;
  }
}

async function readJson(file, fallback = null) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch (e) { if (e.code === "ENOENT") return fallback; throw e; }
}

async function writeJson(file, value) {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await fs.rename(tmp, file);
}

function inside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export class AgentFlow {
  constructor({ moduleDir }) {
    this.moduleDir = moduleDir;
    this.config = null;
    this.projectRoot = null;
    this.runtimeDir = null;
  }

  async init() {
    this.config = JSON.parse(
      await fs.readFile(path.join(this.moduleDir, "config.json"), "utf8")
    );
    this.config.mode = process.env.AGENTFLOW_MODE || this.config.mode || "cli";
    if (!["conversation", "cli"].includes(this.config.mode)) throw new Error("AGENTFLOW_MODE 必须为 conversation 或 cli。");
    this.projectRoot =
      process.env.AGENTFLOW_PROJECT_ROOT ||
      findGitRoot(this.moduleDir) ||
      findGitRoot(process.cwd());

    if (!this.projectRoot) throw new Error("找不到项目 Git 根目录。");

    this.projectRoot = await fs.realpath(path.resolve(this.projectRoot));
    this.runtimeDir = path.join(this.projectRoot, ".agentflow");
    await ensureDir(path.join(this.runtimeDir, "prepared"));
    await ensureDir(path.join(this.runtimeDir, "runs"));
  }

  async recoverInterruptedRuns() {
    const entries = await fs.readdir(path.join(this.runtimeDir, "runs"), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !RUN_ID.test(entry.name)) continue;
      const state = await this.getState(entry.name);
      if (!state || !BUSY_PHASES.has(state.phase)) continue;
      if (processAlive(state.ownerPid)) continue;
      if (state.stopNeedsLegacyConfirmation || (!state.protocolVersion && ["ANTIGRAVITY_EXECUTING", "CODEX_REVIEWING", "CODEX_RECHECKING"].includes(state.phase))) {
        await this.updateState(entry.name, (s) => { s.phase = "BLOCKED"; s.gateReason = "LEGACY_EXECUTOR_UNVERIFIED"; s.stopNeedsLegacyConfirmation = true; s.activity = "旧运行未登记执行器身份，须核实旧服务及执行器退出，不能盲目重启"; return s; });
        continue;
      }
      if (state.phase === "STOPPING") {
        const confirmed = await stopManaged(this.projectRoot, `${state.runId}:${state.executor?.kind || "agy"}`);
        if (confirmed) await this.updateState(entry.name, (s) => {
          if (s.cleanupIntent && s.cleanupIntent !== "STOPPING" && !s.stopRequested) {
            s.interruptedPhase = s.cleanupIntent;
            s.interruptedAction = ["CODEX_REVIEWING", "CODEX_RECHECKING", "PAUSING"].includes(s.cleanupIntent)
              || s.pendingAction === "review" ? "review" : "execute";
            if (s.cleanupIntent === "PAUSING" && s.pendingRecheck) restoreNode(s, s.pendingRecheck);
            s.phase = "ERROR"; s.gateReason = "SERVICE_RESTARTED";
            s.activity = "遗留作用域已清理，请按原中断动作恢复当前节点";
            delete s.cleanupIntent;
          } else { s.phase = "STOPPED"; s.activity = "重启后已确认原停止请求完成"; }
          return s;
        });
        continue;
      }
      await this.updateState(entry.name, (current) => {
        if (!BUSY_PHASES.has(current.phase) || processAlive(current.ownerPid)) return current;
        current.phase = "ERROR";
        current.interruptedPhase = state.phase;
        current.interruptedAction = ["CODEX_REVIEWING", "CODEX_RECHECKING", "PAUSING"].includes(state.phase) || state.pendingAction === "review" ? "review" : "execute";
        if (state.phase === "PAUSING" && current.pendingRecheck) restoreNode(current, current.pendingRecheck);
        current.gateReason = "SERVICE_RESTARTED";
        current.activity = "服务重启中断了执行，请检查工作区后恢复当前节点";
        return current;
      });
    }
  }

  stateFile(runId) {
    if (!RUN_ID.test(runId)) throw new Error("无效的运行编号。");
    return path.join(this.runtimeDir, "runs", runId, "state.json");
  }

  async writeRunJson(file, value) {
    await writeJson(file, value);
  }

  async preflight() {
    const agy = await findExecutable(process.env.AGENTFLOW_AGY_BIN || "agy");
    const codex = await findExecutable(process.env.AGENTFLOW_CODEX_BIN || "codex");
    const python = await findExecutable(process.env.AGENTFLOW_PYTHON_BIN || (process.platform === "win32" ? "python" : "python3"));
    return {
      ready: ["win32", "darwin"].includes(process.platform) && !!python && !!agy && (this.config.mode === "conversation" || !!codex),
      projectAccess: "CHECKED_IN_NATIVE_GUARD_BEFORE_MODEL_PERMIT",
      python: python || null,
      agy: agy || null,
      codex: codex || null,
      model: "gemini-3.8-flash-high",
      autoApprove: !!this.config.antigravityAutoApprove,
      projectRoot: this.projectRoot,
      mode: this.config.mode
    };
  }

  async getState(runId) {
    return readJson(this.stateFile(runId));
  }

  async updateState(runId, fn) {
    const previous = UPDATE_LOCKS.get(runId) || Promise.resolve();
    const file = this.stateFile(runId);
    const next = previous.then(() => withStateLock(file, async () => {
      const state = await this.getState(runId);
      if (!state) throw new Error(`Unknown run: ${runId}`);
      if (state.phase === "STOPPED") return state;
      const updated = (await fn(structuredClone(state))) || state;
      updated.updatedAt = now();
      return updated;
    }, { file, serialize: (value) => JSON.stringify(value, null, 2) }));
    UPDATE_LOCKS.set(runId, next.catch(() => {}));
    return next;
  }

  async listPlans() {
    const found = [];
    const seen = new Set();

    const walk = async (dir) => {
      let entries;
      try { entries = await fs.readdir(dir, { withFileTypes: true }); }
      catch { return; }
      for (const entry of entries) {
        if (["node_modules", ".git", ".agentflow"].includes(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile() && /\.md$/i.test(entry.name) && entry.name !== "README.md") {
          const rel = path.relative(this.projectRoot, full);
          if (!seen.has(rel)) {
            const text = await fs.readFile(full, "utf8");
            const { pendingCount } = parsePlanChecklist(text);
            if (!pendingCount) continue;
            seen.add(rel);
            const st = await fs.stat(full);
            found.push({ path: rel, name: entry.name, pendingCount, modifiedAt: st.mtime.toISOString() });
          }
        }
      }
    };

    for (const root of this.config.planRoots) {
      await walk(path.resolve(this.projectRoot, root));
    }

    const score = (x) => {
      const s = `${x.path} ${x.name}`.toLowerCase();
      return (s.includes("待实现") ? 100 : 0)
        + (s.includes("实施计划") ? 90 : 0)
        + (s.includes("设计方案") ? 80 : 0)
        + (s.includes("计划") ? 50 : 0)
        + (s.includes("plan") ? 40 : 0);
    };

    found.sort((a, b) => score(b) - score(a) || b.modifiedAt.localeCompare(a.modifiedAt));
    return found.slice(0, this.config.maxPlanResults).map((x, i) => ({ id: String(i + 1), ...x }));
  }

  async readPlan(planPath) {
    const full = path.resolve(this.projectRoot, planPath);
    const real = await fs.realpath(full);
    const allowed = await Promise.all(this.config.planRoots.map((root) => fs.realpath(path.resolve(this.projectRoot, root))));
    if (!/\.md$/i.test(real) || !allowed.some((root) => inside(root, real))) {
      throw new Error("Plan 必须位于待实现的计划目录内。");
    }
    const text = await fs.readFile(real, "utf8");
    if (!parsePlanChecklist(text).pendingCount) {
      throw new Error("Plan 没有未勾选的 Checklist；这不代表整份方案已验收完成。");
    }
    const hash = crypto.createHash("sha256").update(text).digest("hex");
    return { full: real, text, hash };
  }

  async prepare(planPath, options) {
    return preparePlan(this, planPath, options);
  }

  async start(preparedId, policy) {
    const latestFile = path.join(this.runtimeDir, "latest-run.txt");
    const job = START_QUEUE.then(async () => {
      const started = await withStateLock(latestFile, () => this.startRun(preparedId, policy),
        { file: latestFile, serialize: (state) => state.runId });
      this.launch(started.runId, () => this.execute(started.runId));
      return started;
    });
    START_QUEUE = job.catch(() => {});
    return job;
  }

  async startRun(preparedId, inputPolicy) {
    if (!PREPARED_ID.test(preparedId)) throw new Error("无效的计划编号。");
    const latest = await this.status();
    if (latest && !["STOPPED", "COMPLETED"].includes(latest.phase)) {
      throw new Error(`已有未结束的流程：${latest.runId}（${latest.phase}）`);
    }
    const prepared = await readJson(path.join(this.runtimeDir, "prepared", `${preparedId}.json`));
    if (!prepared) throw new Error("找不到已准备的 Plan。");
    const preflight = await this.preflight();
    const mode = prepared.mode || "cli";
    const policy = mode === "conversation" ? policySchema.parse(inputPolicy || {}) : null;
    if (mode !== "conversation" && inputPolicy) throw new Error("对话轮换及批次连续授权仅支持对话模式。");
    if (!preflight.python || !["win32", "darwin"].includes(process.platform) || !preflight.agy || (mode === "cli" && !preflight.codex)) throw new Error("缺少当前模式执行命令；原生监管需要Windows／macOS与Python3。");
    await assertRepositoryAvailable(this.projectRoot);

    const current = await this.readPlan(prepared.planPath);
    if (current.hash !== prepared.planHash) {
      throw new Error("Plan 在确认后发生变化，请重新选择并解析。");
    }

    const runId = id("run");
    const state = {
      runId,
      protocolVersion: "1.4.0",
      ownerPid: process.pid,
      createdAt: now(),
      updatedAt: now(),
      planPath: prepared.planPath,
      planTitle: prepared.planTitle,
      planHash: prepared.planHash,
      mode,
      policy,
      chatStats: { reviews: 0, failureStreak: 0 },
      tasks: policy?.maxRounds ? prepared.tasks.map((task) => ({ ...task, maxRounds: policy.maxRounds })) : prepared.tasks,
      currentTaskIndex: 0,
      completedTasks: 0,
      round: 1,
      phase: "QUEUED",
      gateReason: "",
      activity: "任务已进入队列",
      antigravityConversationId: "",
      lastExecution: null,
      lastReview: null,
      lastRoundDir: "",
      dispatchEpoch: 0,
      pendingAction: "execute",
      budget: { executions: 0 },
      budgetDeadline: policy?.timeLimitScope === "batch" ? Date.now() + policy.maxDurationMs : null,
      authorization: { at: now(), source: policy?.authorizationSource || "用户在当前Codex对话选定计划并确认开始", autoAdvance: !!policy?.autoAdvance },
      timeline: [{ at: now(), type: "run_started", message: "AgentFlow 已启动" }]
    };
    ensureRoundBudget(state);
    state.repository = await repositoryVersion(this, state);
    state.approvedPlanContractHash = state.repository.planContractHash;
    state.approvedPlanFile = path.join(this.runtimeDir, "runs", runId, "approved-plan.md");
    await ensureDir(path.dirname(state.approvedPlanFile));
    await fs.writeFile(state.approvedPlanFile, current.text);
    await writeJson(this.stateFile(runId), state);
    return publicState(state);
  }

  launch(runId, fn) {
    const captured = this.getState(runId).then((s) => executionIdentity(s));
    const previous = ACTIVE_RUNS.get(runId);
    const run = () => captured.then(() => fn())
      .catch(async (error) => {
        const identity = await captured.catch(() => null);
        await this.updateState(runId, (s) => {
          if (!sameExecution(s, identity)) return s;
          if (s.phase === "STOPPED") return s;
          if (["STOPPED", "STOPPING", "PAUSING"].includes(s.phase)) return s;
          s.failedPhase = s.phase;
          s.phase = error.code === "PROJECT_ACCESS_DENIED" ? "BLOCKED" : "ERROR";
          s.gateReason = error.code === "PROJECT_ACCESS_DENIED" ? error.code
            : String(error.message).startsWith("REPOSITORY_CHANGED") ? "REPOSITORY_CHANGED" : "UNEXPECTED_ERROR";
          s.activity = String(error.message || error);
          s.timeline.push({ at: now(), type: "error", message: String(error.stack || error) });
          return s;
        });
      });
    const next = previous ? previous.then(run) : run();
    ACTIVE_RUNS.set(runId, next);
    next.finally(() => {
      if (ACTIVE_RUNS.get(runId) === next) ACTIVE_RUNS.delete(runId);
    }).catch(() => {});
  }

  async latestRunId() {
    try { return (await fs.readFile(path.join(this.runtimeDir, "latest-run.txt"), "utf8")).trim(); }
    catch { return null; }
  }

  async status(runId = null) {
    const idToUse = runId || await this.latestRunId();
    if (!idToUse) return null;
    const state = await this.getState(idToUse);
    if (!state) return null;
    const result = publicState(state);
    if (["COMPLETED", "WAITING_USER"].includes(state.phase) && state.acceptedVersion) {
      const current = await snapshotGit(this.projectRoot, path.dirname(this.stateFile(idToUse)), "status-current", { persist: false });
      result.currentVersionMatchesPassed = current.fingerprint === state.acceptedVersion.fingerprint;
      if (!result.currentVersionMatchesPassed) result.activity = "代码在通过后已变化，需要重新验收；历史PASS仅对应已记录版本";
    }
    return result;
  }

  async details(runId = null) {
    const idToUse = runId || await this.latestRunId();
    if (!idToUse) return null;
    const state = await this.getState(idToUse);
    if (!state) return null;
    return {
      snapshot: publicState(state),
      task: activeTask(state) || null,
      nodeReceipts: (state.nodeReceipts || []).map(({ taskId, valid, version, reviewFile }) => ({ taskId, valid, version, reviewFile })),
      timeline: (state.timeline || []).slice(-10).map((event) => ({ ...event, message: brief(event.message) })),
      stateFile: this.stateFile(idToUse),
      executionFile: state.lastRoundDir ? path.join(state.lastRoundDir, "antigravity.result.json") : null,
      lastReview: state.lastReview,
      reviewRequest: state.reviewRequest || null,
      lastRoundDir: state.lastRoundDir
    };
  }

  async progress(runId, activity, identity) {
    await this.updateState(runId, (s) => {
      if (identity && !sameExecution(s, identity)) return s;
      if (s.phase === "STOPPED") return s;
      const timestamp = Date.now();
      if (s.activity === activity || timestamp - (s.lastProgressAt || 0) < (this.config.progressIntervalMs || 15000)) return s;
      s.lastProgressAt = timestamp;
      s.activity = activity;
      s.timeline.push({ at: now(), type: "antigravity_step", message: activity });
      s.timeline = s.timeline.slice(-120);
      return s;
    });
  }

  async execute(runId, extraRounds = 0) {
    return executeRun(this, runId, extraRounds);
  }

  async control(runId, action, controllerToken, options = {}) {
    return guardOperation(this, runId, () => controlRun(this, runId, action, controllerToken, options), { action, taskId: options.taskId });
  }

  async recheck(runId) {
    return recheckRun(this, runId);
  }

  async reviewContext(runId, token) { return guardOperation(this, runId, () => reviewContext(this, runId, token)); }

  async submitReview(runId, requestId, review, token) { return guardOperation(this, runId, () => submitReview(this, runId, requestId, review, token)); }

  async handoff(runId, input) { return guardOperation(this, runId, () => handoffAction(this, runId, input)); }
}
