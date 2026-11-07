import { ensureMacHelper } from '../agentflow/mac-helper.mjs';

// 只准备可直接打开的项目级授权入口，目录选择由用户在系统窗口完成。
const helper = await ensureMacHelper(process.cwd());
if (!helper) throw new Error('此授权入口仅适用于macOS');
console.log(JSON.stringify({ app: helper.app, project: process.cwd(),
  authorizationSaved: !!helper.authorization, fullDiskAccessRequired: false }, null, 2));
