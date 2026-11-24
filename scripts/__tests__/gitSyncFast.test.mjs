import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { inspect, runGit, verifyRemote } from '../diag_git_sync.mjs';

// 仅操作新建临时Git仓库和本地裸仓库，无网络、生产数据或业务服务导入。
describe('Git快速链路只读诊断', () => {
  let root, repo, remote;
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'git-sync-fast-'));
    repo = join(root, '工作区'); remote = join(root, '远程.git');
    mkdirSync(repo); mkdirSync(join(root, 'empty-template'));
    git('init', '--template', join(root, 'empty-template'), '-b', 'main');
    git('config', 'user.name', '隔离测试'); git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.hooksPath', join(root, 'empty-template'));
    writeFileSync(join(repo, '已跟踪.txt'), '初始内容');
    git('add', '--', '已跟踪.txt'); git('commit', '-m', 'test: 初始提交');
    git('init', '--bare', '--template', join(root, 'empty-template'), remote);
    git('remote', 'add', 'origin', remote); git('push', '-u', 'origin', 'main');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('一次汇总已有暂存、未暂存与特殊文件名，且不改索引和配置', async () => {
    git('mv', '已跟踪.txt', '重命名 空格.txt');
    writeFileSync(join(repo, '重命名 空格.txt'), '未暂存修改');
    mkdirSync(join(repo, '产物'));
    writeFileSync(join(repo, '产物', '换\n行.json'), '{}');
    const index = readFileSync(join(repo, '.git', 'index'));
    const config = readFileSync(join(repo, '.git', 'config'));
    const result = await inspect(repo);
    expect(result.branch).toBe('main'); expect(result.upstream).toBe('origin/main');
    expect(result.tracked).toEqual([{ status: 'RM', path: '重命名 空格.txt', previousPath: '已跟踪.txt' }]);
    expect(result.untrackedGroups).toEqual([{ directory: '产物', count: 1 }]);
    expect(result.stagedStat).toContain('1 file changed');
    expect(result.unstagedStat).toContain('1 file changed');
    expect(readFileSync(join(repo, '.git', 'index'))).toEqual(index);
    expect(readFileSync(join(repo, '.git', 'config'))).toEqual(config);
  });

  it('保留多个实际pushurl，不误用fetch URL', async () => {
    git('config', '--add', 'remote.origin.pushurl', remote);
    git('config', '--add', 'remote.origin.pushurl', join(root, '第二远程.git'));
    const result = await inspect(repo);
    expect(result.remotes[0].pushUrls).toEqual([remote, join(root, '第二远程.git')]);
  });

  it('服务器哈希匹配才通过，同时如实保留本地遗留改动', async () => {
    writeFileSync(join(repo, '未提交.txt'), '遗留');
    const result = await verifyRemote(remote, 'refs/heads/main', git('rev-parse', 'HEAD'), repo);
    expect(result.verified).toBe(true); expect(result.untrackedCount).toBe(1);
  });

  it('拒绝远程哈希不一致、缺失引用和缩写哈希', async () => {
    await expect(verifyRemote(remote, 'refs/heads/main', '0'.repeat(40), repo)).rejects.toThrow('哈希不一致');
    await expect(verifyRemote(remote, 'refs/heads/missing', git('rev-parse', 'HEAD'), repo)).rejects.toThrow('退出码2');
    await expect(verifyRemote(remote, 'refs/heads/main', '1234567', repo)).rejects.toThrow('完整提交哈希');
    await expect(verifyRemote(remote, 'main', git('rev-parse', 'HEAD'), repo)).rejects.toThrow('完整目标分支');
  });

  it('大量未知产物只汇总数量，不逐个倾倒文件名', async () => {
    const directory = 'backtest/data_market_raw/eastmoney/2026-11-23';
    for (let i = 0; i < 213; i++) {
      mkdirSync(join(repo, directory, `SH.${i}`), { recursive: true });
      writeFileSync(join(repo, directory, `SH.${i}`, `${i}.json`), '{}');
    }
    const result = await inspect(repo);
    expect(result.untrackedCount).toBe(213);
    expect(result.untrackedGroups).toEqual([{ directory, count: 213 }]);
  });

  it('分离HEAD不伪造当前分支或上游', async () => {
    git('checkout', '--detach');
    const result = await inspect(repo);
    expect(result.branch).toBe(''); expect(result.upstream).toBe('');
  });

  it('命令错误显式失败；超时终止进程组，不残留延迟写入', async () => {
    await expect(runGit(['not-a-real-git-command'], { cwd: repo })).rejects.toThrow('Git退出码');
    if (process.platform === 'win32') return;
    const marker = join(root, '迟到写入');
    const quoted = `'${marker.replaceAll("'", "'\\''")}'`;
    await expect(runGit(['-c', `alias.wait-test=!sleep 0.4; echo late > ${quoted}`, 'wait-test'], {
      cwd: repo, timeoutMs: 60,
    })).rejects.toThrow('已终止查询进程');
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(existsSync(marker)).toBe(false);
  });
});
