import { launchScope } from "./native-scope.mjs";

// 模型由独立系统作用域启动；进程组不再承担后代监管和退出证明。
export async function startExecutorGroup(record, spec) {
  return launchScope(record, spec, (stream, data) => {
    (stream === 0 ? process.stdout : process.stderr).write(data);
  });
}
