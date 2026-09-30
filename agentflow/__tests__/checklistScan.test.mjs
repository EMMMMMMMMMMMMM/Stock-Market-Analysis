import { test } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentFlow } from "../engine.mjs";
import { summarizePlans, summarizeSnapshot } from "../conversation.mjs";

const moduleDir = path.dirname(fileURLToPath(new URL("../index.mjs", import.meta.url)));

async function withPlan(text, verify) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agentflow-checklist-"));
  const planPath = "docs/待实现的计划/设计方案_测试.md";
  const archivedPath = "docs/已实现的计划/设计方案_归档.md";
  const previousRoot = process.env.AGENTFLOW_PROJECT_ROOT;
  try {
    await fs.mkdir(path.dirname(path.join(root, planPath)), { recursive: true });
    await fs.mkdir(path.dirname(path.join(root, archivedPath)), { recursive: true });
    await fs.writeFile(path.join(root, planPath), text);
    await fs.writeFile(path.join(root, archivedPath), "- [ ] 归档文件不作为候选\n");
    process.env.AGENTFLOW_PROJECT_ROOT = root;
    const flow = new AgentFlow({ moduleDir });
    await flow.init();
    await verify(flow, planPath, archivedPath);
  } finally {
    if (previousRoot === undefined) delete process.env.AGENTFLOW_PROJECT_ROOT;
    else process.env.AGENTFLOW_PROJECT_ROOT = previousRoot;
    await fs.rm(root, { recursive: true, force: true });
  }
}

test.each([
  ["已勾父项下的未勾子项", "- [x] 实现阶段\n  - [ ] 浏览器验收\n", 1],
  ["仅有两空格缩进子项", "  - [ ] 补齐验证\n", 1],
  ["多层子项及制表符缩进", "- [x] 准备\n  - [X] 实现\n\t- [ ] 定向测试\n      - [ ] 边界验证\n", 2],
  ["星号加号和有序列表", "* [ ] 第一项\n+ [ ] 第二项\n1. [ ] 第三项\n2) [x] 已完成\n", 3],
  ["围栏代码块示例", "- [ ] 真实任务\n```md\n- [ ] 示例\n```\n", 1],
  ["波浪线及较长围栏", "~~~~md\n- [ ] 示例\n~~~\n- [ ] 仍在代码块\n~~~~\n- [ ] 真实任务\n", 1],
  ["列表内部围栏代码块", "- [x] 使用说明\n  ```md\n  - [ ] 示例\n  ```\n  - [ ] 真实子任务\n", 1],
  ["列表标记后直接开启围栏", "- ```md\n  - [ ] 示例\n  ```\n- [ ] 真实任务\n", 1],
  ["根级缩进代码块", "    - [ ] 代码示例\n\n- [ ] 真实任务\n", 1],
  ["列表内部缩进代码块", "- [x] 使用说明\n\n      - [ ] 代码示例\n\n  - [ ] 真实子任务\n", 1],
  ["列表内部四空格合法子项", "- [x] 父阶段\n    - [ ] 真实子任务\n", 1],
  ["列表标记后五空格属于代码", "-     [ ] 代码示例\n- [ ] 真实任务\n", 1],
  ["列表标记后四空格仍是任务", "-    [ ] 真实任务\n", 1],
  ["未闭合围栏后的内容", "- [ ] 真实任务\n```md\n- [ ] 示例\n", 1],
  ["空文本", "", 0],
  ["仅有代码块示例", "```md\n- [ ] 示例\n```\n", 0],
  ["全部已勾但注明待验收", "# 进行中，尚未验收\n- [x] 实现阶段\n  - [X] 实现子项\n", 0],
  ["行内引用及非法标记", "说明：`- [ ] 示例`\n- [] 非法\n- [ ]缺少分隔\n> - [ ] 引用\n", 0],
  ["字节顺序标记及换行兼容", "\uFEFF- [x] 父项\r\n  - [ ] 子项\r\n", 1],
])("扫描和读取一致处理：%s", async (_name, text, expectedCount) => {
  // 准备真实临时目录，同时放入一个必须排除的归档文件。
  await withPlan(text, async (flow, planPath, archivedPath) => {
    // 执行生产扫描入口和计划读取入口。
    const plans = await flow.listPlans();

    // 验收真实待办计数、读取资格和归档边界一致。
    if (expectedCount > 0) {
      assert.equal(plans.length, 1);
      assert.equal(plans[0].path, planPath);
      assert.equal(plans[0].pendingCount, expectedCount);
      assert.equal((await flow.readPlan(planPath)).text, text);
    } else {
      assert.deepEqual(plans, []);
      await assert.rejects(flow.readPlan(planPath), /没有未勾选.*不代表.*验收/);
    }
    await assert.rejects(flow.readPlan(archivedPath), /待实现的计划目录/);
  });
});

test("无候选只说明未扫描到待办，不能暗示验收完成", () => {
  const summary = summarizePlans([]);
  assert.match(summary, /未扫描到.*未勾选/);
  assert.match(summary, /不代表.*验收完成/);
  assert.doesNotMatch(summary, /全部.*已完成/);
});

test("候选计数明确是未勾选标记而非实施节点或验收结论", () => {
  const summary = summarizePlans([{ id: "1", name: "测试计划", path: "测试.md", pendingCount: 2 }]);
  assert.match(summary, /未勾选标记 2 项/);
  assert.match(summary, /不等于.*实施节点数/);
  assert.match(summary, /不代表.*验收完成/);
});

test("运行节点完成不扩大为整份方案验收或归档完成", () => {
  const summary = summarizeSnapshot({
    plan: { title: "测试计划" }, phase: "COMPLETED", completedTasks: 1,
    totalTasks: 1, currentTask: null, allowedActions: [],
  });
  assert.match(summary, /本次运行.*节点.*完成/);
  assert.match(summary, /不代表.*方案.*验收.*归档/);
});
