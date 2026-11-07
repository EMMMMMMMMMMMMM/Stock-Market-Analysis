import path from 'node:path';

// 输入与输出取自控制器的真实调用参数，模型自述不参与预检。
export function projectAccessSpec(cwd, state, args) {
  const absolute = value => path.resolve(cwd, value);
  const readFiles = [absolute('AGENTS.md'), absolute('PROJECT_MEMORY.md')];
  if (state.planPath) readFiles.push(absolute(state.planPath));
  const writeDirs = [absolute('.')];
  if (state.lastRoundDir) writeDirs.push(absolute(state.lastRoundDir));
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--output-schema' && args[i + 1]) readFiles.push(absolute(args[++i]));
    else if (['-o', '--output-last-message'].includes(args[i]) && args[i + 1]) {
      writeDirs.push(path.dirname(absolute(args[++i])));
    }
  }
  return { readFiles: [...new Set(readFiles)], writeDirs: [...new Set(writeDirs)] };
}

export function accessError(access) {
  const error = new Error(`PROJECT_ACCESS_DENIED：独立执行器无法${access.operation === 'write' ? '写入' : '读取'} ${access.path}；未启动模型。${access.message}`);
  error.code = 'PROJECT_ACCESS_DENIED';
  error.access = access;
  return error;
}
