import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createQaRoot, makeRunId } from '../scripts/qa/fixtures.mjs';
import { performHandshake } from '../scripts/qa/guard.mjs';
import {
  startDesktopApp, openDesktopChannel, readReadyFile, validateReady,
  pollUntil, pollUntilAsync, closeAndVerify, requestJson
} from '../scripts/qa/desktop-shared.mjs';
import { createVersionFixture } from './worktree-base-fixture.mjs';

test('桌面多基准：筛选、快捷 Diff、手选、解锁刷新与批量清理复核', { timeout: 120000 }, async t => {
  const runId = makeRunId();
  const root = await createQaRoot(runId);
  const configDir = path.join(root, 'config');
  const artifactDir = process.env.GIT_LENS_BASE_QA_DIR;
  let app, hub, env, ready;
  t.after(async () => {
    await hub?.dispose();
    if (app && ready) {
      const exit = await closeAndVerify({ app, ready, userDataDir: env.GIT_LENS_USER_DATA });
      assert.ok(exit.ok, '退出时释放本轮 App、服务与端口');
    } else {
      await app?.close();
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  const { repo, dev, stable, sdk, task, git } = await createVersionFixture(root);
  await fs.writeFile(path.join(configDir, 'config.json'), JSON.stringify({ customDirectories: [repo] }));
  ({ app, env } = await startDesktopApp({ qaRoot: root, runId }));
  hub = await openDesktopChannel({ env });
  ready = await pollUntil(() => {
    const value = readReadyFile(env.GIT_LENS_E2E_READY_FILE);
    return value?.port > 0 && value.mainPid === app.process().pid ? value : null;
  }, 30000);
  const { baseUrl } = validateReady(ready);
  const token = (await fs.readFile(env.GIT_LENS_E2E_TOKEN_FILE, 'utf8')).trim();
  await performHandshake(baseUrl, { runId, configDir, headers: { 'X-Git-Lens-Session': token } });
  hub.appPrefix = `${baseUrl}/`;
  const [target] = await hub.waitForAppTargets(1);
  const page = await hub.pageFor(target.id, target.url);
  const api = (route, body) => requestJson(baseUrl, route, { method: body ? 'POST' : 'GET', token, body });
  const wait = (check, arg) => pollUntilAsync(() => page.evaluate(check, arg), 12000, { describe: String(check) });
  const click = selector => page.evaluate(sel => {
    const node = document.querySelector(sel);
    if (!node) throw new Error(`找不到控件 ${sel}`);
    node.click();
  }, selector);
  const change = (selector, value) => page.evaluate(({ selector, value }) => {
    const select = document.querySelector(selector);
    select.value = value;
    if (select.value !== value) throw new Error(`无法选择 ${value}`);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }, { selector, value });
  const capture = async name => {
    if (artifactDir) await page.screenshot({ path: path.join(artifactDir, name + '.png') });
  };
  const chooseRef = (side, label, prefix = 'diff') => page.evaluate(({ side, label, prefix }) => {
    document.querySelector('#' + prefix + side + 'PickerTrigger').click();
    const rows = document.querySelectorAll('#' + prefix + side + 'PickerList .repo-item');
    const row = [...rows].find(r => r.querySelector('.repo-item-name').textContent.includes(label));
    if (!row) throw new Error(`找不到选项 ${label}`);
    row.click();
  }, { side, label, prefix });
  await wait(() => document.querySelectorAll('#wtList .list-item').length === 6
    && document.getElementById('autoRefreshMeta').textContent.includes('上次同步'));
  await page.evaluate(() => {
    window.alert = msg => { window.lastNotice = msg; };
    window.confirm = msg => { window.lastConfirm = msg; return true; };
  });
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#wtList .list-item')]
    .slice(0, 3).map(el => [el.dataset.branch, el.dataset.isBase, !!el.querySelector('[data-action="wt-remove"]')])),
  [['main', 'true', false], ['release/dev', 'true', false], ['release/stable', 'true', false]]);
  assert.ok(await page.evaluate(() => document.querySelector('#wtList [data-branch="task/unknown"] .base-pending').textContent.includes('待确认')));
  const metrics = () => page.evaluate(() => ['mTotalWt', 'mStaleWt', 'mTotalBr', 'mRedundantBr']
    .map(id => document.getElementById(id).textContent));
  assert.deepEqual(await metrics(), ['6', '1 / 0', '9', '2 / 0']);
  await capture('三个版本基准');
  await change('#baseFilter', 'release/stable');
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#wtList .list-item')].map(el => el.dataset.branch)),
    ['release/stable', 'task/sdk']);
  assert.equal(await page.evaluate(() => document.querySelectorAll('#brList .list-item').length), 3);
  assert.deepEqual(await metrics(), ['2', '0 / 0', '3', '1 / 0']);
  await capture('按稳定版筛选');
  await click('#createWorktreeBtn');
  await wait(() => document.querySelector('#createWtStartPointSelect').value === 'branch:release/stable');
  await click('[data-action="close-create-worktree-modal"]');
  await click('#wtList [data-branch="task/sdk"] [data-action="wt-diff-vs-main"]');
  await wait(() => document.querySelector('#diffResultsContainer .diff-file-path')?.textContent.includes('sdk.txt'));
  assert.deepEqual(await page.evaluate(() => [document.querySelector('#diffBaseSelect').value, document.querySelector('#diffTargetSelect').value]),
    ['worktree:' + stable, 'worktree:' + sdk]);
  assert.equal(await page.evaluate(() => document.querySelectorAll('#diffResultsContainer .diff-file-card').length), 1);
  await capture('稳定版工作区差异');
  await click('#newMrBtn');
  const mrPair = () => page.evaluate(() => ['Source', 'Target'].map(side => document.getElementById('mr' + side + 'Select').value));
  assert.deepEqual(await mrPair(), ['branch:task/sdk', 'branch:release/stable']);
  await chooseRef('Source', 'task/A08', 'mr');
  assert.deepEqual(await mrPair(), ['branch:task/A08', 'branch:release/dev']);
  await chooseRef('Source', 'task/unknown', 'mr');
  assert.deepEqual(await mrPair(), ['branch:task/unknown', '']);
  await chooseRef('Target', 'main', 'mr');
  await chooseRef('Source', 'task/sdk', 'mr');
  assert.deepEqual(await mrPair(), ['branch:task/sdk', 'branch:main']);
  await click('[data-action="close-create-mr"]');
  await click('[data-action="open-diff-commits"]');
  await wait(() => document.querySelector('#commitsDrawerMeta').textContent.includes('领先 release/stable 1 个提交'));
  await click('#commitsDrawer [data-action="close-commits-drawer"]');
  await chooseRef('Target', 'task/A08 (');
  await wait(dev => document.querySelector('#diffBaseSelect').value === 'worktree:' + dev, dev);
  await chooseRef('Base', '[Main]');
  await chooseRef('Target', 'task/sdk (');
  assert.equal(await page.evaluate(() => document.querySelector('#diffBaseSelect').value), 'worktree:' + repo,
    '手选的基准不能因修改对比对象被覆盖');
  await click('#tabOverview');
  await click('#brList [data-branch="free/stable"] [data-action="br-diff-vs-main"]');
  await wait(() => document.querySelector('#diffResultsContainer').dataset.renderedTarget === 'branch:free/stable');
  assert.equal(await page.evaluate(() => document.querySelector('#diffBaseSelect').value), 'branch:release/stable');
  await click('#tabOverview');
  await change('#baseFilter', '');
  await click('#wtList [data-branch="task/A08"] [data-action="wt-open-commits"]');
  await wait(() => document.querySelector('#commitsDrawerMeta').textContent.includes('领先 release/dev 0 个提交'));
  await click('#commitsDrawer [data-action="close-commits-drawer"]');

  // 同一分支的两个入口要同步改变，手选失效时不能悄悄改按主干清理。
  const choice = '#wtList [data-branch="task/unknown"] select';
  const lock = '#wtList [data-branch="release/dev"] [data-action="wt-lock-toggle"]';
  await change(choice, 'release/dev');
  await wait(() => document.querySelector('#brList [data-branch="task/unknown"] select')?.value === 'release/dev');
  const toggle = '#wtList [data-branch="release/dev"] [data-action="wt-base-toggle"]';
  await click(toggle);
  await wait(sel => document.querySelector(sel)?.getAttribute('aria-pressed') === 'false', toggle);
  assert.ok(await page.evaluate(sel => document.querySelector(sel).textContent.includes('已加锁'), lock));
  assert.ok(await page.evaluate(() => document.querySelector('#wtList [data-branch="task/unknown"] .base-pending') !== null));
  await click(toggle);
  await wait(sel => document.querySelector(sel)?.getAttribute('aria-pressed') === 'true', toggle);
  await click(lock);
  await wait(() => document.querySelector('#wtList [data-branch="release/dev"]')?.dataset.isBase === 'false');
  assert.ok(await page.evaluate(() => document.querySelector('#wtList [data-branch="task/unknown"] .base-pending') !== null));
  await click(lock);
  await wait(() => document.querySelector('#wtList [data-branch="release/dev"]')?.dataset.isBase === 'true');
  assert.equal(await page.evaluate(sel => document.querySelector(sel).value, choice), 'release/dev');
  await change('#brList [data-branch="task/unknown"] select', '');
  await wait(sel => document.querySelector(sel).value === '', choice);
  await click('#tabRemote');
  await wait(() => document.querySelector('#localBranchList [data-local-branch="task/sdk"]')?.textContent.includes('release/stable'));
  await click('#tabOverview');

  // 核实版本筛选限定的清理范围，确认框打开期间再加锁也必须取消旧的清理。
  const preview = (await api('/api/cleanup-candidates?path=' + encodeURIComponent(repo))).body;
  assert.deepEqual(preview.worktrees.map(w => w.branch), ['task/A08']);
  assert.deepEqual(preview.branches.map(b => b.name), ['free/dev', 'free/stable']);
  await change('#baseFilter', 'release/dev');
  await click('#cleanupWorktreesBtn');
  await wait(() => document.querySelector('#worktreeRemoveModal').style.display === 'flex');
  const summary = await page.evaluate(() => document.querySelector('#worktreeRemovePath').textContent);
  assert.match(summary, /task\/A08 → release\/dev/);
  assert.ok(!summary.includes('task/sdk'));
  await click('#deleteBoundBranchCheckbox');
  await git(repo, 'worktree', 'lock', task);
  await click('[data-action="remove-modal-confirm"]');
  await wait(() => window.lastNotice?.includes('1 个因状态变化未处理'));
  assert.ok((await fs.stat(task)).isDirectory());
  await git(repo, 'worktree', 'unlock', task);
  await page.evaluate(() => refreshRepoItems());

  await click('#cleanupWorktreesBtn');
  await wait(() => document.querySelector('#worktreeRemoveModal').style.display === 'flex');
  await click('#deleteBoundBranchCheckbox');
  await click('[data-action="remove-modal-confirm"]');
  await wait(() => window.lastNotice?.includes('已移除 1 个 Worktree'));
  await assert.rejects(fs.stat(task), { code: 'ENOENT' });
  assert.equal(await git(repo, 'branch', '--list', 'task/A08'), '');
  await click('#cleanupBranchesBtn');
  await wait(() => window.lastNotice?.includes('已删除 1 个分支'));
  assert.equal(await git(repo, 'branch', '--list', 'free/dev'), '');
  assert.equal(await git(repo, 'branch', '--list', 'free/stable'), 'free/stable');
  assert.ok((await fs.stat(stable)).isDirectory() && (await fs.stat(dev)).isDirectory());

  const postBase = baseBranch => api('/api/branch-base', { repoPath: repo, branch: 'free/shared', baseBranch });
  assert.equal((await postBase('task/sdk')).status, 409);
  assert.equal((await postBase('release/dev')).status, 200);
  const earlier = (await api('/api/cleanup-candidates?path=' + encodeURIComponent(repo))).body;
  assert.ok(earlier.branches.some(b => b.name === 'free/shared'));
  assert.equal((await postBase('release/stable')).status, 200);
  const stale = await api('/api/cleanup-redundant-branches', {
    repoPath: repo, names: ['free/shared'], preview: earlier.branches
  });
  assert.equal(stale.body.results[0].deleted, false);
  assert.equal(await git(repo, 'branch', '--list', 'free/shared'), 'free/shared');
  const blocked = await api('/api/remove-worktree', {
    repoPath: repo, branchName: 'release/stable', worktreePath: stable, force: true, deleteBranch: true
  });
  assert.equal(blocked.body.ok, false);
  assert.equal(await git(stable, 'branch', '--show-current'), 'release/stable');

  // 单项操作也要保护确认期间出现的新文件，并在解除绑定后重新判定分支。
  await change('#baseFilter', 'release/stable');
  const remove = '#wtList [data-branch="task/sdk"] [data-action="wt-remove"]';
  await click(remove);
  await wait(() => document.querySelector('#worktreeRemoveModal').style.display === 'flex');
  assert.match(await page.evaluate(() => document.querySelector('#worktreeRemovePath').textContent),
    /task\/sdk → release\/stable[\s\S]*未合入基准/);
  const local = path.join(sdk, '正在开发.txt');
  await fs.writeFile(local, '本轮修改');
  await click('[data-action="remove-modal-confirm"]');
  await wait(sel => document.querySelector(sel)?.disabled === false, remove);
  assert.equal(await fs.readFile(local, 'utf8'), '本轮修改');
  await fs.unlink(local);
  await click(remove);
  await wait(() => document.querySelector('#worktreeRemoveModal').style.display === 'flex');
  await click('[data-action="remove-modal-confirm"]');
  await wait(() => !document.querySelector('#wtList [data-branch="task/sdk"]'));
  assert.equal(await git(repo, 'branch', '--list', 'task/sdk'), 'task/sdk');
  assert.ok(await page.evaluate(() => document.querySelector('#brList [data-branch="task/sdk"] [data-action="br-del"]') !== null));
  await click('#brList [data-branch="free/stable"] [data-action="br-del"]');
  await wait(() => !document.querySelector('#brList [data-branch="free/stable"]'));
  assert.equal(await git(repo, 'branch', '--list', 'free/stable'), '');
});
