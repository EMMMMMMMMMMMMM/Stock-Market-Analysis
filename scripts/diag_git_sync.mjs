import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// 只读Git诊断：不导入业务服务，不写索引／配置，不调用提交钩子。
export function runGit(args, { cwd = process.cwd(), timeoutMs = 30000 } = {}) {
  return new Promise((accept, reject) => {
    const grouped = process.platform !== 'win32';
    const child = spawn('git', args, {
      cwd, detached: grouped, shell: false, windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', timedOut = false, overflow = false;
    const kill = () => {
      try {
        if (grouped) process.kill(-child.pid, 'SIGKILL');
        else spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
      } catch (error) { if (error.code !== 'ESRCH') reject(error); }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const append = (target, chunk) => {
      if (target === 'out') stdout += chunk;
      else stderr += chunk;
      if (stdout.length + stderr.length > 8 * 1024 * 1024) { overflow = true; kill(); }
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => append('out', chunk));
    child.stderr.on('data', chunk => append('err', chunk));
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`Git查询超过${timeoutMs}毫秒，已终止查询进程`));
      else if (overflow) reject(new Error('Git输出过大，已停止；请定向检查范围'));
      else if (code !== 0) reject(new Error(`Git退出码${code}：${stderr.trim() || stdout.trim()}`));
      else accept(stdout);
    });
  });
}

// 使用NUL分隔，支持空格、中文、换行文件名和重命名记录。
export function summarizeStatus(raw) {
  const fields = raw.split('\0');
  const tracked = [], untrackedGroups = new Map();
  let trackedCount = 0, untrackedCount = 0;
  for (let i = 0; i < fields.length; i++) {
    const item = fields[i];
    if (!item) continue;
    const status = item.slice(0, 2), path = item.slice(3);
    if (status === '??') {
      untrackedCount++;
      const group = path.includes('/') ? path.split('/').slice(0, -1).slice(0, 4).join('/') : '.';
      untrackedGroups.set(group, (untrackedGroups.get(group) || 0) + 1);
    } else {
      trackedCount++;
      const previousPath = /[RC]/.test(status) ? fields[++i] : undefined;
      if (tracked.length < 60) tracked.push({ status, path, previousPath });
    }
  }
  return {
    trackedCount, tracked, trackedTruncated: trackedCount > tracked.length,
    untrackedCount,
    untrackedGroups: [...untrackedGroups].slice(0, 40).map(([directory, count]) => ({ directory, count })),
    untrackedGroupsTruncated: untrackedGroups.size > 40,
  };
}

export async function inspect(cwd = process.cwd()) {
  const git = args => runGit(args, { cwd });
  const [root, branch, status, unstagedStat, stagedStat, remotes] = await Promise.all([
    git(['rev-parse', '--show-toplevel']), git(['branch', '--show-current']),
    git(['status', '--porcelain=v1', '-z', '-uall']),
    git(['diff', '--stat']), git(['diff', '--cached', '--stat']),
    git(['remote']),
  ]);
  const remoteNames = remotes.trim().split('\n').filter(Boolean);
  const upstream = branch.trim()
    ? await git(['for-each-ref', '--format=%(upstream:short)', `refs/heads/${branch.trim()}`]) : '';
  const targets = await Promise.all(remoteNames.map(async name => ({
    name,
    fetchUrls: (await git(['remote', 'get-url', '--all', name])).trim().split('\n'),
    pushUrls: (await git(['remote', 'get-url', '--push', '--all', name])).trim().split('\n'),
  })));
  return {
    root: root.trim(), branch: branch.trim(), upstream: upstream.trim(),
    ...summarizeStatus(status), unstagedStat: unstagedStat.trim(), stagedStat: stagedStat.trim(),
    remotes: targets,
  };
}

export async function verifyRemote(url, ref, expectedHash, cwd = process.cwd()) {
  if (!url || url.startsWith('-')) throw new Error('必须提供本次实际push URL');
  if (!/^refs\/heads\/[^\s]+$/.test(ref || '')) throw new Error('必须提供完整目标分支ref');
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(expectedHash || '')) throw new Error('必须提供推送前记录的完整提交哈希');
  const raw = await runGit(['ls-remote', '--exit-code', '--refs', url, ref], { cwd });
  const matches = raw.trim().split('\n').map(row => row.split(/\s+/)).filter(row => row[1] === ref);
  if (matches.length !== 1) throw new Error('远程目标引用缺失或不唯一，核验未完成');
  const actualHash = matches[0][0];
  if (actualHash !== expectedHash) throw new Error(`远程哈希不一致：预期${expectedHash}，实际${actualHash}`);
  const status = await runGit(['status', '--porcelain=v1', '-z', '-uall'], { cwd });
  return { verified: true, ref, expectedHash, actualHash, ...summarizeStatus(status) };
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (action === 'inspect' && args.length === 0) return inspect();
  if (action === 'verify' && args.length === 3) return verifyRemote(...args);
  throw new Error('用法：node scripts/diag_git_sync.mjs inspect | verify <实际push URL> <refs/heads/分支> <推送前完整哈希>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(result => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)).catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
