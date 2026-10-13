import { mutateFile, statePath } from "./execution-service.mjs";
import fs from "node:fs/promises";
import { nativeRequest } from "./native-scope.mjs";

// 需要长期运行的服务须由独立管理入口启动，不能在原作用域里自行声明免清理。
export async function recordServiceHandoff(cwd, key, input) {
  if (!Number.isSafeInteger(input.pid) || input.pid < 1
    || !input.owner?.trim() || !input.stopMethod?.trim() || !input.reason?.trim()) {
    throw new Error("服务移交必须提供PID、负责人、停止方式及移交原因。");
  }
  const file = statePath(cwd, key);
  const state = JSON.parse(await fs.readFile(file, "utf8"));
  const executor = state.executor;
  if (!executor?.scope) throw new Error("当前执行器没有已登记的监管作用域。");
  const observed = await nativeRequest({ action: "service", pid: input.pid, scope: executor.scope });
  if (!observed.identity || observed.member) throw new Error("服务未转入独立监管范围，原作用域不能豁免成员。");
  const record = { ...input, identity: observed.identity, executionId: executor.executionId,
    transferredAt: new Date().toISOString(), scope: "独立服务管理入口" };
  await mutateFile(file, (current) => {
    if (current.executor?.executionId !== executor.executionId || current.phase === "STOPPED") {
      throw new Error("执行身份已变化，拒绝写入旧服务移交。");
    }
    current.serviceHandoffs ||= [];
    current.serviceHandoffs.push(record);
  });
  return record;
}
