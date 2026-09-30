import fs from "node:fs/promises";
import path from "node:path";
import { runCapture } from "./agents.mjs";

export async function snapshotGit(projectRoot, dir, label) {
  await fs.mkdir(dir, { recursive: true });
  const excludeRuntime = ":(exclude).agentflow";
  const [status, patch] = await Promise.all([
    runCapture("git", ["status", "--porcelain=v1", "--untracked-files=all", "--", ".", excludeRuntime], { cwd: projectRoot }),
    runCapture("git", ["diff", "--binary", "--no-ext-diff", "HEAD", "--", ".", excludeRuntime], { cwd: projectRoot })
  ]);
  if (status.code !== 0 || patch.code !== 0) {
    throw new Error(`Git 快照失败：${status.stderr || patch.stderr}`);
  }
  const statusFile = path.join(dir, `${label}.status.txt`);
  const patchFile = path.join(dir, `${label}.patch`);
  await Promise.all([
    fs.writeFile(statusFile, status.stdout, "utf8"),
    fs.writeFile(patchFile, patch.stdout, "utf8")
  ]);
  return { statusFile, patchFile };
}

export function implementationPrompt({ planPath, task, round, feedback }) {
  return `
你是当前项目唯一实现 Agent（Antigravity）。

先读取项目根目录 AGENTS.md、PROJECT_MEMORY.md、原始 Plan，并按 AGENTS.md 的关键词路由读取相关专项规范和记忆分卷。原始 Plan 路径：${planPath}

当前只执行：
${JSON.stringify(task, null, 2)}

Round：${round}

${feedback ? `上一轮 Codex 验收未通过。优先处理以下阻塞问题：\n${JSON.stringify(feedback.issues, null, 2)}` : ""}

规则：
1. 只执行当前节点，不提前做后续节点；若当前节点已完成，应提供证据，不重复改动。
2. 保留现有工作区改动，不执行 git reset、git clean 或覆盖无关文件。
3. 先确认原 Plan 的未完成 checklist、依赖、验收条件和归档状态；不得将已勾选项重新实施。
4. 可以修改代码并运行必要测试与浏览器验证，必须确认调用链真实接通。
5. 遵守项目分层、中文注释、算法权威源和数据三态要求；不做无关重构。
6. 验收完成后停止，不自行进入下一节点，不自行归档计划。
7. 最终回复包含实现内容、修改文件、测试证据和未验证项。
`.trim();
}

export async function findExecutable(command) {
  const bases = path.isAbsolute(command)
    ? [command]
    : (process.env.PATH || "").split(path.delimiter).map((dir) => path.join(dir, command));
  const suffixes = process.platform === "win32" && !path.extname(command)
    ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";")
    : [""];
  for (const base of bases) {
    for (const suffix of suffixes) {
      const candidate = base + suffix;
      try {
        await fs.access(candidate, fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}
