import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createQaRoot, makeRunId } from '../scripts/qa/fixtures.mjs';
import { createVersionFixture } from './worktree-base-fixture.mjs';
import { createBaseBranchScope } from '../src/base-branch-store.js';
import {
  inspectRepository, getComparisonContext, getCleanupCandidates, verifyCleanupCandidate,
  deleteBranch, createWorktree, checkBranchExists, setWorktreeBase, getWorktreeCommits, getWorktreeAheadBehind, getRefDiff, setBranchBase,
  annotateDeliveredViaBranches, annotateDeliveredViaWorktrees, setWorktreeLock, setBranchRole, renameWorktreeDirectory
} from '../src/git-inspector.js';
import { listLocalBranches, listRemoteBranches, deleteLocalBranch } from '../src/remote-branch-service.js';

async function setup(t) {
  const root = await createQaRoot(makeRunId());
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, ...await createVersionFixture(root) };
}

test('主工作区和两个锁定版本各自为基准，工作区、分支、提交抽屉和 Diff 对齐', async t => {
  const { repo, task, sdk, stable, dev, git } = await setup(t);
  const { worktrees, branches, mainBranch } = await inspectRepository(task);
  assert.equal(mainBranch, 'main');
  assert.deepEqual(worktrees.filter(w => w.isMain).map(w => w.path), [repo]);
  assert.deepEqual(worktrees.filter(w => w.isBase).map(w => w.path), [repo, dev, stable]);
  for (const wt of worktrees) {
    const branch = branches.find(b => b.name === wt.branch);
    assert.equal(branch.baseBranch, wt.baseBranch);
    assert.equal(branch.baseWorktreePath, wt.baseWorktreePath);
    if (wt.isBase) {
      assert.equal(wt.baseWorktreePath, wt.path);
      assert.equal(wt.aheadCount, 0);
      assert.equal(wt.hasDiff, false);
      assert.equal(branch.isSafeToDelete, false);
      assert.equal((await getWorktreeCommits(wt.path)).isFullHistory, true);
    }
  }
  const app = worktrees.find(w => w.path === task);
  assert.deepEqual([app.baseWorktreePath, app.aheadCount, app.behindCount], [dev, 0, 1]);
  const sdkWt = worktrees.find(w => w.path === sdk);
  assert.deepEqual([sdkWt.baseWorktreePath, sdkWt.aheadCount, sdkWt.behindCount], [stable, 1, 1]);
  const commits = await getWorktreeCommits(sdk);
  assert.equal(commits.base, 'release/stable');
  assert.deepEqual(commits.commits.map(c => c.subject), ['独立修改 SDK']);
  const ab = await getWorktreeAheadBehind(repo, { ref: 'task/sdk' });
  assert.deepEqual([ab.baseBranch, ab.ahead, ab.behind], ['release/stable', 1, 1]);
  assert.equal((await getWorktreeCommits(repo, { ref: 'free/dev' })).base, 'release/dev');
  assert.equal((await getWorktreeCommits(repo, { ref: 'free/dev' })).totalCommits, 0);
  assert.equal((await getWorktreeCommits(sdk, { base: 'main' })).totalCommits, 2);
  assert.equal((await getWorktreeAheadBehind(sdk, { base: 'main' })).ahead, 2);
  const diff = await getRefDiff(repo, { kind: 'worktree', value: sdkWt.baseWorktreePath }, { kind: 'worktree', value: sdk });
  assert.deepEqual(diff.files.map(f => f.filePath), ['sdk.txt']);
  await git(repo, 'update-ref', 'refs/remotes/origin/task/sdk', 'task/sdk');
  const local = (await listLocalBranches(repo)).branches.find(b => b.name === 'task/sdk');
  const remote = (await listRemoteBranches(repo)).branches.find(b => b.name === 'origin/task/sdk');
  for (const item of [local, remote]) assert.deepEqual([item.baseBranch, item.ahead, item.behind], ['release/stable', 1, 1]);
});

test('显式来源优先于提交距离，嵌套分支继承来源，误入其他版本不算交付', async t => {
  const { repo, stable, sdk, git } = await setup(t);
  await git(repo, 'branch', 'task/nested', 'task/sdk');
  await git(repo, 'merge', '-q', '--no-ff', 'task/sdk', '-m', '只合并到主工作区');
  const { branches, worktrees } = await inspectRepository(repo);
  for (const name of ['task/sdk', 'task/nested']) {
    const branch = branches.find(b => b.name === name);
    assert.equal(branch.baseBranch, 'release/stable');
    assert.equal(branch.isMerged, false);
    assert.equal(branch.deliveredViaBranch, undefined);
    assert.equal(branch.isSafeToDelete, false);
  }
  const wt = worktrees.find(w => w.path === sdk);
  assert.equal(wt.hasCommittedDiff, true);
  assert.equal(wt.baseWorktreePath, stable);
  await assert.rejects(deleteBranch(repo, 'task/nested'), { statusCode: 409 });
  await assert.rejects(deleteLocalBranch({ repoPath: repo, branch: 'task/nested' }), { statusCode: 409 });
  assert.ok(!(await getCleanupCandidates(repo)).worktrees.some(item => item.path === sdk));

  // 即使载体包含目标全部提交，合入的版本不同也不能用来推荐删除。
  const synthetic = [
    { name: 'task/nested', baseBranch: 'release/stable', isMerged: false },
    { name: 'task/sdk', baseBranch: 'main', isMerged: true }
  ];
  const items = [{ branch: 'task/nested', baseBranch: 'release/stable', hasCommittedDiff: true }];
  await annotateDeliveredViaBranches(repo, synthetic);
  await annotateDeliveredViaWorktrees(repo, items, synthetic);
  assert.equal(synthetic[0].deliveredViaBranch, undefined);
  assert.equal(items[0].deliveredViaBranch, undefined);
  await git(stable, 'merge', '-q', '--no-ff', 'task/sdk', '-m', '合并到正确基准');
  assert.ok((await getCleanupCandidates(repo)).worktrees.some(item => item.path === sdk));
  assert.equal((await deleteBranch(repo, 'task/nested')).deleted, true);
});

test('裸 SHA 创建的 SDK 在基准交叉合并、回退和提前交付后仍对照稳定版最新提交', async t => {
  const { root, repo, dev, stable, git, commit, advanceClock } = await setup(t);
  const sdk = path.join(root, 'sdk-update');
  const branch = 'maintenance/sdk';
  const point = await git(stable, 'rev-parse', '--short=10', 'HEAD');
  advanceClock();
  await git(repo, 'worktree', 'add', '-qb', branch, sdk, point);
  await commit(sdk, 'upgrade.txt', '升级 SDK');
  advanceClock();
  await commit(stable, 'after.txt', '稳定版推进');
  await git(dev, 'merge', '-q', '--no-ff', 'release/stable', '-m', '开发版同步稳定版');
  await git(dev, 'merge', '-q', '--no-ff', branch, '-m', '先交付给其它版本');
  advanceClock();
  await git(repo, 'branch', 'nested/sdk', branch);
  const check = async () => {
    const ctx = await getComparisonContext(repo);
    for (const name of [branch, 'nested/sdk']) {
      const info = await ctx.resolve(name);
      assert.equal(info.baseBranch, 'release/stable');
      assert.equal(info.baseWorktreePath, stable);
      assert.equal(info.baseHead, await git(stable, 'rev-parse', 'HEAD'));
      assert.equal(info.baseUncertain, false);
    }
    const cleanup = await getCleanupCandidates(repo);
    assert.ok(!cleanup.worktrees.some(w => w.path === sdk));
    assert.ok(!cleanup.branches.some(b => b.name === 'nested/sdk'));
  };
  await check();
  const info = await getWorktreeAheadBehind(sdk);
  assert.deepEqual([info.baseBranch, info.ahead, info.behind], ['release/stable', 1, 1]);
  assert.deepEqual((await getWorktreeCommits(sdk)).commits.map(c => c.subject), ['升级 SDK']);
  // 当前只有开发版还包含起点时，仍不能把已交付到开发版当成稳定版交付。
  advanceClock();
  await git(stable, 'reset', '--hard', `${point}^`);
  await check();
  advanceClock();
  await git(stable, 'merge', '-q', '--ff-only', 'release/dev');
  const cleanup = await getCleanupCandidates(repo);
  assert.equal(cleanup.worktrees.find(w => w.path === sdk)?.baseBranch, 'release/stable');
  assert.equal(cleanup.branches.find(b => b.name === 'nested/sdk')?.baseBranch, 'release/stable');
});

test('基准快进到相同提交后保持原归属，新建的同头分支依然待确认', async t => {
  const { repo, dev, stable, git, advanceClock } = await setup(t);
  const point = await git(dev, 'rev-parse', 'HEAD');
  advanceClock();
  await git(repo, 'branch', 'from-before', point);
  advanceClock();
  await git(stable, 'merge', '--no-ff', '-q', 'release/dev', '-m', '合并开发版');
  await git(dev, 'merge', '-q', '--ff-only', 'release/stable');
  advanceClock();
  await git(repo, 'branch', 'from-after', await git(dev, 'rev-parse', 'HEAD'));
  await git(repo, 'branch', 'from-shared', point);
  const ctx = await getComparisonContext(repo);
  assert.equal((await ctx.resolve('from-before')).baseWorktreePath, dev);
  assert.equal((await ctx.resolve('from-after')).baseUncertain, true);
  assert.equal((await ctx.resolve('from-shared')).baseUncertain, true);
  await setBranchBase({ repoPath: repo, branch: 'from-before', baseBranch: 'main' });
  assert.equal((await (await getComparisonContext(repo)).resolve('from-before')).baseBranch, 'main');
});

test('无关基准的 reflog 过期时仍以其余版本创建时的位置为准', async t => {
  const { repo, stable, dev, git, advanceClock } = await setup(t);
  const point = await git(stable, 'rev-parse', 'HEAD');
  advanceClock();
  await git(repo, 'branch', 'before-sync', point);
  advanceClock();
  await git(dev, 'merge', '-q', '--no-ff', 'release/stable', '-m', '合并稳定版');
  await git(stable, 'reset', '--hard', point + '^');
  // 丢失主线日志不应把当时指向起点的稳定版误判为后来同步的开发版。
  await git(repo, 'reflog', 'expire', '--expire=all', 'refs/heads/main');
  const decision = await (await getComparisonContext(repo)).resolve('before-sync');
  assert.equal(decision.baseBranch, 'release/stable');
  assert.equal(decision.baseSource, 'fork-time');
  assert.ok(!(await getCleanupCandidates(repo)).branches.some(b => b.name === 'before-sync'));
});

test('分支起点已合入其它版本时按第一父链识别，不能按侧线提交数量选版本', async t => {
  const { root, repo, dev, stable, git, commit, advanceClock } = await setup(t);
  const release = path.join(root, 'release');
  advanceClock();
  for (let i = 0; i < 4; i++) await commit(stable, `stable-${i}.txt`, `稳定版更新 ${i}`);
  await git(repo, 'worktree', 'add', '-qb', 'integration', release, 'release/dev');
  await git(release, 'merge', '--no-ff', '-q', 'release/stable', '-m', '集成分支同步稳定版');
  const point = await git(release, 'rev-parse', 'HEAD');
  advanceClock();
  await git(repo, 'branch', 'after-sync', point);
  assert.equal((await (await getComparisonContext(repo)).resolve('after-sync')).baseWorktreePath, dev);
  advanceClock();
  await git(stable, 'merge', '--ff-only', '-q', 'integration');
  assert.equal((await (await getComparisonContext(repo)).resolve('after-sync')).baseWorktreePath, dev);
});

test('主目录和锁定目录换分支后基准留在原分支，重开实例、跨目录检出也不漂移', async t => {
  const { root, repo, dev, stable, sdk, git } = await setup(t);
  const config = path.join(root, 'config');
  const originalConfig = await git(repo, 'config', '--local', '--list');
  const initial = await createBaseBranchScope(config)(() => getComparisonContext(repo));
  assert.equal((await initial.resolve('task/sdk')).baseWorktreePath, stable);
  assert.equal(await git(repo, 'config', '--local', '--list'), originalConfig);
  await git(stable, 'switch', '-qc', 'task/from-dev', 'release/dev');
  await git(repo, 'switch', '-qc', 'task/from-stable', 'release/stable');
  const resumed = createBaseBranchScope(config);
  await resumed(async () => {
    const { mainBranch, worktrees, branches } = await inspectRepository(dev);
    assert.equal(mainBranch, 'main');
    assert.deepEqual(branches.filter(b => b.isBase).map(b => b.name), ['main', 'release/dev', 'release/stable']);
    const main = worktrees.find(w => w.path === repo);
    assert.deepEqual([main.isMain, main.isBase, main.baseBranch, main.isSafeToRemove], [true, false, 'release/stable', false]);
    const switched = worktrees.find(w => w.path === stable);
    assert.deepEqual([switched.isLocked, switched.isBase, switched.baseBranch], [true, false, 'release/dev']);
    const task = worktrees.find(w => w.path === sdk);
    assert.deepEqual([task.baseBranch, task.baseWorktreePath, task.aheadCount, task.behindCount], ['release/stable', null, 1, 1]);
    assert.equal((await getWorktreeCommits(sdk)).base, 'release/stable');
    const diff = await getRefDiff(repo, { kind: 'branch', value: task.baseBranch }, { kind: 'worktree', value: sdk });
    assert.deepEqual(diff.files.map(f => f.filePath), ['sdk.txt']);
    assert.ok(!(await getCleanupCandidates(repo)).branches.some(b => b.name === 'release/stable'));
    await assert.rejects(deleteBranch(repo, 'release/stable', true), { statusCode: 409 });
    await assert.rejects(deleteLocalBranch({ repoPath: repo, branch: 'release/stable', force: true }), { statusCode: 409 });
    await assert.rejects(setBranchRole({ repoPath: repo, branch: 'release/dev', role: 'primary' }), { statusCode: 409 });
    await git(dev, 'switch', '-q', 'release/stable');
    const next = await getComparisonContext(stable);
    assert.equal((await next.resolve('task/sdk')).baseWorktreePath, dev);
    assert.equal((await next.resolve('task/A08')).baseWorktreePath, null);
    assert.equal((await next.resolve('task/A08')).baseBranch, 'release/dev');
    await setBranchRole({ repoPath: repo, branch: 'task/from-stable', role: 'primary' });
    assert.equal((await getComparisonContext(repo)).mainBranch, 'task/from-stable');
  });
  assert.equal(await git(repo, 'config', '--local', '--list'), originalConfig);
  const another = await createBaseBranchScope(path.join(root, 'other'))(() => getComparisonContext(repo));
  assert.equal(another.bases.some(b => b.branch === 'release/dev'), false);
});

test('未检出分支也可独立设为基准，取消后原手选回到待确认', async t => {
  const { repo, shared, git } = await setup(t);
  const branch = 'free/dev';
  const change = role => setBranchRole({ repoPath: repo, branch, role });
  await change('base');
  await setBranchBase({ repoPath: repo, branch: 'task/unknown', baseBranch: branch });
  const a = await getComparisonContext(shared);
  assert.equal((await a.resolve(branch)).isBase, true);
  assert.equal((await a.resolve('task/unknown')).baseWorktreePath, null);
  assert.equal((await a.resolve('task/unknown')).baseBranch, branch);
  const preview = await getCleanupCandidates(repo);
  assert.ok(!preview.branches.some(b => b.name === branch));
  const candidate = preview.worktrees.find(w => w.path === shared);
  assert.equal(candidate.baseBranch, branch);
  await change('regular');
  assert.equal((await (await getComparisonContext(repo)).resolve('task/unknown')).baseSource, 'missing');
  await assert.rejects(verifyCleanupCandidate(repo, candidate), { statusCode: 409 });
  await assert.rejects(setBranchRole({ repoPath: repo, branch: 'main', role: 'regular' }), { statusCode: 409 });
  await assert.rejects(setBranchRole({ repoPath: repo, branch: 'HEAD~2', role: 'base' }), { statusCode: 404 });
  assert.ok(!(await git(repo, 'config', '--local', '--list')).includes('gitlensuseasbase'));
});

test('锁定目录切换到任务再改名时，自动基准仍指向最初的版本分支', async t => {
  const { repo, stable, git } = await setup(t);
  await getComparisonContext(repo);
  await git(stable, 'switch', '-qc', 'task/moved', 'release/dev');
  const { to } = await renameWorktreeDirectory({ repoPath: repo, worktreePath: stable, newName: 'stable-moved' });
  const ctx = await getComparisonContext(repo);
  assert.equal(ctx.worktrees.find(w => w.path === to).isLocked, true);
  assert.equal((await ctx.resolve('task/moved')).baseBranch, 'release/dev');
  assert.equal((await ctx.resolve('task/sdk')).baseBranch, 'release/stable');
  assert.equal((await ctx.resolve('release/stable')).isBase, true);
});

test('基准仅由本地分支提供时，按当前 HEAD 新建工作区也留下确切来源', async t => {
  const { root, repo, dev, stable, git } = await setup(t);
  await git(repo, 'worktree', 'unlock', dev);
  await git(repo, 'worktree', 'unlock', stable);
  await git(repo, 'branch', 'version-copy', 'main');
  await setBranchRole({ repoPath: repo, branch: 'version-copy', role: 'base' });
  await createWorktree({
    repoPath: repo, worktreePath: path.join(root, 'from-main'), branchName: 'task/explicit', branchMode: 'new'
  });
  const info = await (await getComparisonContext(repo)).resolve('task/explicit');
  assert.equal(info.baseBranch, 'main');
  assert.equal(info.baseSource, 'fork');
});

test('共同起点不猜测清理归属，手动指定跨工作区生效，解锁后失效且能恢复自动', async t => {
  const { repo, dev, shared, task, git } = await setup(t);
  const initial = await getCleanupCandidates(repo);
  assert.deepEqual(initial.worktrees.map(w => w.path), [task]);
  assert.deepEqual(initial.branches.map(b => b.name), ['free/dev', 'free/stable']);
  const decision = async branch => (await getComparisonContext(repo)).resolve(branch);
  assert.equal((await decision('task/unknown')).baseUncertain, true);
  await assert.rejects(deleteBranch(repo, 'free/shared'), { statusCode: 409 });
  await assert.rejects(deleteLocalBranch({ repoPath: repo, branch: 'free/shared' }), { statusCode: 409 });
  const assign = baseBranch => setBranchBase({ repoPath: dev, branch: 'task/unknown', baseBranch });
  await assign('release/dev');
  assert.equal((await decision('task/unknown')).baseSource, 'manual');
  assert.equal((await getWorktreeCommits(shared)).base, 'release/dev');
  assert.ok((await getCleanupCandidates(repo)).worktrees.some(w => w.path === shared));
  await assert.rejects(assign('task/A08'), { statusCode: 409 });
  await assert.rejects(setBranchBase({ repoPath: repo, branch: 'main', baseBranch: 'release/stable' }), { statusCode: 409 });
  await assert.rejects(setBranchBase({ repoPath: repo, branch: 'release/dev', baseBranch: 'main' }), { statusCode: 409 });
  await assert.rejects(setBranchBase({ repoPath: repo, branch: 'unknown', baseBranch: 'main' }), { statusCode: 404 });
  await setWorktreeLock({ repoPath: repo, worktreePath: dev, lock: false });
  assert.equal((await decision('task/unknown')).baseSource, 'missing');
  assert.ok(!(await getCleanupCandidates(repo)).worktrees.some(w => w.path === shared));
  await assert.rejects(verifyCleanupCandidate(repo, initial.worktrees[0]), { statusCode: 409 });
  await assign('');
  assert.equal((await git(repo, 'config', '--local', '--list')).includes('gitlensbase'), false);
  assert.equal((await decision('task/unknown')).baseSource, 'ambiguous');
  await setBranchBase({ repoPath: repo, branch: 'free/shared', baseBranch: 'main' });
  assert.equal((await deleteLocalBranch({ repoPath: repo, branch: 'free/shared' })).ok, true);
  assert.equal((await git(repo, 'config', '--local', '--list')).includes('gitlensbase'), false);
});

test('已合入锁定分支可正常删除，清理前重新检查基准、绑定、未提交状态和锁', async t => {
  const { repo, dev, task, git, commit } = await setup(t);
  assert.equal((await deleteBranch(repo, 'free/dev')).deleted, true);
  assert.equal((await deleteLocalBranch({ repoPath: repo, branch: 'free/stable' })).ok, true);
  const [candidate] = (await getCleanupCandidates(repo)).worktrees;
  await verifyCleanupCandidate(repo, candidate);
  await commit(dev, 'second.txt', '基准前进');
  await assert.rejects(verifyCleanupCandidate(repo, candidate), { statusCode: 409 });
  const [fresh] = (await getCleanupCandidates(repo)).worktrees;
  await git(repo, 'worktree', 'lock', task);
  await assert.rejects(verifyCleanupCandidate(repo, fresh), { statusCode: 409 });
  assert.ok(!(await getCleanupCandidates(repo)).worktrees.some(w => w.path === task));
  await git(repo, 'worktree', 'unlock', task);
  await git(repo, 'config', 'status.showUntrackedFiles', 'no');
  await fs.writeFile(path.join(task, 'untracked.txt'), '尚未提交\n');
  assert.ok(!(await getCleanupCandidates(repo)).worktrees.some(w => w.path === task));
  await assert.rejects(verifyCleanupCandidate(repo, fresh), { statusCode: 409 });
  await git(task, 'checkout', '-qb', 'task/rebound');
  await assert.rejects(verifyCleanupCandidate(repo, fresh), { statusCode: 409 });
});

test('没有 reflog 时按提交历史回退，锁定的游离或失联工作区不能成为基准', async t => {
  const { root, repo, stable, sdk, git } = await setup(t);
  await git(repo, 'reflog', 'expire', '--expire=now', 'refs/heads/task/sdk');
  const detached = path.join(root, 'detached');
  await git(repo, 'worktree', 'add', '-q', '--detach', detached, 'task/sdk');
  await git(repo, 'worktree', 'lock', detached);
  const context = await getComparisonContext(repo);
  assert.ok(!context.bases.some(w => w.path === detached));
  const decision = await context.resolve('task/sdk');
  assert.equal(decision.baseSource, 'history');
  assert.equal(decision.baseWorktreePath, stable);
  await fs.rename(stable, path.join(root, 'missing'));
  const after = await inspectRepository(repo);
  const missing = after.worktrees.find(w => w.path === stable);
  assert.equal(missing.isLocked, true);
  assert.equal(missing.isBase, false);
  assert.equal(after.branches.find(b => b.name === 'free/stable').baseUncertain, true);
  assert.notEqual(after.worktrees.find(w => w.path === sdk).baseWorktreePath, stable);
  assert.equal(after.branches.find(b => b.name === 'task/A08').baseBranch, 'release/dev');
});

test('同一版本独立改了同名文件不会被误判为合入，后续真实 squash 仍可识别', async t => {
  const { repo, stable, sdk, git, commit } = await setup(t);
  await commit(stable, 'sdk.txt', '另一套 SDK 实现');
  const summary = await inspectRepository(repo);
  assert.equal(summary.branches.find(b => b.name === 'task/sdk').isMerged, false);
  assert.equal(summary.worktrees.find(w => w.path === sdk).aheadCount, 1);
  assert.ok(!(await getCleanupCandidates(repo)).worktrees.some(w => w.path === sdk));
  const diff = await getRefDiff(repo, { kind: 'worktree', value: stable }, { kind: 'worktree', value: sdk });
  assert.deepEqual(diff.files.map(f => f.filePath), ['sdk.txt']);

  // 分两次提交后整体吸收，基准再度覆盖，避免单个补丁等价提前命中。
  await commit(sdk, 'sdk.txt', '任务最终实现');
  await git(stable, 'restore', '--source=task/sdk', '--', 'sdk.txt');
  await commit(stable, 'sdk.txt', '任务最终实现');
  await commit(stable, 'sdk.txt', '后续演进');
  const after = await inspectRepository(repo);
  assert.equal(after.branches.find(b => b.name === 'task/sdk').mergeType, 'historical');
  assert.ok((await getCleanupCandidates(repo)).worktrees.some(w => w.path === sdk));
});

test('锁只用于保护时保留锁理由，停用的手选基准和继承关系均不可用于清理', async t => {
  const { repo, dev, stable, task, git } = await setup(t);
  const toggle = (enabled, worktreePath = dev, branch = 'release/dev') =>
    setWorktreeBase({ repoPath: stable, worktreePath, branch, enabled });
  await git(repo, 'branch', 'nested/from-shared', 'free/shared');
  await setBranchBase({ repoPath: repo, branch: 'free/shared', baseBranch: 'release/dev' });
  const nested = () => getComparisonContext(repo).then(ctx => ctx.resolve('nested/from-shared'));
  assert.equal((await nested()).baseSource, 'inherited');
  assert.equal((await nested()).baseBranch, 'release/dev');
  await assert.rejects(toggle(false, repo, 'main'), { statusCode: 409 });
  await assert.rejects(toggle(false, task, 'task/A08'), { statusCode: 409 });
  await assert.rejects(toggle(false, stable), { statusCode: 409 });
  await toggle(false);
  const disabled = await inspectRepository(repo);
  const wt = disabled.worktrees.find(w => w.path === dev);
  assert.deepEqual([wt.isLocked, wt.isBase, wt.canToggleBase, wt.isSafeToRemove], [true, false, true, false]);
  assert.equal((await nested()).baseSource, 'missing');
  assert.equal(disabled.branches.find(b => b.name === 'free/shared').isSafeToDelete, false);
  assert.match(await git(repo, 'worktree', 'list', '--porcelain', '-z'), /locked 长期开发/);
  await toggle(true);
  assert.equal((await nested()).baseSource, 'inherited');
  assert.equal((await git(repo, 'config', '--local', '--list')).includes('gitlensuseasbase'), false);
});

test('多个版本同头时通过 App 创建工作区保留具名来源，附加工作区作为入口也可识别', async t => {
  const { root, repo, dev, git } = await setup(t);
  const other = path.join(root, 'same-version');
  await git(repo, 'worktree', 'add', '-qb', 'release/same', other, 'release/dev');
  await git(repo, 'worktree', 'lock', other);
  const add = (repoPath, branchName, startPoint) => createWorktree({
    repoPath, branchName, worktreePath: path.join(root, branchName), branchMode: 'new', startPoint
  });
  await add(dev, 'child-dev');
  await add(repo, 'child-other', 'release/same');
  // 外部终端直接创建的分支可能只记了 HEAD，切换日志在附加工作区中。
  await git(other, 'switch', '-qc', 'child-terminal');
  await git(other, 'switch', '-q', 'release/same');
  const ctx = await getComparisonContext(repo);
  assert.equal((await ctx.resolve('child-dev')).baseWorktreePath, dev);
  assert.equal((await ctx.resolve('child-other')).baseWorktreePath, other);
  assert.equal((await ctx.resolve('child-terminal')).baseWorktreePath, other);
  assert.equal(await checkBranchExists(repo, 'child-other'), true);
});

test('标签与版本分支同名时按本地分支比较，中文分支支持提交抽屉', async t => {
  const { repo, sdk, git } = await setup(t);
  await git(repo, 'tag', 'release/stable', 'main');
  await git(repo, 'tag', 'task/sdk', 'main');
  await git(repo, 'branch', '任务/中文', 'refs/heads/task/sdk');
  const info = await inspectRepository(repo);
  const wt = info.worktrees.find(w => w.path === sdk);
  assert.deepEqual([wt.aheadCount, wt.behindCount], [1, 1]);
  const local = (await listLocalBranches(repo)).branches.find(b => b.name === 'task/sdk');
  assert.deepEqual([local.ahead, local.behind], [1, 1]);
  const counts = await getWorktreeAheadBehind(repo, { ref: 'task/sdk' });
  assert.deepEqual([counts.baseBranch, counts.ahead, counts.behind], ['release/stable', 1, 1]);
  const log = await getWorktreeCommits(repo, { ref: '任务/中文' });
  assert.deepEqual(log.commits.map(c => c.subject), ['独立修改 SDK']);
  const diff = await getRefDiff(repo, { kind: 'branch', value: 'release/stable' }, { kind: 'branch', value: 'task/sdk' });
  assert.deepEqual(diff.files.map(f => f.filePath), ['sdk.txt']);
  for (const ref of ['--all', 'main..task/sdk', 'HEAD~2']) {
    await assert.rejects(getWorktreeCommits(repo, { ref }), { statusCode: 400 });
    await assert.rejects(getWorktreeAheadBehind(repo, { base: ref }), { statusCode: 400 });
  }
});

test('主区游离时仍可按锁定版本识别，不能把主区路径当作默认分支', async t => {
  const { repo, dev, stable, git } = await setup(t);
  await git(repo, 'checkout', '-q', '--detach');
  await git(repo, 'worktree', 'unlock', stable);
  const ctx = await getComparisonContext(repo);
  assert.deepEqual(ctx.bases.map(b => [b.branch, b.path]), [['main', null], ['release/dev', dev]]);
  assert.equal((await ctx.resolve('task/A08')).baseWorktreePath, dev);
  assert.equal((await ctx.resolve('main')).baseWorktreePath, null);
  // 第一次检查游离的主目录后，再检出任务分支不能将该任务提升为主基准。
  await git(repo, 'switch', '-qc', 'task/after-detach', 'release/dev');
  const next = await getComparisonContext(dev);
  assert.equal(next.mainBranch, 'main');
  assert.equal((await next.resolve('task/after-detach')).baseBranch, 'release/dev');
  await git(repo, 'branch', '-D', '--', 'main');
  const lost = await getComparisonContext(repo);
  assert.equal(lost.bases.some(b => b.branch === 'task/after-detach'), false);
  assert.equal((await lost.resolve('task/after-detach')).baseBranch, 'release/dev');
  await setBranchRole({ repoPath: repo, branch: 'task/after-detach', role: 'primary' });
  assert.equal((await getComparisonContext(repo)).mainBranch, 'task/after-detach');
});
