import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createQaRoot, makeRunId } from '../scripts/qa/fixtures.mjs';
import { performHandshake } from '../scripts/qa/guard.mjs';
import {
  startDesktopApp, openDesktopChannel, readReadyFile, validateReady,
  pollUntil, pollUntilAsync, closeAndVerify,
} from '../scripts/qa/desktop-shared.mjs';

const execFileAsync = promisify(execFile);

/** 在临时仓库内执行 Git，隔离作者配置和可能继承的仓库上下文。 */
async function git(cwd, ...args) {
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: '测试用户', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: '测试用户', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[name];
  await execFileAsync('git', args, { cwd, env });
}

/** 创建带多个 Worktree 与分支的仓库：总览列表足够长，可产生页面级滚动。 */
async function createFixture(root) {
  const repos = path.join(root, 'repos');
  const repo = path.join(repos, '刷新验证');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await git(repo, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(repo, 'src/main.js'), 'const base = 1;\n');
  await fs.writeFile(path.join(repo, 'README.md'), '# 刷新验证仓库\n');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-qm', '创建刷新验证基准');
  for (let i = 1; i <= 4; i++) {
    const target = path.join(repos, `刷新验证-wt${i}`);
    await git(repo, 'worktree', 'add', '-qb', `feature/wt${i}`, target);
    await fs.writeFile(path.join(target, 'src/feature.js'), `const feature${i} = ${i};\n`);
    await git(target, 'add', '.');
    await git(target, 'commit', '-qm', `工作区 ${i} 的独立提交`);
  }
  return { repo, repos };
}

test('桌面全局刷新：启动首次刷新、手动刷新保位、胶囊反馈、⌘R 软刷新与档位跨标签同步', { timeout: 150000 }, async t => {
  const runId = makeRunId();
  const root = await createQaRoot(runId);
  let app;
  let hub;
  let env;
  let ready;
  let passed = false;
  t.after(async () => {
    await hub?.dispose();
    if (app && ready) {
      const exit = await closeAndVerify({ app, ready, userDataDir: env.GIT_LENS_USER_DATA });
      assert.equal(exit.ok, true, 'App 退出后应释放服务、端口和辅助进程');
    } else {
      await app?.close();
    }
    if (passed && process.env.GIT_LENS_GLOBAL_REFRESH_KEEP_FIXTURE !== '1') {
      await fs.rm(root, { recursive: true, force: true });
    } else {
      console.log(`全局刷新验证现场：${root}`);
    }
  });
  const fixture = await createFixture(root);
  const configDir = path.join(root, 'config');
  await fs.writeFile(path.join(configDir, 'config.json'), JSON.stringify({ customDirectories: [fixture.repos] }));
  // 预置两个标签页（总览 + MR，同一仓库）：覆盖档位全局同步的多页面场景
  await fs.writeFile(path.join(root, 'electron-user-data', 'tab-state.json'), JSON.stringify({
    version: 1, activeIndex: 0, tabs: [
      { search: `?repo=${encodeURIComponent(fixture.repo)}` },
      { search: `?repo=${encodeURIComponent(fixture.repo)}&tab=mr` },
    ],
  }));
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
  const targets = await hub.waitForAppTargets(2);
  // 按 URL 区分两个标签页：page 为主测总览页，pageMr 为档位同步的另一标签
  const pageSessions = [];
  for (const target of targets) {
    const session = await hub.pageFor(target.id, target.url);
    session._isMr = /tab=mr/.test(target.url);
    pageSessions.push(session);
  }
  const page = pageSessions.find(session => !session._isMr);
  const pageMr = pageSessions.find(session => session._isMr);
  assert.ok(page && pageMr, '应恢复出总览与 MR 两个标签页');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].blur());
  const errors = [];
  const collectErrors = (session) => session.on('console', entry => {
    // 「Failed to load resource」是 Chromium 对非 2xx 响应的网络层日志：
    // fixture 仓库无远端时 fetch-remotes 按服务端口径返回 409，前端静默 warn，属预期
    if (entry.type !== 'error' || /Electron Security Warning|Failed to load resource/.test(entry.text)) return;
    errors.push(entry.text);
  });
  collectErrors(page);
  collectErrors(pageMr);
  await pollUntilAsync(() => page.evaluate(() => document.querySelectorAll('#wtList .list-item').length > 0), 15000);
  // 等启动首次静默刷新（含后台标签各自一次）跑完再进入手动刷新用例，
  // 避免与全局刷新互斥锁撞车；时间戳出现即代表本轮已完成
  await pollUntilAsync(async () => {
    const text = await page.evaluate(() => document.getElementById('autoRefreshMeta')?.textContent || '');
    return /^上次同步 \d{2}:\d{2}:\d{2}$/.test(text);
  }, 20000, { describe: '启动首次静默刷新应自动完成并更新时间戳' });

  /* ---- 手动「全量刷新」：不清列表、页面滚动位置保持、胶囊与按钮忙碌态复原 ---- */
  const worktreeCount = await page.evaluate(() => document.querySelectorAll('#wtList .list-item').length);
  assert.equal(await page.evaluate(() => document.getElementById('globalRefreshBar')?.dataset.visible), '0');
  await page.evaluate(() => window.scrollTo(0, 400));
  await page.evaluate(() => document.getElementById('refreshBtn').click());
  // 刷新启动后胶囊短暂可见；等它再次隐藏表示本轮刷新完成
  const sawBarVisible = await pollUntilAsync(
    async () => (await page.evaluate(() => document.getElementById('globalRefreshBar')?.dataset.visible)) === '1',
    5000
  ).catch(() => false);
  await pollUntilAsync(async () => (await page.evaluate(() => document.getElementById('globalRefreshBar')?.dataset.visible)) === '0', 20000);
  assert.equal(await page.evaluate(() => document.getElementById('refreshBtn')?.textContent), '全量刷新');
  assert.equal(await page.evaluate(() => document.querySelectorAll('#wtList .list-item').length), worktreeCount, '手动刷新不得增减总览条目');
  assert.ok(
    !(await page.evaluate(() => document.getElementById('wtList').textContent.includes('正在分析'))),
    '手动刷新不得把总览列表替换为加载态'
  );
  assert.ok(await page.evaluate(() => window.scrollY >= 300), '手动刷新后页面滚动位置应保持');
  if (sawBarVisible) {
    console.log('胶囊可见态已观测');
  }
  // 时间戳（上次同步）只在刷新成功后出现
  await pollUntilAsync(async () => /^上次同步 \d{2}:\d{2}:\d{2}$/.test(await page.evaluate(() => document.getElementById('autoRefreshMeta')?.textContent || '')), 5000);

  /* ---- 静默全局刷新（自动刷新执行体）：成功返回且胶囊全程不出现 ---- */
  // 桌面标签仓库枚举：单标签场景应返回当前仓库，供批量远端同步使用
  const openTabRepos = await page.evaluate(() => window.gitLens.getOpenTabRepos());
  assert.ok(Array.isArray(openTabRepos) && openTabRepos.length >= 1, 'getOpenTabRepos 应返回已打开标签仓库');
  assert.ok(
    await page.evaluate(() => window.gitLens.getOpenTabRepos().then(list => list.includes(currentRepo))),
    '标签仓库列表应包含当前仓库'
  );
  await page.evaluate(() => window.scrollTo(0, 250));
  const silentOk = await page.evaluate(() => runGlobalRefresh({ silent: true, withFetch: true }));
  assert.equal(silentOk, true, '静默全局刷新应成功');
  assert.equal(await page.evaluate(() => document.getElementById('globalRefreshBar')?.dataset.visible), '0', '静默刷新不得展示胶囊');
  assert.equal(await page.evaluate(() => document.querySelectorAll('#wtList .list-item').length), worktreeCount);
  assert.ok(await page.evaluate(() => window.scrollY >= 200), '静默刷新后滚动位置应保持');

  /* ---- 远端分支 Tab：静默刷新后清单行数与内容保持，不出现加载中/错误态 ---- */
  await page.evaluate(() => document.getElementById('tabRemote').click());
  await pollUntilAsync(async () => (await page.evaluate(() => document.querySelectorAll('#remoteBranchList .list-item').length)) > 0
    || (await page.evaluate(() => document.querySelectorAll('#localBranchList .list-item').length)) > 0, 15000);
  const branchRows = await page.evaluate(() => ({
    remote: document.querySelectorAll('#remoteBranchList .list-item').length,
    local: document.querySelectorAll('#localBranchList .list-item').length,
  }));
  assert.ok(branchRows.local > 0, '本地分支清单应有条目');
  // 远端 Tab 页面可能不足 400px 高，scrollTo 会被 clamp：记录实际可达滚动位再断言保持
  const remoteExpectedScroll = await page.evaluate(() => {
    window.scrollTo(0, 400);
    return window.scrollY;
  });
  const silentRemoteOk = await page.evaluate(() => runGlobalRefresh({ silent: true, withFetch: true }));
  assert.equal(silentRemoteOk, true);
  assert.deepEqual(await page.evaluate(() => ({
    remote: document.querySelectorAll('#remoteBranchList .list-item').length,
    local: document.querySelectorAll('#localBranchList .list-item').length,
  })), branchRows, '静默刷新后分支清单行数应保持');
  assert.ok(
    !(await page.evaluate(() => document.getElementById('remoteBranchList').textContent.includes('加载失败'))),
    '静默刷新不得把清单替换为错误态'
  );
  assert.equal(
    await page.evaluate(() => window.scrollY),
    remoteExpectedScroll,
    '远端 Tab 静默刷新后滚动位置应保持'
  );

  /* ---- 档位持久化：旧 localStorage 键沿用；reload 后启动首次刷新自动完成 ---- */
  await page.evaluate(() => localStorage.setItem('git_lens_remote_auto_fetch', '1m'));
  await page.reload();
  await pollUntilAsync(() => page.evaluate(() => document.querySelectorAll('#wtList .list-item').length > 0), 15000);
  assert.equal(
    await page.evaluate(() => document.getElementById('globalAutoRefreshSelect')?.value),
    '1m',
    '旧键档位应恢复到全局自动刷新下拉'
  );
  // reload 即重新启动页面：启动首次静默刷新（不依赖档位周期）应自动完成并更新时间戳
  await pollUntilAsync(async () => {
    const text = await page.evaluate(() => document.getElementById('autoRefreshMeta')?.textContent || '');
    return /^上次同步 \d{2}:\d{2}:\d{2}$/.test(text);
  }, 20000, { describe: '启动首次静默刷新应自动完成并更新时间戳' });

  /* ---- 菜单 ⌘R 软刷新通道：主进程触发页面内静默刷新，不走整页重载 ----
     模拟菜单动作的实际效果（accelerator → click → wc.send）：向应用页视图
     发送软刷新通道，页面应走 runGlobalRefresh 保留列表并更新时间戳 */
  await page.evaluate(() => {
    document.getElementById('autoRefreshMeta').textContent = '';
  });
  await app.evaluate(({ webContents }) => {
    for (const wc of webContents.getAllWebContents()) {
      if (!wc.isDestroyed() && wc.getURL().includes('repo=')) wc.send('git-lens:trigger-soft-refresh');
    }
  });
  await pollUntilAsync(
    async () => /上次同步 \d{2}:\d{2}:\d{2}$/.test(await page.evaluate(() => document.getElementById('autoRefreshMeta')?.textContent || '')),
    15000,
    { describe: '软刷新通道应触发一次静默全局刷新并更新时间戳' }
  );
  assert.equal(
    await page.evaluate(() => document.getElementById('globalRefreshBar')?.dataset.visible),
    '0',
    '软刷新完成后胶囊应收起'
  );
  assert.ok(
    await page.evaluate(() => document.querySelectorAll('#wtList .list-item').length > 0),
    '软刷新不得清空总览列表'
  );

  /* ---- Diff 页比对变化提示：未提交模式预取检测 → 提示条 → 点击应用预取 ----
     基线需先有一处未提交修改（干净工作区是空态无法比较卡片），再制造内容级
     变化（等行数改内容 + 新增文件），静默刷新应浮提示条而不自动重渲染 */
  const wt1Path = path.join(fixture.repos, '刷新验证-wt1');
  await fs.writeFile(path.join(wt1Path, 'src/feature.js'), 'const feature1 = 100;\n');
  await page.evaluate((wtPath) => viewUncommittedDiff(wtPath), wt1Path);
  await pollUntilAsync(() => page.evaluate(() => document.querySelectorAll('#diffResultsContainer .diff-file-card').length > 0), 15000);
  await fs.writeFile(path.join(wt1Path, 'src/feature.js'), 'const feature1 = 999;\n');
  await fs.writeFile(path.join(wt1Path, 'src/new-change.js'), 'const fresh = true;\n');
  await page.evaluate(() => runGlobalRefresh({ silent: true, withFetch: true }));
  await pollUntilAsync(() => page.evaluate(() => !!document.getElementById('diffStaleBanner')), 20000, { describe: '静默刷新应检测到未提交变化并浮出提示条' });
  assert.ok(
    !(await page.evaluate(() => Array.from(document.querySelectorAll('#diffResultsContainer .diff-file-title'), el => el.textContent).join('')).then(t => t.includes('new-change.js'))),
    '提示条出现时 diff 内容不应自动重渲染'
  );
  await page.evaluate(() => document.querySelector('#diffStaleBanner [data-action="diff-apply-stale"]').click());
  await pollUntilAsync(async () => (await page.evaluate(() => Array.from(document.querySelectorAll('#diffResultsContainer .diff-file-title'), el => el.textContent).join(''))).includes('new-change.js'), 10000, { describe: '点击提示条应应用预取差异并展示新文件' });
  assert.equal(await page.evaluate(() => document.getElementById('diffStaleBanner')), null, '应用预取后提示条应消失');

  /* ---- 档位全局同步：一个标签页修改档位，其他标签页下拉与存储实时跟随 ---- */
  await pollUntilAsync(() => pageMr.evaluate(() => !!document.getElementById('globalAutoRefreshSelect')), 15000);
  await page.evaluate(() => {
    const select = document.getElementById('globalAutoRefreshSelect');
    select.value = '5m';
    select.dispatchEvent(new Event('change'));
  });
  await pollUntilAsync(
    async () => (await pageMr.evaluate(() => document.getElementById('globalAutoRefreshSelect')?.value)) === '5m',
    5000,
    { describe: '另一标签页的自动刷新下拉应实时同步新档位' }
  );
  assert.equal(
    await pageMr.evaluate(() => localStorage.getItem('git_lens_remote_auto_fetch')),
    '5m',
    '共享存储中的档位应为新值'
  );
  // 改回 off 收尾（顺带验证反向同步），避免遗留定时器干扰退出协议
  await page.evaluate(() => {
    const select = document.getElementById('globalAutoRefreshSelect');
    select.value = 'off';
    select.dispatchEvent(new Event('change'));
  });
  await pollUntilAsync(
    async () => (await pageMr.evaluate(() => document.getElementById('globalAutoRefreshSelect')?.value)) === 'off',
    5000,
    { describe: '改回 off 后另一标签页应同步' }
  );

  assert.deepEqual(errors, [], '页面不应产生 console 错误');
  passed = true;
});
