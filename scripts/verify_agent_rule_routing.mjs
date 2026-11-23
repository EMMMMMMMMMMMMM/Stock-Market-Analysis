import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const root = process.cwd();
const plan = 'docs/已实现的计划/设计方案_Agent规则入口模块化与记忆索引精简.md';
const engineering = 'docs/规范/规范_工程开发与验收.md';
const control = 'docs/规范/规范_AgentFlow控制.md';
const flowMemory = 'docs/记忆/记忆_AgentFlow授权与运行状态.md';
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n');
const checks = [];
function check(name, action) {
  try { action(); checks.push({ name, status: 'PASS' }); }
  catch (error) { checks.push({ name, status: 'FAIL', reason: error.message }); }
}
const documents = ['AGENTS.md', 'PROJECT_MEMORY.md', engineering, control, flowMemory,
  'docs/规范/规范_需求与设计方案.md', 'docs/规范/规范_UI样式一致性.md',
  'docs/记忆/记忆_用户偏好.md', 'docs/记忆/记忆_实现硬约束.md', plan];
const content = Object.fromEntries(documents.map((file) => [file, read(file)]));
const stripLinks = (text) => text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim();
const slug = (heading) => heading.toLowerCase().replace(/[`*]/g, '')
  .replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');
let linkCount = 0;
for (const [file, text] of Object.entries(content)) {
  check(`本地链接与章节：${file}`, () => {
    const links = [...text.matchAll(/(?<!!)\[[^\]]+\]\((?:<([^>]+)>|([^\s)]+))\)/g)];
    for (const match of links) {
      const target = match[1] || match[2];
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const [relative, anchor] = target.split('#');
      const resolved = relative ? path.resolve(root, path.dirname(file), decodeURIComponent(relative)) : path.join(root, file);
      assert.ok(fs.existsSync(resolved), `${target} 不存在`);
      if (anchor) {
        const headings = [...fs.readFileSync(resolved, 'utf8').matchAll(/^#{1,6}\s+(.+)$/gm)].map((item) => slug(item[1]));
        assert.ok(headings.includes(decodeURIComponent(anchor)), `${target} 章节不存在`);
      }
      linkCount += 1;
    }
  });
}
for (const file of ['AGENTS.md', 'PROJECT_MEMORY.md']) check(`入口长度：${file}`, () => assert.ok(content[file].length <= 3000));
for (let section = 1; section <= 6; section += 1) check(`旧章节定位：2.${section}`, () => assert.ok(content['AGENTS.md'].includes(`### 2.${section} `)));
check('路由：行为、路径与关键词联合，多项取并集', () => {
  for (const term of ['任务行为', '路径', '关键词', '取并集', '实际读取', '任务扩展', '派发或交接']) assert.ok(content['AGENTS.md'].includes(term), term);
});
check('无法判断、冲突与核读记录的兜底', () => {
  for (const term of ['无法判断', '只读定位', '必要正文', '历史快照', '旧授权', '已读章节／来源', '自动加载器', '续接／交接']) assert.ok(content['AGENTS.md'].includes(term), term);
});
const rows = Object.fromEntries(content['AGENTS.md'].split('\n').filter((line) => /^\| (?:工程|UI|实现边界|算法|数据|方案|流程) \|/.test(line))
  .map((line) => { const columns = line.split('|').map((value) => value.trim()); return [columns[1], columns.slice(2).join('|')]; }));
for (const [name, module, terms] of [
  ['按钮任务无样式关键词仍命中UI', 'UI', ['按钮', 'app/src/components/', '规范_UI样式一致性.md']],
  ['前端布局与主题路径命中UI', 'UI', ['app/src/pages/', 'app/src/layouts/', 'app/src/styles/', 'app/src/theme.ts']],
  ['代码实施与审查命中工程', '工程', ['修改代码', '审查', '规范_工程开发与验收.md']],
  ['信号协议回测读取权威与已证边界', '算法', ['信号', '协议', 'backtest/', 'docs/BS信号计算逻辑.md', 'indicators.ts', 'sellProtocol.ts', 'patterns.ts', '记忆_算法已证结论.md', '算法_台账_证伪红线与决策总表.md']],
  ['抓取缓存写入读取数据规范', '数据', ['fetch_', 'pool_', '规范_数据抓取与缓存.md']],
  ['流程仅明确使用或维护时命中', '流程', ['明确运行', 'agentflow/', '规范_AgentFlow控制.md']],
]) check(`路由声明覆盖：${name}`, () => terms.forEach((term) => assert.ok(rows[module]?.includes(term), term)));
check('UI间接调用链与入口路径声明', () => {
  for (const term of ['调用链', 'main.tsx', 'Hook']) assert.ok(rows.UI.includes(term), term);
  for (const term of ['hooks/useStockQuote.ts', 'core/colors.ts', 'core/detailPresentation.ts', '纯数据工具无展示影响']) assert.ok(content[engineering].includes(term), term);
});
check('依赖版本以实际配置为准，样式规范不自动改版本', () => {
  for (const term of ['app/package.json', '不授权升级／降级依赖', '不能为了符合旧称自动改版本']) assert.ok(content[engineering].includes(term), term);
  assert.ok(JSON.parse(read('app/package.json')).dependencies.antd);
});
check('测试运行前的持久化隔离与副作用检查', () => {
  for (const term of ['首次导入前', 'DATA_DIR', 'QUANT_DB_PATH', '副作用不明']) assert.ok(content['AGENTS.md'].includes(term), term);
  assert.ok(rows['实现边界'].includes('server/__tests__/'));
  assert.ok(content[engineering].includes('不直接跑测试探路'));
});
check('目录与缓存同名情形不扩大适用范围', () => {
  for (const term of ['不因位于 core/', '不因叫 verify_*', '不授予运行业务']) assert.ok(content[engineering].includes(term), term);
  assert.ok(rows['数据'].includes('流程缓存不按行情处理'));
});
check('必读正文与实际示例路径可读取', () => {
  for (const file of ['docs/BS信号计算逻辑.md', 'app/src/main.tsx', 'app/src/styles/global.css', 'app/src/theme.ts', 'app/src/core/indicators.ts', 'app/src/core/sellProtocol.ts', 'app/src/core/colors.ts', 'app/src/core/detailPresentation.ts', 'app/src/hooks/useStockQuote.ts']) assert.ok(read(file).trim().length > 0, file);
});
check('普通开发不自动启动流程', () => assert.ok(content['AGENTS.md'].includes('普通开发不自动启动 AgentFlow')));
check('普通按方案开发与流程维护不构成启动授权', () => {
  for (const term of ['普通“按方案开发”', '修改 agentflow/ 源码', '均不构成启动授权', '已授权的同一流程上下文']) assert.ok(content[control].includes(term), term);
  assert.ok(!content[control].includes('运行 AgentFlow 或执行计划时'));
});
check('工程关键红线完整', () => {
  for (const term of ['≤400', '600', '互不感知', '禁用 G2', '严禁 mock 回退', '临时文件即用即删', 'npx vitest run', '控制台零报错', '冒烟', '具体文件及行号', '正常、异常及边界']) assert.ok(content[engineering].includes(term), term);
});
check('流程授权与新旧策略边界完整', () => {
  for (const term of ['autoAdvance=true', 'runId', 'timeLimitScope=execution', 'budgetDeadline=null', 'tokenLimitScope=round', 'use_round_budget', 'use_execution_timeout', '不重新选计划', '先预览并获得本次清单确认']) assert.ok(content[control].includes(term), term);
});
check('新想法反方与支持视角保留', () => {
  for (const term of ['先暂缓支持', '不可逆成本', '再切换支持视角', '不得为了显得客观而强行五五开']) assert.ok(content['docs/规范/规范_需求与设计方案.md'].includes(term), term);
});
check('关键业务未放行状态保留', () => {
  for (const term of ['BLOCKED_AT_G0', 'PENDING_FORMAL', 'liveTradingAuthorized=false', '视觉整改', '月初自然生成待验', '永不归档']) assert.ok(content['PROJECT_MEMORY.md'].includes(term), term);
});
check('合并Git授权保留日期、范围与例外', () => {
  for (const term of ['2026-10-15、10-20、11-05、11-20合并', '仅讨论或否定不触发', 'origin/main', '当前／跟踪分支', '有缺失或冲突才澄清', '不纳入无关', '至用户撤回或调整']) assert.ok(content['docs/记忆/记忆_用户偏好.md'].includes(term), term);
});
check('接入说明指向唯一控制规范与历史分卷', () => {
  const instructions = read('agentflow/INTEGRATE.md');
  for (const term of ['../docs/规范/规范_AgentFlow控制.md', '../docs/记忆/记忆_AgentFlow授权与运行状态.md']) assert.ok(instructions.includes(term), term);
});

// 提取实际提示词函数，仅替换执行请求的出口，不调用供应商或启动业务流程。
function loadFunction(file, start, end, globals = {}) {
  const source = read(file);
  const from = source.indexOf(start);
  const to = end ? source.indexOf(end, from + start.length) : source.length;
  assert.ok(from >= 0 && to > from, `${file} 函数边界失效`);
  return vm.runInNewContext(`(${source.slice(from, to).trim().replace(/^export /, '')})`, globals, { timeout: 1000 });
}
const task = { id: 'T001', title: '修复按钮', objective: '沿用现有展示', sourceSections: ['展示'], acceptanceCriteria: [], dependsOn: [] };
const implementation = loadFunction('agentflow/engine-support.mjs', 'export function implementationPrompt', 'export async function findExecutable');
for (const continuing of [false, true]) for (const repairPlanFile of [undefined, '整改.md']) check(`实际实施提示词：续接=${continuing}／整改=${Boolean(repairPlanFile)}`, () => {
  const prompt = implementation({ planPath: '方案.md', task, round: 2, continuing, repairPlanFile });
  for (const term of ['AGENTS.md', 'PROJECT_MEMORY.md', engineering, control, '任务行为', '改动路径', '规范_UI样式一致性.md', '桌面／窄屏', '纯后端记为不适用', '已读章节／来源']) assert.ok(prompt.includes(term), term);
});
const preparePlan = loadFunction('agentflow/preparation.mjs', 'export async function preparePlan', null, {
  fs: { readFile: async () => { const error = new Error('受控缓存不存在'); error.code = 'ENOENT'; throw error; } }, path, crypto,
});
const prepared = await preparePlan({ readPlan: async () => ({ hash: '受控哈希', full: '受控方案', text: '- [ ] 修改按钮' }),
  config: { mode: 'conversation', maxReviewRounds: 3 }, runtimeDir: path.join(root, '不落盘验证') }, '方案.md');
check('实际默认对话编译说明：模块、核读与启动边界', () => {
  for (const term of ['AGENTS.md', 'PROJECT_MEMORY.md', control, '任务行为', '改动路径', '已读章节／来源', '读取规则不构成启动授权', '必要正文缺失']) assert.ok(prepared.instructions.includes(term), term);
});
const compile = loadFunction('agentflow/agents.mjs', 'export async function compilePlan', 'export async function reviewTask', { WORKFLOW_SCHEMA: {}, codexJson: async (value) => value });
const compiled = await compile({ cwd: root, planPath: '方案.md', planText: '- [ ] 修复按钮', outputFile: '不落盘', defaultMaxRounds: 3 });
check('实际编译提示词：联合路由且不扩展业务任务', () => {
  for (const term of [control, '任务行为', '改动路径', '不把规范中的通用清单拆成额外任务', '已读章节／来源']) assert.ok(compiled.prompt.includes(term), term);
});
const reviewTask = loadFunction('agentflow/agents.mjs', 'export async function reviewTask', 'function summarizeStep', { REVIEW_SCHEMA: {}, codexJson: async (value) => value });
const reviewed = await reviewTask({ cwd: root, runId: '只读验证', planPath: '方案.md', task, before: {}, after: {}, outputFile: '不落盘' });
check('实际CLI验收提示词：工程与流程模块', () => {
  for (const term of [engineering, control, '任务行为', '改动路径', 'UNKNOWN', '规范_UI样式一致性.md', '已读章节／来源']) assert.ok(reviewed.prompt.includes(term), term);
});
check('默认对话验收指令：命中模块与视觉要求', () => {
  const literal = read('agentflow/review-service.mjs').match(/instructions:\s*("(?:\\.|[^"\\])*")/);
  assert.ok(literal);
  const instructions = JSON.parse(literal[1]);
  for (const term of [engineering, control, '任务行为', '改动路径', '规范_UI样式一致性.md', '关键证据不足记UNKNOWN且不得PASS', '已读章节／来源']) assert.ok(instructions.includes(term), term);
});
for (const file of ['agentflow/index.mjs', 'agentflow/handoff-service.mjs']) check(`MCP／交接入口：${file}`, () => {
  for (const term of ['AGENTS.md', 'PROJECT_MEMORY.md', control, '改动路径', '已读章节／来源']) assert.ok(read(file).includes(term), term);
});

const baselineArg = process.argv.indexOf('--baseline');
let originalHashes = null;
if (baselineArg >= 0) {
  const baseline = JSON.parse(fs.readFileSync(process.argv[baselineArg + 1], 'utf8'));
  originalHashes = Object.fromEntries(Object.entries(baseline).map(([name, value]) => [name, value.sha256]));
  const oldAgents = baseline['AGENTS.md'].text.replaceAll('\r\n', '\n');
  for (const section of [2, 3, 4, 5, 6]) check(`原文迁移完整：AGENTS §2.${section}`, () => {
    const from = oldAgents.indexOf(`### 2.${section} `);
    const end = oldAgents.indexOf(section < 6 ? `### 2.${section + 1} ` : '\n---\n\n## 3.', from);
    const body = oldAgents.slice(from, end).split('\n').slice(1).join('\n').trim();
    const target = section <= 4 ? content[engineering] : section === 5 ? content[control] : content['docs/规范/规范_需求与设计方案.md'];
    assert.ok(stripLinks(target).includes(stripLinks(body)));
  });
  check('原文迁移完整：命名与目录表', () => {
    for (const [from, to] of [['| 目录 |', '\n---\n\n## 2.'], ['## 4. 命名与 Git 提交规范', null]]) {
      const part = oldAgents.slice(oldAgents.indexOf(from), to ? oldAgents.indexOf(to, oldAgents.indexOf(from)) : undefined);
      const body = from.startsWith('##') ? part.split('\n').slice(1).join('\n') : part;
      assert.ok(content[engineering].includes(body.trim()));
    }
  });
  for (const file of ['docs/记忆/记忆_用户偏好.md', 'docs/记忆/记忆_实现硬约束.md']) check(`原流程历史逐条保留：${file}`, () => {
    const old = baseline[file].text.replaceAll('\r\n', '\n');
    const lines = old.split('\n').filter((line) => /^- \*\*(?:AgentFlow|供应商用量|单次任务计时|重启后临时|板块跳转前序|本机原生UI|原生执行器)/.test(line));
    lines.forEach((line) => assert.ok(content[flowMemory].includes(line), line.slice(0, 60)));
    if (file.includes('用户偏好')) assert.ok(content[flowMemory].includes(old.slice(old.indexOf('## AgentFlow详细整改与对话接力偏好')).trim()));
  });
  check('原业务状态表完整保留', () => {
    const old = baseline['PROJECT_MEMORY.md'].text.replaceAll('\r\n', '\n');
    const table = old.slice(old.indexOf('| 事项与证据入口 |'), old.indexOf('## 四、维护约定')).trim();
    assert.ok(stripLinks(read('docs/记忆/记忆_生产状态与总账.md')).includes(stripLinks(table)));
  });
  check('原总索引流程摘要逐条保留', () => {
    const lines = baseline['PROJECT_MEMORY.md'].text.replaceAll('\r\n', '\n').split('\n')
      .filter((line) => /^- \*\*(?:新批次|单次任务计时|Anti CLI|CLI验收|旧节点独立Token|推进目标保持|每轮独立计数)/.test(line));
    lines.forEach((line) => assert.ok(content[flowMemory].includes(line), line.slice(0, 60)));
  });
}
const report = {
  date: '2026-11-19', passed: checks.filter((item) => item.status === 'PASS').length,
  failed: checks.filter((item) => item.status === 'FAIL').length, localLinks: linkCount,
  limits: Object.fromEntries(['AGENTS.md', 'PROJECT_MEMORY.md'].map((file) => [file, content[file].length])),
  originalHashes, checkedFiles: Object.fromEntries([...documents, 'agentflow/engine-support.mjs', 'agentflow/agents.mjs', 'agentflow/index.mjs', 'agentflow/preparation.mjs', 'agentflow/review-service.mjs', 'agentflow/handoff-service.mjs', 'agentflow/INTEGRATE.md', 'scripts/verify_agent_rule_routing.mjs', 'scripts/verify_agent_rules.vitest.config.mjs', 'scripts/__tests__/agentRuleRouting.test.mjs'].map((file) => [file, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')])),
  checks, limitsOfVerification: '路由声明覆盖与真实提示词构造检查，不是自然语言分类器或自动加载器；未观察真实Agent的读取工具记录，未运行模型、生产业务或浏览器，不证明实际命中和遵循。',
};
const reportArg = process.argv.indexOf('--report');
let reportError = null;
if (reportArg >= 0) {
  const output = process.argv[reportArg + 1];
  try {
    if (!output || output.startsWith('--')) throw new Error('缺少报告输出路径');
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  } catch (error) {
    reportError = error.code === 'EEXIST' ? '验收文件已存在，请使用新的报告文件名；未覆盖历史证据' : `报告未保存：${error.message}`;
  }
}
console.log(JSON.stringify({ passed: report.passed, failed: report.failed, localLinks: linkCount, characters: report.limits }));
for (const item of checks.filter((entry) => entry.status === 'FAIL')) console.error(`${item.name}：${item.reason}`);
if (reportError) console.error(reportError);
if (report.failed || reportError) process.exitCode = 1;
