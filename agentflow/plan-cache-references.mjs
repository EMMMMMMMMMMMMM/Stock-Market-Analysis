import fs from 'node:fs/promises';
import path from 'node:path';

export async function findReferences(root, runtime, candidates, tracked, filesUnder, relativePath) {
  const byName = new Map();
  const validationRoot = path.join(runtime, 'validation');
  const byValidationDir = new Map();
  for (const file of candidates) {
    const name = path.basename(file);
    const key = path.dirname(file) === path.join(runtime, 'prepared') ? name.split('.')[0] : name;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(file);
    for (let dir = path.dirname(file); dir.startsWith(validationRoot + path.sep); dir = path.dirname(dir)) {
      if (!byValidationDir.has(dir)) byValidationDir.set(dir, []);
      byValidationDir.get(dir).push(file);
    }
  }
  const references = new Set();
  const dependencies = new Map();
  if (!byName.size) return references;
  const escaped = [...byName.keys()].map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(`(?<![\\w.-])((?:[\\w.-]+/)*)(${escaped.join('|')})(?![\\w-])`, 'g');
  const prepared = /^(?:plan_[a-f0-9]{16})$/;
  const runtimePrefix = `${path.basename(runtime)}/`;
  const validationPath = /(?:\.agentflow\/)?validation\/([\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*)\/?(?![\p{L}\p{N}_./-])/gu;
  async function scan(file) {
    const stat = await fs.lstat(file).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat?.isFile()) return;
    const targetsFromFile = candidates.has(file) && !tracked.has(relativePath(root, file)) ? new Set() : references;
    if (targetsFromFile !== references) dependencies.set(file, targetsFromFile);
    // 模型逐条执行流水里的文件名是操作轨迹，正式证据链接由报告和裁定保护。
    if (path.basename(file) === 'antigravity.events.jsonl') return;
    const contents = (await fs.readFile(file, 'utf8')).replace(/\\+/g, '/');
    for (const match of contents.matchAll(validationPath)) {
      const directory = path.resolve(validationRoot, match[1]);
      for (const target of byValidationDir.get(directory) || []) if (target !== file) targetsFromFile.add(target);
    }
    for (const match of contents.matchAll(pattern)) {
      const [raw, prefix, name] = match;
      const possible = byName.get(name);
      if (prepared.test(name)) {
        if (!possible.includes(file)) for (const candidate of possible) targetsFromFile.add(candidate);
        continue;
      }
      if (contents[match.index + raw.length] === '.' && /[\w.-]/.test(contents[match.index + raw.length + 1] || '')) continue;
      const marker = prefix.lastIndexOf(runtimePrefix);
      if (marker >= 0) {
        const target = path.resolve(root, prefix.slice(marker) + name);
        if (candidates.has(target) && target !== file) targetsFromFile.add(target);
        continue;
      }
      const local = path.resolve(path.dirname(file), prefix + name);
      const rooted = path.resolve(root, prefix + name);
      const exact = possible.filter(candidate => candidate === local || candidate === rooted);
      let targets = exact.length ? exact : possible.filter(candidate => relativePath(root, candidate).endsWith(`/${prefix}${name}`));
      if (!exact.length && !prefix && possible.length > 1) {
        const end = contents.indexOf('\n', match.index);
        const line = contents.slice(contents.lastIndexOf('\n', match.index) + 1, end < 0 ? contents.length : end);
        // 同名输出模板不指向某次历史自测；同目录输入和显式路径仍保留。
        if (/\.(?:mjs|ts|js)$/.test(file) && /\b(?:screenshot|writeFile(?:Sync)?)\s*\(/.test(line)) continue;
        const validationDirs = new Set([...line.matchAll(validationPath)].map(item => {
          const target = path.resolve(validationRoot, item[1]);
          return byValidationDir.has(target) ? target : path.dirname(target);
        }).filter(dir => byValidationDir.has(dir)));
        const runIds = new Set([...line.matchAll(/\.agentflow\/runs\/(run_[a-z0-9]+_[a-f0-9]{8})\//g)].map(item => item[1]));
        const rounds = new Set([...line.matchAll(/\b(T\d+\/round-\d+(?:-attempt-\d+)?)\//g)].map(item => item[1]));
        if (validationDirs.size === 1 && possible.some(candidate => candidate.startsWith([...validationDirs][0] + path.sep))) {
          targets = possible.filter(candidate => candidate.startsWith([...validationDirs][0] + path.sep));
        } else if (runIds.size === 1) {
          const run = [...runIds][0];
          const directory = rounds.size === 1 ? path.join(runtime, 'runs', run, [...rounds][0]) : path.join(runtime, 'runs', run);
          targets = possible.filter(candidate => candidate.startsWith(directory + path.sep));
        }
      }
      // 无法定位的短引用保留所有可能目标，明确路径只保护对应文件。
      for (const candidate of targets) if (candidate !== file) targetsFromFile.add(candidate);
    }
  }
  for (const name of ['AGENTS.md', 'README.md', 'PROJECT_MEMORY.md']) await scan(path.join(root, name));
  for (const dir of ['docs', 'agentflow', 'scripts']) {
    for await (const file of filesUnder(path.join(root, dir))) {
      if (file.endsWith('.md') || (dir === 'scripts' && /\.(?:mjs|ts|js|sh|py)$/.test(file))) await scan(file);
    }
  }
  for (const dir of ['runs', 'validation', 'claims', 'prepared']) {
    for await (const file of filesUnder(path.join(runtime, dir))) {
      if (/\.(?:jsonl?|md|txt|log|patch|mjs|ts)$/.test(file)) await scan(file);
    }
  }
  // 集合迭代会继续处理新加入的目标，只沿保留记录的引用传播。
  for (const file of references) {
    for (const target of dependencies.get(file) || []) references.add(target);
  }
  return references;
}
