import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

// 仅对比当前进程和独立系统进程的文件读取权限，不调用模型或更改授权。
if (process.platform !== 'darwin') throw new Error('此诊断仅适用于macOS');
const targetFile = path.resolve(process.argv[2] || 'AGENTS.md');
const python = execFileSync(process.env.AGENTFLOW_PYTHON_BIN || 'python3',
  ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
const directory = await fs.mkdtemp('/private/tmp/agentflow-project-access-');
const label = `agentflow.access.probe.${crypto.randomUUID()}`;
const domain = `gui/${process.getuid()}`;
const plistFile = path.join(directory, 'probe.plist');
const stdoutFile = path.join(directory, 'stdout');
const stderrFile = path.join(directory, 'stderr');
const temporaryFile = path.join(directory, 'probe.txt');
const xml = value => String(value).replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;').replaceAll('>', '&gt;');
let registered = false;

try {
  await fs.writeFile(temporaryFile, 'access-probe', { mode: 0o600 });
  const code = `import json, pathlib
results = {}
for label, file in ${JSON.stringify([['project', targetFile], ['temporary', temporaryFile]])}:
    try:
        results[label] = {'ok': True, 'bytes': len(pathlib.Path(file).read_bytes())}
    except OSError as error:
        results[label] = {'ok': False, 'errno': error.errno, 'error': str(error)}
print(json.dumps(results), flush=True)
`;
  const direct = JSON.parse(execFileSync(python, ['-c', code], { encoding: 'utf8' }));
  const argumentsXml = [python, '-c', code].map(value => `<string>${xml(value)}</string>`).join('');
  await fs.writeFile(plistFile, `<?xml version="1.0"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${argumentsXml}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><false/>
<key>ProcessType</key><string>Interactive</string>
<key>StandardOutPath</key><string>${xml(stdoutFile)}</string>
<key>StandardErrorPath</key><string>${xml(stderrFile)}</string>
</dict></plist>`, { mode: 0o600 });
  registered = true;
  execFileSync('launchctl', ['bootstrap', domain, plistFile]);
  let output = '';
  for (let attempt = 0; attempt < 50; attempt++) {
    output = await fs.readFile(stdoutFile, 'utf8').catch(() => '');
    if (output.trim()) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const stderr = await fs.readFile(stderrFile, 'utf8').catch(() => '');
  if (!output.trim()) throw new Error(`独立权限探针未返回结果：${stderr}`);
  const independent = JSON.parse(output);
  const available = direct.project.ok && independent.project.ok
    && direct.temporary.ok && independent.temporary.ok;
  console.log(JSON.stringify({
    targetFile, python, direct, independent, stderr,
    result: available ? 'AVAILABLE' : 'PROJECT_ACCESS_DENIED',
    modelStarted: false, permissionsChanged: false,
  }, null, 2));
  if (!available) process.exitCode = 1;
} finally {
  // 只移除本次随机标签，不接管业务运行或按缓存PID终止其他进程。
  let cleanupConfirmed = !registered;
  if (registered) {
    try {
      execFileSync('launchctl', ['bootout', `${domain}/${label}`], { stdio: 'pipe' });
      cleanupConfirmed = true;
    } catch { cleanupConfirmed = false; }
  }
  if (cleanupConfirmed) await fs.rm(directory, { recursive: true, force: true });
  else {
    console.error(`临时探针退出未确认，保留诊断目录：${directory}；标签：${domain}/${label}`);
    process.exitCode = 1;
  }
}
