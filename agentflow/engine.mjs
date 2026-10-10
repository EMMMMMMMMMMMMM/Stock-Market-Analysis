import fs from "node:fs/promises";
import fssync from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  compilePlan
} from "./agents.mjs";
import { findExecutable } from "./engine-support.mjs";
import { executeRun, controlRun, recheckRun } from "./runner.mjs";
import { parsePlanChecklist } from "./plan-checklist.mjs";
import { continueMode } from "./recovery.mjs";

const UPDATE_LOCKS = new Map();
const ACTIVE_RUNS = new Map();
let START_QUEUE = Promise.resolve();
const RUN_ID = /^run_[a-z0-9]+_[a-f0-9]{8}$/;
const PREPARED_ID = /^plan_[a-f0-9]{16}$/;
const BUSY_PHASES = new Set(["QUEUED", "ANTIGRAVITY_EXECUTING", "CODEX_REVIEWING", "CODEX_RECHECKING"]);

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

function phaseAgent(phase) {
  if (phase === "ANTIGRAVITY_EXECUTING") return "Antigravity";
  if (phase === "CODEX_REVIEWING" || phase === "CODEX_RECHECKING") return "Codex";
  return null;
}

function allowedActions(state) {
  if (state.phase === "WAITING_USER") return ["next", "recheck", "details", "stop"];
  if (state.phase === "BLOCKED" || state.phase === "ERROR") {
    return continueMode(state) ? ["continue_fix", "details", "stop"] : ["details", "stop"];
  }
  if (["QUEUED","ANTIGRAVITY_EXECUTING","CODEX_REVIEWING","CODEX_RECHECKING"].includes(state.phase)) {
    return ["details", "stop"];
  }
  return ["details"];
}

function publicState(state) {
  const total = state.tasks?.length || 0;
  const task = state.currentTaskIndex < total ? state.tasks[state.currentTaskIndex] : null;
  return {
    runId: state.runId,
    plan: { title: state.planTitle, path: state.planPath },
    phase: state.phase,
    agent: phaseAgent(state.phase),
    completedTasks: state.completedTasks || 0,
    totalTasks: total,
    currentTaskIndex: state.currentTaskIndex,
    currentTask: task,
    round: state.round,
    activity: state.activity || "",
    gateReason: state.gateReason || "",
    allowedActions: allowedActions(state),
    lastReview: state.lastReview || null,
    timeline: (state.timeline || []).slice(-30),
    updatedAt: state.updatedAt
  };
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
    this.projectRoot =
      process.env.AGENTFLOW_PROJECT_ROOT ||
      findGitRoot(this.moduleDir) ||
      findGitRoot(process.cwd());

    if (!this.projectRoot) throw new Error("找不到项目 Git 根目录。");

    this.projectRoot = path.resolve(this.projectRoot);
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
      state.failedPhase = state.phase;
      state.phase = "ERROR";
      state.gateReason = "SERVICE_RESTARTED";
      state.activity = "服务重启中断了执行，请检查工作区后重新选择计划";
      state.updatedAt = now();
      await writeJson(this.stateFile(entry.name), state);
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
    return {
      ready: !!agy && !!codex,
      agy: agy || null,
      codex: codex || null,
      model: "gemini-3.8-flash-high",
      autoApprove: !!this.config.antigravityAutoApprove,
      projectRoot: this.projectRoot
    };
  }

  async getState(runId) {
    return readJson(this.stateFile(runId));
  }

  async updateState(runId, fn) {
    const previous = UPDATE_LOCKS.get(runId) || Promise.resolve();
    const next = previous.then(async () => {
      const state = await this.getState(runId);
      if (!state) throw new Error(`Unknown run: ${runId}`);
      if (state.phase === "STOPPED") return state;
      const updated = (await fn(structuredClone(state))) || state;
      updated.updatedAt = now();
      await writeJson(this.stateFile(runId), updated);
      return updated;
    });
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

  async prepare(planPath) {
    const plan = await this.readPlan(planPath);
    const preparedId = `plan_${crypto.createHash("sha256").update(planPath + "\0" + plan.hash).digest("hex").slice(0, 16)}`;
    const file = path.join(this.runtimeDir, "prepared", `${preparedId}.json`);
    const cached = await readJson(file);
    if (cached?.planHash === plan.hash && cached.planPath === planPath) return cached;

    const workflowFile = path.join(this.runtimeDir, "prepared", `${preparedId}.workflow.json`);
    const workflow = await compilePlan({
      cwd: this.projectRoot,
      planPath,
      planText: plan.text,
      outputFile: workflowFile,
      defaultMaxRounds: this.config.maxReviewRounds
    });
    if (!Array.isArray(workflow.tasks) || !workflow.tasks.length) {
      throw new Error("计划没有可执行的未完成节点；这不代表整份方案已验收完成。");
    }

    const prepared = {
      preparedId,
      planPath,
      planHash: plan.hash,
      planTitle: workflow.planTitle,
      tasks: workflow.tasks
    };
    await writeJson(file, prepared);
    return prepared;
  }

  async start(preparedId) {
    const job = START_QUEUE.then(() => this.startRun(preparedId));
    START_QUEUE = job.catch(() => {});
    return job;
  }

  async startRun(preparedId) {
    if (!PREPARED_ID.test(preparedId)) throw new Error("无效的计划编号。");
    const preflight = await this.preflight();
    if (!preflight.ready) throw new Error(`缺少执行命令：${!preflight.agy ? "agy " : ""}${!preflight.codex ? "codex" : ""}`.trim());
    const latest = await this.status();
    if (latest && !["STOPPED", "COMPLETED", "ERROR"].includes(latest.phase)) {
      throw new Error(`已有未结束的流程：${latest.runId}（${latest.phase}）`);
    }
    const prepared = await readJson(path.join(this.runtimeDir, "prepared", `${preparedId}.json`));
    if (!prepared) throw new Error("找不到已准备的 Plan。");

    const current = await this.readPlan(prepared.planPath);
    if (current.hash !== prepared.planHash) {
      throw new Error("Plan 在确认后发生变化，请重新选择并解析。");
    }

    const runId = id("run");
    const state = {
      runId,
      ownerPid: process.pid,
      createdAt: now(),
      updatedAt: now(),
      planPath: prepared.planPath,
      planTitle: prepared.planTitle,
      planHash: prepared.planHash,
      tasks: prepared.tasks,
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
      timeline: [{ at: now(), type: "run_started", message: "AgentFlow 已启动" }]
    };
    await writeJson(this.stateFile(runId), state);
    await fs.writeFile(path.join(this.runtimeDir, "latest-run.txt"), runId, "utf8");
    this.launch(runId, () => this.execute(runId));
    return publicState(state);
  }

  launch(runId, fn) {
    const previous = ACTIVE_RUNS.get(runId);
    const run = () => Promise.resolve().then(fn)
      .catch(async (error) => {
        await this.updateState(runId, (s) => {
          if (s.phase === "STOPPED") return s;
          s.failedPhase = s.phase;
          s.phase = "ERROR";
          s.gateReason = "UNEXPECTED_ERROR";
          s.activity = String(error.message || error);
          s.timeline.push({ at: now(), type: "error", message: String(error.stack || error) });
          return s;
        });
      });
    const next = previous ? previous.then(run) : run();
    ACTIVE_RUNS.set(runId, next);
    next.finally(() => {
      if (ACTIVE_RUNS.get(runId) === next) ACTIVE_RUNS.delete(runId);
    });
  }

  async latestRunId() {
    try { return (await fs.readFile(path.join(this.runtimeDir, "latest-run.txt"), "utf8")).trim(); }
    catch { return null; }
  }

  async status(runId = null) {
    const idToUse = runId || await this.latestRunId();
    if (!idToUse) return null;
    const state = await this.getState(idToUse);
    return state ? publicState(state) : null;
  }

  async details(runId = null) {
    const idToUse = runId || await this.latestRunId();
    if (!idToUse) return null;
    const state = await this.getState(idToUse);
    if (!state) return null;
    return {
      snapshot: publicState(state),
      lastExecution: state.lastExecution,
      lastReview: state.lastReview,
      lastRoundDir: state.lastRoundDir
    };
  }

  async progress(runId, activity) {
    await this.updateState(runId, (s) => {
      if (s.phase === "STOPPED") return s;
      s.activity = activity;
      s.timeline.push({ at: now(), type: "antigravity_step", message: activity });
      s.timeline = s.timeline.slice(-120);
      return s;
    });
  }

  async execute(runId, extraRounds = 0) {
    return executeRun(this, runId, extraRounds);
  }

  async control(runId, action) {
    return controlRun(this, runId, action);
  }

  async recheck(runId) {
    return recheckRun(this, runId);
  }
}
