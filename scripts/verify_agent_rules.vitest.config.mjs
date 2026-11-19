import { fileURLToPath } from 'node:url';

// 复用前端已安装的测试运行时，规则检查不依赖原生执行器或供应商。
export default {
  root: fileURLToPath(new URL('../', import.meta.url)),
  resolve: { alias: { vitest: fileURLToPath(new URL('../app/node_modules/vitest/dist/index.js', import.meta.url)) } },
  test: { include: ['scripts/__tests__/agentRuleRouting.test.mjs'], maxWorkers: 1, testTimeout: 15000 },
};
