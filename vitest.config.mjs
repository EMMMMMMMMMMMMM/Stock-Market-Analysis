import { defineConfig } from "vitest/config";

// 原生集成套件限制文件级资源峰值；场景内部的真实多进程并发断言保持不变。
const nativeSuite = process.argv.some((arg) => arg.replaceAll("\\", "/").includes("agentflow/"));
export default defineConfig({ test: { maxWorkers: nativeSuite ? 3 : undefined } });
