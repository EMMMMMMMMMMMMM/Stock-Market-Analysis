import spawn from 'cross-spawn';

function queryCatalog(command, { cwd, env, timeout }) {
  const args = ['debug', 'models'];
  if (process.platform === 'win32' && /\.mjs$/i.test(command)) {
    args.unshift(command);
    command = process.execPath;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let failure = null;
    const fail = message => {
      failure ||= new Error(message);
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => fail('Codex账户模型目录查询超时，未启动验收'), timeout);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (Buffer.byteLength(stdout) > 8 * 1024 * 1024) fail('Codex账户模型目录过大，未启动验收');
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
    child.on('error', () => { failure ||= new Error('Codex命令不可执行，未启动验收'); });
    child.on('close', code => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error('Codex账户模型目录查询失败，未启动验收；请检查CLI登录与网络'));
      else if (/failed to refresh.*models|timeout waiting for child process/i.test(stderr)) {
        reject(new Error('Codex账户模型目录刷新失败，拒绝使用回退缓存，未启动验收'));
      }
      else resolve(stdout);
    });
  });
}

// 账户实时目录优先，禁止使用桌面缓存或猜测的模型名掩盖不兼容问题。
export function selectCodexModel(catalog, explicitModel = '') {
  if (!Array.isArray(catalog?.models)) throw new Error('Codex账户模型目录格式无效，未启动验收');
  const models = catalog.models.filter(model => model && typeof model.slug === 'string' && model.slug.trim());
  const requested = explicitModel.trim();
  if (requested) {
    if (!models.some(model => model.slug === requested)) {
      throw new Error(`指定的Codex模型 ${requested} 不在当前账户目录中，未启动验收`);
    }
    return requested;
  }
  const visible = models.filter(model => model.visibility === 'list')
    .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity));
  if (!visible.length) throw new Error('当前账户没有可见Codex模型，未启动验收');
  return visible[0].slug;
}

export async function resolveCodexModel({ command, cwd, env = process.env, timeout = 20000 }) {
  const response = await queryCatalog(command, { cwd, env, timeout });
  let catalog;
  try { catalog = JSON.parse(response); }
  catch { throw new Error('Codex账户模型目录不是有效JSON，未启动验收'); }
  return {
    model: selectCodexModel(catalog, env.AGENTFLOW_CODEX_MODEL || ''),
    source: env.AGENTFLOW_CODEX_MODEL?.trim() ? 'explicit' : 'account_priority',
    availableModels: catalog.models.filter(model => model && typeof model.slug === 'string').map(model => model.slug),
    checkedAt: new Date().toISOString(),
  };
}
