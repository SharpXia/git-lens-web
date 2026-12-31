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
  const captureWorktree = async (branch, name) => {
    if (!artifactDir) return;
    // 从桌面渲染进程截取整条工作区，保留原始缩放和字体，便于核实锁和基准开关的实际位置。
    const bounds = await page.evaluate(branch => {
      const row = [...document.querySelectorAll('#wtList .list-item')].find(el => el.dataset.branch === branch);
      row.scrollIntoView({ block: 'nearest', behavior: 'instant' });
      const rect = row.getBoundingClientRect();
      return { x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
    }, branch);
    // 隐藏窗口滚动后，等待渲染进程提交新帧，避免原生截图仍读取滚动前的内容。
    await page.screenshot();
    const image = await app.evaluate(async ({ webContents }, area) => {
      const contents = webContents.getAllWebContents().find(view => view.getURL().startsWith('http:'));
      return (await contents.capturePage(area)).toDataURL();
    }, bounds);
    await fs.writeFile(path.join(artifactDir, name + '.png'), Buffer.from(image.split(',')[1], 'base64'));
  };
  const checkControls = async () => {
    const layout = await page.evaluate(() => {
      const center = el => {
        const rect = el.getBoundingClientRect();
        return rect.top + rect.height / 2;
      };
      const toggles = [...document.querySelectorAll('.base-switch')].filter(el => el.offsetWidth);
      const errors = toggles.flatMap(button => ['span', 'svg'].map(selector =>
        Math.abs(center(button) - center(button.querySelector(selector)))));
      const invalidSwitches = toggles.filter(button => {
        const row = button.closest('.list-item');
        const icon = button.querySelector('svg[aria-hidden="true"]')?.getBoundingClientRect();
        const on = row.dataset.isBase === 'true';
        return !button.matches('button[role="switch"]') || button.getAttribute('aria-checked') !== String(on)
          || button.textContent.trim() !== (on ? '基准分支' : '设为基准') || button.hasAttribute('aria-haspopup')
          || !button.getAttribute('aria-label')?.includes(row.dataset.branch)
          || icon?.width !== 12 || icon.height !== 12 || button.children.length !== 2
          || icon.right > button.querySelector('span').getBoundingClientRect().left;
      }).map(button => button.outerHTML);
      const roleLayout = toggles.filter(button => button.dataset.action === 'wt-base-toggle').map(button => {
        const row = button.closest('.list-item');
        const lock = row.querySelector('.wt-lock-btn');
        const branch = row.querySelector('.wt-branch');
        const rect = button.getBoundingClientRect();
        return {
          checked: button.getAttribute('aria-checked'), height: row.offsetHeight, tagsHeight: row.querySelector('.item-tags').offsetHeight,
          widthOffset: rect.width - lock.getBoundingClientRect().width,
          rightOffset: rect.right - lock.getBoundingClientRect().right,
          iconOffset: button.querySelector('svg').getBoundingClientRect().left - lock.querySelector('svg').getBoundingClientRect().left,
          styleDiff: ['height', 'borderRadius', 'borderWidth', 'padding', 'gap', 'fontSize', 'fontWeight']
            .filter(prop => getComputedStyle(button)[prop] !== getComputedStyle(lock)[prop]),
          centerOffset: center(button) - center(branch),
          overlap: rect.left < branch.getBoundingClientRect().right || rect.top < lock.getBoundingClientRect().bottom,
          cleanBase: row.dataset.isBase === 'true' && !row.querySelector('[data-action="wt-uncommitted-diff"]')
        };
      });
      const rows = [...document.querySelectorAll('.base-group .list-item')].filter(el => el.offsetWidth);
      const widths = new Set(rows.flatMap(row => [...row.querySelectorAll('.item-actions button')].map(el => el.offsetWidth)));
      const headerOffset = rows.map(row => Math.abs(center(row.querySelector('.item-header-row')) - center(row.querySelector('.item-actions button'))));
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const panelHeader = document.querySelector('#overviewGroupActions').closest('.panel-header');
      const create = rect('#createWorktreeBtn');
      const alignedActions = [...panelHeader.querySelectorAll('#overviewGroupActions button')].every(button => {
        const box = button.getBoundingClientRect();
        return box.top === create.top && box.height === create.height && box.right < create.left;
      });
      const paired = document.querySelector('.paired-groups') && innerWidth > 960;
      const groupOffsets = [];
      const branchOffsets = toggles.filter(button => button.dataset.action === 'br-base-toggle').map(button => {
        const row = button.closest('.list-item');
        const top = row.querySelector('.branch-occupancy') || row.querySelector('.item-header-row');
        return Math.max(Math.abs(top.getBoundingClientRect().right - button.getBoundingClientRect().right),
          Math.abs(center(button) - center(row.querySelector('.latest-commit'))));
      });
      if (paired) {
        const left = document.querySelectorAll('#wtList .base-group-heading');
        const right = document.querySelectorAll('#brList .base-group-heading');
        left.forEach((button, i) => groupOffsets.push(Math.abs(center(button) - center(right[i]))));
        for (const row of document.querySelectorAll('#wtList .paired-rows .list-item')) {
          const other = [...document.querySelectorAll('#brList .paired-rows .list-item')].find(b => b.dataset.branch === row.dataset.branch);
          groupOffsets.push(Math.abs(center(row) - center(other)));
        }
      }
      return {
        count: toggles.length, error: Math.max(...errors), headerOffset: Math.max(...headerOffset), roleLayout, invalidSwitches,
        groupOffset: Math.max(0, ...groupOffsets), groupLines: groupOffsets.length,
        branchOffset: Math.max(0, ...branchOffsets),
        headerOverlap: rect('.theme-switcher').right > rect('.header-path').left,
        alignedActions, headerOverflow: panelHeader.scrollWidth - panelHeader.clientWidth,
        fieldOffset: Math.abs(rect('#repoPickerWrapper').left - rect('#baseFilter').left),
        widths: widths.size, overflow: rows.filter(row => row.scrollWidth > row.clientWidth).map(row => row.dataset.branch)
      };
    });
    assert.ok(layout.count > 0);
    assert.deepEqual(layout.invalidSwitches, [], '基准按钮应左图右文，文案和读屏状态与实际身份一致');
    assert.equal(layout.error, 0, '基准按钮的文字和旗帜图标都应垂直居中');
    for (const role of layout.roleLayout) {
      assert.deepEqual(role.styleDiff, [], '锁和基准按钮共用尺寸、字重、边框和间距');
      assert.equal(role.widthOffset, 0, '锁和基准开关等宽');
      assert.equal(role.rightOffset, 0, '基准控件与上方的锁右边缘对齐');
      assert.equal(role.iconOffset, 0, '旗帜与上方的锁图标应在同一列');
      assert.equal(role.centerOffset, 0, '基准控件与分支名称垂直居中');
      assert.equal(role.overlap, false, '长分支名称不得遮挡基准控件或锁');
      if (role.cleanBase) assert.equal(role.tagsHeight, 0, '无修改的基准工作区不应多占一行');
    }
    assert.equal(layout.headerOffset, 0, '标题和首个操作按钮应共用水平中线');
    assert.equal(layout.groupOffset, 0, '两栏基准标题和一一对应的检出分支行需要对齐');
    assert.equal(layout.branchOffset, 0, '本地分支的基准按钮与已检出标记右对齐，和摘要共用一行');
    assert.equal(layout.headerOverlap, false, '路径不得遮挡主题开关');
    assert.ok(layout.alignedActions, '分组操作和创建工作区按钮应等高对齐');
    assert.equal(layout.headerOverflow, 0, '分组操作不能将工作区计数挤出标题栏');
    assert.equal(layout.fieldOffset, 0, '仓库和基准选择器左边缘应对齐');
    assert.equal(layout.widths, 1, '操作按钮必须等宽');
    assert.deepEqual(layout.overflow, [], '长分支名、路径和工具按钮不得撑开列表');
    return layout;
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
    window.confirm = msg => { window.lastConfirm = msg; return !window.cancelAction; };
  });
  const groups = (id = 'wtList') => page.evaluate(id => [...document.querySelectorAll(`#${id} .base-group`)]
    .map(group => [group.dataset.group, ...[...group.querySelectorAll('.list-item')].map(el => el.dataset.branch)]), id);
  assert.deepEqual(await groups(), [
    ['main', 'main'], ['release/dev', 'release/dev', 'task/A08'],
    ['release/stable', 'release/stable', 'task/sdk'], [':pending', 'task/unknown']
  ]);
  assert.deepEqual((await groups('brList')).map(group => group[0]), ['main', 'release/dev', 'release/stable', ':pending']);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#wtList .list-item[data-is-base="true"]')]
    .map(el => [el.dataset.branch, el.dataset.isBase, !!el.querySelector('[data-action="wt-remove"]')])),
  [['main', 'true', false], ['release/dev', 'true', false], ['release/stable', 'true', false]]);
  assert.ok(await page.evaluate(() => document.querySelector('#wtList [data-branch="task/unknown"] .base-pending').textContent.includes('待确认')));
  const metrics = () => page.evaluate(() => ['mTotalWt', 'mStaleWt', 'mTotalBr', 'mRedundantBr']
    .map(id => document.getElementById(id).textContent));
  assert.deepEqual(await metrics(), ['6', '1 / 0', '9', '2 / 0']);
  const initialLayout = await checkControls();
  assert.ok(initialLayout.groupLines >= 5);
  assert.equal(initialLayout.count, 4, '两条基准分支的两个入口都使用开关');
  assert.equal(initialLayout.roleLayout.length, 2);
  assert.ok(await page.evaluate(() => {
    const identity = document.querySelector('#wtList [data-branch="main"] .wt-identity');
    const badge = identity.querySelector('.item-header-row .badge');
    const edit = identity.querySelector('.wt-edit-btn');
    const branch = identity.querySelector('.wt-branch').getBoundingClientRect();
    const center = el => el.getBoundingClientRect().top + el.offsetHeight / 2;
    return badge?.textContent === '主基准' && badge.nextElementSibling === edit
      && center(badge) === center(edit) && branch.top >= badge.getBoundingClientRect().bottom
      && branch.width === identity.getBoundingClientRect().width;
  }), '没有锁标记时，主基准与编辑按钮在标题行居中对齐，分支名独占下一行');
  t.diagnostic('两个锁定工作区的基准控件布局 ' + JSON.stringify(initialLayout.roleLayout));
  await capture('三个版本基准');
  await captureWorktree('main', '主基准标题行');
  const expandAll = '#overviewGroupActions [data-expand="1"]';
  const collapseAll = '#overviewGroupActions [data-expand="0"]';
  const checkGroupState = async (expanded = null) => {
    const state = await page.evaluate(expanded => {
      const actions = document.getElementById('overviewGroupActions');
      const groups = [...document.querySelectorAll('#viewOverview .base-group')];
      const errors = [];
      for (const group of groups) {
        const open = expanded === null || expanded.includes(group.dataset.group);
        if (group.querySelector('.base-group-heading').getAttribute('aria-expanded') !== String(open)
          || Boolean(group.querySelector('.list-item').offsetWidth) !== open) {
          errors.push([group.parentElement.id, group.dataset.group]);
        }
      }
      return {
        visible: !!actions.offsetWidth, disabled: [...actions.querySelectorAll('button')].map(el => el.disabled), errors
      };
    }, expanded);
    assert.deepEqual(state.errors, [], '两栏中每个分组的箭头和条目都应符合预期');
    assert.ok(state.visible);
    assert.deepEqual(state.disabled, [expanded === null, expanded?.length === 0]);
  };
  await checkGroupState();
  await click(collapseAll);
  await checkGroupState([]);
  await page.evaluate(() => refreshRepoItems());
  await checkGroupState([]);
  await capture('收起全部');
  await click('#brList [data-group="release/dev"] .base-group-heading');
  await checkGroupState(['release/dev']);
  await click(expandAll);
  await checkGroupState();
  const devHeading = '#wtList [data-group="release/dev"] .base-group-heading';
  await click(devHeading);
  await page.evaluate(() => refreshRepoItems());
  assert.equal(await page.evaluate(sel => document.querySelector(sel).getAttribute('aria-expanded'), devHeading), 'false');
  assert.equal(await page.evaluate(() => document.querySelector('#brList [data-group="release/dev"] .base-group-heading').getAttribute('aria-expanded')), 'false');
  const search = value => page.evaluate(value => {
    const input = document.querySelector('#searchInput');
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
  await search('task/A08');
  assert.deepEqual(await groups(), [['release/dev', 'task/A08']]);
  assert.equal(await page.evaluate(() => document.getElementById('overviewGroupActions').offsetWidth), 0);
  assert.equal(await page.evaluate(sel => document.querySelector(sel).getAttribute('aria-expanded'), devHeading), 'true');
  assert.equal(await page.evaluate(() => document.querySelector('#wtCountBadge').textContent), '1 / 6 个');
  await search('找不到这个分支');
  assert.equal(await page.evaluate(() => document.getElementById('overviewGroupActions').offsetWidth), 0);
  await search('free/');
  assert.deepEqual(await groups(), []);
  const matchedBases = new Set((await groups('brList')).map(([key]) => key));
  await click(collapseAll);
  await checkGroupState([]);
  // 清空搜索后，刚恢复的工作区也要沿用右侧同一分组的收起状态。
  await search('');
  await checkGroupState((await groups()).map(([key]) => key).filter(key => !matchedBases.has(key)));
  await click(expandAll);
  await checkGroupState();
  await change('#baseFilter', 'release/stable');
  assert.equal(await page.evaluate(() => document.getElementById('overviewGroupActions').offsetWidth), 0);
  assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#wtList .list-item')].map(el => el.dataset.branch)),
    ['release/stable', 'task/sdk']);
  assert.equal(await page.evaluate(() => document.querySelectorAll('#brList .list-item').length), 3);
  assert.deepEqual(await metrics(), ['2', '0 / 0', '3', '1 / 0']);
  await capture('按稳定版筛选');
  await captureWorktree('release/stable', '基准开启');
  await click('#createWorktreeBtn');
  await wait(() => document.querySelector('#createWtStartPointSelect').value === 'branch:release/stable');
  await click('[data-action="close-create-worktree-modal"]');
  await click('#wtList [data-branch="task/sdk"] [data-action="wt-diff-vs-main"]');
  await wait(() => document.querySelector('#diffResultsContainer .diff-file-path')?.textContent.includes('sdk.txt'));
  assert.deepEqual(await page.evaluate(() => [document.querySelector('#diffBaseSelect').value, document.querySelector('#diffTargetSelect').value]),
    ['branch:release/stable', 'worktree:' + sdk]);
  assert.equal(await page.evaluate(() => document.querySelectorAll('#diffResultsContainer .diff-file-card').length), 1);
  await capture('稳定版工作区差异');
  // 最容易漏掉的是目录路径没变而实际目标分支已变，此时已打开的自动 Diff 也要同步。
  await git(sdk, 'switch', '-qc', 'task/change-target', 'release/dev');
  await page.evaluate(() => refreshRepoItems());
  assert.equal(await page.evaluate(() => document.querySelector('#diffResultsContainer').dataset.renderedBase), 'branch:release/dev');
  await git(sdk, 'switch', '-q', 'task/sdk');
  await git(repo, 'branch', '-D', '--', 'task/change-target');
  await page.evaluate(() => refreshRepoItems());
  assert.equal(await page.evaluate(() => document.querySelector('#diffResultsContainer').dataset.renderedBase), 'branch:release/stable');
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
  await wait(() => document.querySelector('#diffBaseSelect').value === 'branch:release/dev');
  await chooseRef('Base', '[Main]');
  await chooseRef('Target', 'task/sdk (');
  await page.evaluate(() => refreshRepoItems());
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

  // 模拟外部工具切换已锁定目录。新任务按改动排到开发版组内最前，稳定版只剩未检出的分支和它的派生项。
  const longName = 'task/maintenance-sdk-' + 'long-branch-name-'.repeat(6) + 'qa';
  const dirtyFile = path.join(stable, '尚未提交.txt');
  await git(stable, 'switch', '-qc', longName, 'release/dev');
  await fs.writeFile(dirtyFile, '用于检查改动优先级');
  await page.evaluate(() => refreshRepoItems());
  assert.deepEqual(await groups(), [
    ['main', 'main'], ['release/dev', 'release/dev', longName, 'task/A08'],
    ['release/stable', 'task/sdk'], [':pending', 'task/unknown']
  ]);
  const stableRow = '#brList [data-branch="release/stable"]';
  assert.equal(await page.evaluate(sel => document.querySelector(sel).dataset.isBase, stableRow), 'true');
  assert.equal(await page.evaluate(sel => !!document.querySelector(sel + ' [data-action="br-del"]'), stableRow), false);
  for (const width of [960, 961, 1024, 1280, 1728]) {
    await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setSize(w, 960), width);
    await wait(w => window.innerWidth === w, width);
    await checkControls();
    if (width === 1024 || width === 1728) await capture(`长分支与分组-${width}`);
  }
  await change('#baseFilter', 'release/stable');
  assert.deepEqual(await groups(), [['release/stable', 'task/sdk']]);
  await click('#wtList [data-branch="task/sdk"] [data-action="wt-diff-vs-main"]');
  await wait(() => document.querySelector('#diffResultsContainer .diff-file-path')?.textContent.includes('sdk.txt'));
  assert.equal(await page.evaluate(() => document.querySelector('#diffBaseSelect').value), 'branch:release/stable');
  await click('#tabOverview');
  await change('#baseFilter', '');
  await fs.unlink(dirtyFile);
  await git(stable, 'switch', '-q', 'release/stable');
  await git(repo, 'branch', '-D', '--', longName);
  await page.evaluate(() => refreshRepoItems());
  // 本地分支侧独立标记和取消基准，既不需要检出，也不能打开删除入口。
  const free = '#brList [data-branch="free/dev"]';
  await change(free + ' select', ':base');
  await wait(sel => document.querySelector(sel)?.dataset.isBase === 'true', free);
  assert.ok((await groups('brList')).some(row => row[0] === 'free/dev'));
  assert.equal(await page.evaluate(sel => !!document.querySelector(sel + ' [data-action="br-del"]'), free), false);
  await click(free + ' [data-action="br-base-toggle"]');
  await wait(sel => document.querySelector(sel)?.dataset.isBase === 'false', free);
  assert.ok(!(await groups('brList')).some(row => row[0] === 'free/dev'));

  // 同一分支的两个入口要同步改变，手选失效时不能悄悄改按主干清理。
  const choice = '#wtList [data-branch="task/unknown"] select';
  const lock = '#wtList [data-branch="release/dev"] [data-action="wt-lock-toggle"]';
  await change(choice, 'release/dev');
  await wait(() => document.querySelector('#brList [data-branch="task/unknown"] select')?.value === 'release/dev');
  assert.deepEqual(await groups(), [
    ['main', 'main'], ['release/dev', 'release/dev', 'task/A08', 'task/unknown'],
    ['release/stable', 'release/stable', 'task/sdk']
  ]);
  // 隔离实例默认跟随系统。切换到深色后复测同一条分支开、关时的布局。
  await click('#themeModeBtn');
  await click('#themeModeBtn');
  await wait(() => !!document.querySelector('#themeModeBtn [data-mode-icon="dark"].is-active'));
  await checkControls();
  await captureWorktree('release/dev', '深色基准开启');
  const toggle = '#wtList [data-branch="release/dev"] [data-action="wt-base-toggle"]';
  const branchToggle = '#brList [data-branch="release/dev"] [data-action="br-base-toggle"]';
  const switchState = checked => wait(({ selectors, checked }) => {
    return selectors.every(sel => document.querySelector(sel)?.getAttribute('aria-checked') === String(checked));
  }, { selectors: [toggle, branchToggle], checked });
  await page.evaluate(() => { window.cancelAction = true; });
  await click(toggle);
  await switchState(true);
  assert.match(await page.evaluate(() => window.lastConfirm), /release\/dev.*取消基准身份/);
  await page.evaluate(() => { window.cancelAction = false; });
  await page.evaluate(sel => document.querySelector(sel + ' svg').dispatchEvent(new MouseEvent('click', { bubbles: true })), toggle);
  await switchState(false);
  const switchedOff = await checkControls();
  assert.ok(switchedOff.roleLayout.some(role => role.checked === 'false'));
  await captureWorktree('release/dev', '深色基准关闭');
  assert.ok(await page.evaluate(sel => document.querySelector(sel).textContent.includes('已加锁'), lock));
  assert.ok(await page.evaluate(() => document.querySelector('#wtList [data-branch="task/unknown"] .base-pending') !== null));
  await click(branchToggle + ' span');
  await switchState(true);
  assert.equal(await page.evaluate(sel => document.querySelector(sel).value, choice), 'release/dev');
  // 通过 Electron 的键盘事件验证原生按钮操作和分组移动后的焦点，不直接调用处理函数。
  const pressSpace = () => app.evaluate(({ webContents }, prefix) => {
    const view = webContents.getAllWebContents().find(contents => contents.getURL().startsWith(prefix));
    view.focus();
    view.sendInputEvent({ type: 'keyDown', keyCode: 'Space' });
    view.sendInputEvent({ type: 'keyUp', keyCode: 'Space' });
  }, hub.appPrefix);
  await page.evaluate(sel => document.querySelector(sel).focus(), toggle);
  await pressSpace();
  await switchState(false);
  assert.equal(await page.evaluate(sel => document.querySelector(sel) === document.activeElement, toggle), true);
  await pressSpace();
  await switchState(true);
  assert.equal(await page.evaluate(sel => document.querySelector(sel) === document.activeElement, toggle), true);
  await click(lock);
  await wait(() => document.querySelector('#wtList [data-branch="release/dev"]')?.dataset.isBase === 'false');
  assert.equal(await page.evaluate(sel => document.querySelector(sel) === null, branchToggle), true);
  assert.ok(await page.evaluate(() => document.querySelector('#wtList [data-branch="task/unknown"] .base-pending') !== null));
  await click(lock);
  await wait(() => document.querySelector('#wtList [data-branch="release/dev"]')?.dataset.isBase === 'true');
  await switchState(true);
  assert.equal(await page.evaluate(sel => document.querySelector(sel).value, choice), 'release/dev');
  await change('#brList [data-branch="task/unknown"] select', '');
  await wait(sel => document.querySelector(sel).value === '', choice);
  assert.deepEqual((await groups()).at(-1), [':pending', 'task/unknown']);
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

  await git(repo, 'switch', '-qc', 'task/change-primary', 'release/dev');
  await change('#baseFilter', '');
  await page.evaluate(() => refreshRepoItems());
  assert.equal(await page.evaluate(() => {
    const action = document.querySelector('[data-action="wt-primary"]');
    return action?.textContent === '设为主基准' && !action.matches('[role="switch"]') && !action.querySelector('svg');
  }), true, '设为主基准是一次性操作，不能显示开关或下拉箭头');
});
