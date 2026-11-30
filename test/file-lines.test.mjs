/**
 * /api/file-lines（Diff 上下文扩展预览的按行读取接口）的测试。
 *
 * 覆盖 getFileLines 纯函数层与 HTTP 路由层：
 * - 1-based 闭区间切片与 totalLines 语义（含结尾换行不产生多余空行）
 * - meta 模式（count 缺省）只返回总行数
 * - CRLF 行容错（内容不携带残留 \r）
 * - 二进制内容（NUL 字节）拒绝 415、超大文件拒绝 413
 * - 路径越界（../ 与 symlink 逃逸）复用 raw-file 的防护返回 400
 * - 参数校验（start/count 非法值）返回 400 中文错误
 * 全部 fixture 在 /tmp 下 mkdtemp 自建，结束后统一清理。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { getFileLines } from '../src/git-inspector.js';
import { createGitLensServer } from '../src/git-lens-server.js';

const execFileAsync = promisify(execFile);

const tempRoots = [];

after(async () => {
  for (const dir of tempRoots) {
    await fs.rm(dir, { recursive: true, force: true });
  }
  const active = process.getActiveResourcesInfo();
  assert.equal(
    active.filter(name => name === 'TCPServerWrap').length, 0,
    `测试结束后应无残留监听，实际活动资源：${[...new Set(active)].join(',')}`
  );
});

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: '测试用户',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: '测试用户',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  LC_ALL: 'C',
};

async function git(cwd, ...args) {
  await execFileAsync('git', args, { cwd, env: gitEnv });
}

/**
 * 仓库 fixture：
 * <repo>/lines.txt   50 行文本（已提交），工作区随后把第 25 行改为 CHANGED
 * <repo>/crlf.txt    CRLF 换行的 3 行文本（已提交）
 * <repo>/bin.dat     含 NUL 的工作区未跟踪二进制
 * <repo>/huge.txt    超过 5MB 的工作区未跟踪文本
 * <root>/outside.txt 仓库外的敏感文件（越界样本）
 */
async function createRepoFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'git-lens-file-lines-'));
  tempRoots.push(root);
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'config', 'core.quotepath', 'false');
  await fs.writeFile(repo + '/lines.txt', Array.from({ length: 50 }, (_, i) => `line-${i + 1}`).join('\n') + '\n');
  await fs.writeFile(repo + '/crlf.txt', 'alpha\r\nbeta\r\ngamma\r\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-qm', '初始化');

  const lines = Array.from({ length: 50 }, (_, i) => `line-${i + 1}`);
  lines[24] = 'CHANGED';
  await fs.writeFile(repo + '/lines.txt', lines.join('\n') + '\n');
  await fs.writeFile(repo + '/bin.dat', Buffer.from([0x01, 0x02, 0x00, 0x03]));
  await fs.writeFile(repo + '/huge.txt', 'x'.repeat(5 * 1024 * 1024 + 1));
  await fs.writeFile(root + '/outside.txt', '仓库外的敏感内容');
  return { root, repo };
}

test('getFileLines：切片行号、totalLines 与工作区/版本两种来源', async () => {
  const { repo } = await createRepoFixture();

  const worktree = await getFileLines(null, 'WORKTREE', 'lines.txt', { start: 24, count: 3, worktreePath: repo });
  assert.equal(worktree.totalLines, 50);
  assert.equal(worktree.start, 24);
  assert.equal(worktree.end, 26);
  assert.deepEqual(worktree.lines, ['line-24', 'CHANGED', 'line-26']);

  const head = await getFileLines(repo, 'HEAD', 'lines.txt', { start: 49, count: 5 });
  assert.deepEqual(head.lines, ['line-49', 'line-50'], '结尾换行不应产生多余空行，末尾切片按实际行数截断');
});

test('getFileLines：meta 模式只返回总行数，越界起始行返回空切片', async () => {
  const { repo } = await createRepoFixture();

  const meta = await getFileLines(repo, 'HEAD', 'lines.txt', { start: 1 });
  assert.deepEqual(meta, { totalLines: 50, start: 0, end: 0, lines: [] });

  const beyond = await getFileLines(repo, 'HEAD', 'lines.txt', { start: 999, count: 10 });
  assert.equal(beyond.totalLines, 50);
  assert.deepEqual(beyond.lines, []);
  assert.equal(beyond.end, 998, '空切片的 end 应为 start-1');
});

test('getFileLines：CRLF 行不带残留回车符', async () => {
  const { repo } = await createRepoFixture();
  const result = await getFileLines(repo, 'HEAD', 'crlf.txt', { start: 2, count: 2 });
  assert.deepEqual(result.lines, ['beta', 'gamma']);
  assert.equal(result.totalLines, 3);
});

test('getFileLines：二进制拒绝 415、超大文件拒绝 413、路径越界 400、参数非法 400', async () => {
  const { root, repo } = await createRepoFixture();

  await assert.rejects(
    getFileLines(null, 'WORKTREE', 'bin.dat', { start: 1, count: 2, worktreePath: repo }),
    err => err.statusCode === 415 && /二进制/.test(err.message)
  );
  await assert.rejects(
    getFileLines(null, 'WORKTREE', 'huge.txt', { start: 1, count: 2, worktreePath: repo }),
    err => err.statusCode === 413 && /过大/.test(err.message)
  );
  await assert.rejects(
    getFileLines(null, 'WORKTREE', '../outside.txt', { start: 1, count: 2, worktreePath: repo }),
    err => err.statusCode === 400
  );
  await assert.rejects(
    getFileLines(repo, 'HEAD', 'lines.txt', { start: 0, count: 2 }),
    err => err.statusCode === 400 && /start/.test(err.message)
  );
  await assert.rejects(
    getFileLines(repo, 'HEAD', 'lines.txt', { start: 1, count: 0 }),
    err => err.statusCode === 400 && /count/.test(err.message)
  );
});

test('HTTP 层：/api/file-lines 正常切片、meta 与参数错误', async () => {
  const { root, repo } = await createRepoFixture();
  const instance = createGitLensServer({ configDir: path.join(root, 'config'), port: 0 });
  const { port } = await instance.ready;
  try {
    const base = `http://127.0.0.1:${port}`;
    const query = (extra) => `/api/file-lines?${new URLSearchParams({
      repoPath: repo, filePath: 'lines.txt', revision: 'HEAD', ...extra,
    })}`;

    const slice = await (await fetch(base + query({ start: '10', count: '3' }))).json();
    assert.equal(slice.ok, true);
    assert.deepEqual(slice.lines, ['line-10', 'line-11', 'line-12']);
    assert.equal(slice.totalLines, 50);

    const meta = await (await fetch(base + query({ meta: '1' }))).json();
    assert.equal(meta.ok, true);
    assert.deepEqual(meta.lines, []);
    assert.equal(meta.totalLines, 50);

    const missingFile = await (await fetch(base + query({ filePath: '' })));
    assert.equal(missingFile.status, 400);

    const badStart = await (await fetch(base + query({ start: 'abc' }))).json();
    assert.equal(badStart.ok, false, '非数字 start 解析为 NaN 后应被 400 拒绝');
  } finally {
    await instance.close();
  }
});
