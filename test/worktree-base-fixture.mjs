import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { gitEnv } from '../scripts/qa/fixtures.mjs';

const exec = promisify(execFile);

/**
 * 三个版本共享初始提交，之后各自前进。分支名刻意不含版本号，避免靠命名约定通过。
 * @param {string} root - 当前测试的独立 QA 目录
 * @returns {Promise<object>} 真实 Git 工作区路径、提交与隔离命令
 */
export async function createVersionFixture(root) {
  const repo = path.join(root, 'repos', '多版本项目');
  const dev = path.join(root, 'project-dev');
  const stable = path.join(root, 'project-stable');
  const task = path.join(root, 'task-A08');
  const sdk = path.join(root, 'task-sdk');
  const shared = path.join(root, 'unknown');
  const env = gitEnv(root);
  // 用 Git 的实际记账时间重现跨天、同秒操作，无需依赖机器速度或等待下一秒。
  let time = Math.floor(Date.now() / 1000);
  function advanceClock(seconds = 10) {
    time += seconds;
    env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = `@${time} +0000`;
  }
  async function git(cwd, ...args) {
    const { stdout } = await exec('git', args, { cwd, env });
    return stdout.trim();
  }
  async function commit(cwd, filename, text) {
    await fs.writeFile(path.join(cwd, filename), text + '\n');
    await git(cwd, 'add', '--', filename);
    await git(cwd, 'commit', '-qm', text);
    return git(cwd, 'rev-parse', 'HEAD');
  }
  await fs.mkdir(repo, { recursive: true });
  await git(repo, 'init', '-q', '-b', 'main');
  const rootHead = await commit(repo, 'root.txt', '共享起点');
  await git(repo, 'worktree', 'add', '-qb', 'release/dev', dev);
  await git(repo, 'worktree', 'add', '-qb', 'release/stable', stable);
  await git(repo, 'worktree', 'lock', '--reason', '长期开发', dev);
  await git(repo, 'worktree', 'lock', stable);
  await commit(repo, 'main.txt', '主线更新');
  const devHead = await commit(dev, 'dev.txt', '开发版基线');
  await commit(stable, 'stable.txt', '稳定版基线');

  // 兼顾外部脚本给出裸 SHA、以命名分支为起点和多条基准共享同一历史提交的情况。
  await git(repo, 'worktree', 'add', '-qb', 'task/A08', task, devHead);
  await git(repo, 'worktree', 'add', '-qb', 'task/sdk', sdk, 'release/stable');
  await git(repo, 'worktree', 'add', '-qb', 'task/unknown', shared, rootHead);
  await commit(sdk, 'sdk.txt', '独立修改 SDK');
  await commit(dev, 'dev-next.txt', '开发版继续演进');
  await commit(stable, 'stable-next.txt', '稳定版继续演进');
  await git(repo, 'branch', 'free/dev', 'release/dev');
  await git(repo, 'branch', 'free/stable', 'release/stable');
  await git(repo, 'branch', 'free/shared', rootHead);
  return { repo, dev, stable, task, sdk, shared, rootHead, devHead, git, commit, advanceClock };
}
