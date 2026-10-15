import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { withStateLock } from './state-lock.mjs';

const execute = promisify(execFile);
const sourceFile = fileURLToPath(new URL('./mac-helper.m', import.meta.url));
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
export const authorizationFile = root => path.join(root, 'data', 'agentflow-project-access.json');

async function privateDirectory(parent, segment) {
  const directory = path.join(parent, segment);
  await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const metadata = await fs.lstat(directory);
  if (!metadata.isDirectory() || metadata.uid !== process.getuid()) throw new Error('原生辅助程序缓存归属无效');
  await fs.chmod(directory, 0o700);
  return directory;
}

export async function ensureMacHelper(projectRoot) {
  if (process.platform !== 'darwin') return null;
  const root = await fs.realpath(projectRoot);
  const source = await fs.readFile(sourceFile);
  const version = digest(source);
  const projectId = digest(root).slice(0, 20);
  const base = await privateDirectory('/private/tmp', `stockradar-agentflow-${process.getuid()}`);
  const versionDirectory = await privateDirectory(base, version);
  const cache = await privateDirectory(versionDirectory, projectId);
  const app = path.join(cache, 'AgentFlow 项目授权.app');
  const binary = path.join(app, 'Contents', 'MacOS', 'agentflow-helper');
  const stampFile = path.join(cache, 'build.json');
  const bundleId = `org.stockradar.agentflow.native.p${projectId}`;
  await withStateLock(path.join(cache, 'build'), async () => {
    const stamp = await fs.readFile(stampFile, 'utf8').then(JSON.parse).catch(() => null);
    const existing = await fs.readFile(binary).catch(() => null);
    if (stamp?.version === version && existing && digest(existing) === stamp.binaryHash) {
      await execute('/usr/bin/codesign', ['--verify', '--strict', app]);
      return;
    }
    const temporary = await fs.mkdtemp(path.join(cache, 'build-'));
    try {
      const contents = path.join(temporary, 'App.app', 'Contents');
      await fs.mkdir(path.join(contents, 'MacOS'), { recursive: true });
      const copy = path.join(temporary, 'helper.m');
      await fs.writeFile(copy, source);
      await execute('/usr/bin/clang', ['-fobjc-arc', '-framework', 'Cocoa',
        '-mmacosx-version-min=10.15', '-Wl,-no_uuid', copy, '-o', path.join(contents, 'MacOS', 'agentflow-helper')]);
      await fs.writeFile(path.join(contents, 'Info.plist'), `<?xml version="1.0"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>agentflow-helper</string>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleName</key><string>AgentFlow 项目授权</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>10.15</string>
<key>LSUIElement</key><true/>
<key>NSDocumentsFolderUsageDescription</key><string>仅访问用户选择的项目目录，以运行项目实施和独立验收。</string>
</dict></plist>`);
      await execute('/usr/bin/codesign', ['--force', '--sign', '-', path.join(temporary, 'App.app')]);
      await fs.rm(app, { recursive: true, force: true });
      await fs.rename(path.join(temporary, 'App.app'), app);
      await fs.writeFile(stampFile, JSON.stringify({ version, binaryHash: digest(await fs.readFile(binary)) }), { mode: 0o600 });
    } finally { await fs.rm(temporary, { recursive: true, force: true }); }
  });
  await fs.writeFile(path.join(cache, 'authorization-request.json'), JSON.stringify({
    projectRoot: root, authorizationFile: authorizationFile(root), helperVersion: version,
  }), { mode: 0o600 });
  const stored = await fs.readFile(authorizationFile(root), 'utf8').then(JSON.parse).catch(() => null);
  const authorization = stored?.projectRoot === root && stored?.helperVersion === version
    && typeof stored.bookmark === 'string' && stored.bookmark.length < 2_000_000 ? stored : null;
  return { app, binary, bundleId, version, authorization };
}
