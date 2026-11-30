/**
 * Diff 上下文扩展预览（@@ 行行号位方向 icon 扩展）的渲染与交互测试。
 *
 * 覆盖：
 * - 结构化渲染：双行号 gutter、@@ 行行号位的向上扩展 icon、下方剩余提示条
 *   （向下 icon 与上方对称，同在行号位）；diff --git/index/---/+++ 文件头不渲染
 * - 单 hunk：向上从改动区域顶部倒序加载、向下顺序加载，@@ 范围随实际显示更新，
 *   @@ 行/提示条贴已显示区域边界，扩尽后按钮消失
 * - 多 hunk：每个代码变动块同时具备向上与向下扩展入口，中间剩余由下方
 *   提示条承载、下一块 @@ 行不重复行数提示
 * - 扩展行的行号（old/new 双列）与内容正确
 * - 文件收起后扩展状态重置
 * - 无 @@ 头的非标准 diff 回退纯文本渲染
 * - 行号结构下查找源码功能仍命中
 * 起真服务 + Playwright chromium 驱动真实页面，fixture 在 /tmp 自建。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

import { createGitLensServer } from '../src/git-lens-server.js';

const execFileAsync = promisify(execFile);
const staticRoot = fileURLToPath(new URL('../public/', import.meta.url));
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
 * fixture 仓库：
 * - big.txt：50 行单改动（第 25 行），U3 后单 hunk 覆盖 22..28，
 *   顶部 gap 1..21（21 行）、下方 gap 29..50（22 行）
 * - twin.txt：100 行双改动（第 20、80 行），hunk1 覆盖 17..23、hunk2 覆盖 77..83，
 *   顶部 gap 1..16（16 行）、中间 gap 24..76（53 行）、尾部 gap 84..100（17 行）
 */
async function createFixture(root) {
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo, { recursive: true });
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, 'config', 'core.quotepath', 'false');
  const big = Array.from({ length: 50 }, (_, i) => `line-${i + 1}`);
  await fs.writeFile(path.join(repo, 'big.txt'), big.join('\n') + '\n');
  const twin = Array.from({ length: 100 }, (_, i) => `twin-${i + 1}`);
  await fs.writeFile(path.join(repo, 'twin.txt'), twin.join('\n') + '\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-qm', '初始化');
  big[24] = 'CHANGED';
  await fs.writeFile(path.join(repo, 'big.txt'), big.join('\n') + '\n');
  twin[19] = 'TWIN-MODIFIED-1';
  twin[79] = 'TWIN-MODIFIED-2';
  await fs.writeFile(path.join(repo, 'twin.txt'), twin.join('\n') + '\n');
  return { repo };
}

async function renderSelfDiff(page, fixture) {
  await page.evaluate(async ({ repo }) => {
    const params = new URLSearchParams({
      path: repo, sourceType: 'worktree', source: repo, targetType: 'worktree', target: repo, mode: 'uncommitted',
    });
    const response = await fetch(`/api/diff-refs?${params}`);
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(`差异接口失败：${JSON.stringify(result)}`);
    currentRepo = repo;
    activeTab = 'diff';
    document.getElementById('viewOverview').style.display = 'none';
    document.getElementById('viewDiff').style.display = 'block';
    renderDiffView(result.diff);
    toggleAllDiffs(true);
  }, fixture);
}

/** 读取指定文件卡片内结构化行、扩展按钮、提示与 DOM 顺序的快照 */
async function readCardState(page, filePath) {
  return page.evaluate((filePath) => {
    const card = [...document.querySelectorAll('#diffResultsContainer .diff-file-card')]
      .find(element => element.querySelector('.diff-file-path')?.textContent === filePath);
    if (!card) throw new Error(`缺少 Diff 卡片：${filePath}`);
    const body = card.querySelector('.diff-file-body');
    const rows = [...body.querySelectorAll('.diff-line')].map(row => ({
      newLine: row.querySelector('.diff-line-no.new')?.textContent || '',
      oldLine: row.querySelector('.diff-line-no.old')?.textContent || '',
      text: row.querySelector('.diff-line-content')?.textContent || '',
    }));
    const buttons = [...body.querySelectorAll('.diff-expand-btn')].map(btn => ({
      dir: btn.dataset.dir,
      start: btn.dataset.start,
      icon: btn.innerHTML.includes('<svg'),
      disabled: btn.disabled,
    }));
    const hints = [...body.querySelectorAll('.diff-expand-hint')].map(el => el.textContent);
    // DOM 顺序序列：普通行记其新行号，扩展提示条记 'expand'，用于断言贴边位置
    const sequence = [...body.querySelector('code').children].map(el => (
      el.classList.contains('diff-expand-row') ? 'expand' : (el.querySelector('.diff-line-no.new')?.textContent || '')
    ));
    return { expanded: card.classList.contains('expanded'), rows, buttons, hints, sequence };
  }, filePath);
}

/** 提取 @@ 头的范围段（git 会附带函数上下文后缀，行尾还有剩余行数提示，断言只看范围段） */
function hunkHeaderOf(state) {
  const header = state.rows.find(row => row.text.startsWith('@@'));
  assert.ok(header, '应存在 @@ 头行');
  const match = header.text.match(/^@@ [^@]* @@/);
  assert.ok(match, '@@ 头应包含范围段');
  return match[0];
}

async function clickExpand(page, filePath, dir, start) {
  await page.evaluate(({ filePath, dir, start }) => {
    const card = [...document.querySelectorAll('#diffResultsContainer .diff-file-card')]
      .find(element => element.querySelector('.diff-file-path')?.textContent === filePath);
    const btn = [...card.querySelectorAll('.diff-expand-btn')]
      .find(el => el.dataset.dir === dir && el.dataset.start === String(start));
    if (!btn) throw new Error(`找不到 ${dir}@${start} 扩展按钮`);
    btn.click();
  }, { filePath, dir, start });
}

/** 等待指定文件卡片出现新行号对应的行（扩展内容上屏） */
async function waitForLine(page, filePath, lineNo) {
  await page.waitForFunction(({ filePath, lineNo }) => {
    const card = [...document.querySelectorAll('#diffResultsContainer .diff-file-card')]
      .find(element => element.querySelector('.diff-file-path')?.textContent === filePath);
    return [...(card?.querySelectorAll('.diff-line-no.new') || [])].some(el => el.textContent === String(lineNo));
  }, { filePath, lineNo });
}

async function launchFixturePage(t) {
  const root = await fs.realpath(await fs.mkdtemp('/tmp/git-lens-diff-expand-'));
  let instance;
  let browser;
  t.after(async () => {
    await browser?.close();
    await instance?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const fixture = await createFixture(root);
  instance = createGitLensServer({ configDir: path.join(root, 'config'), port: 0, staticRoot });
  const { port } = await instance.ready;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForLoadState('networkidle');
  await renderSelfDiff(page, fixture);
  return { fixture, page };
}

test('单 hunk 文件：双向扩展、@@ 范围更新、贴边位置与收起重置', { timeout: 120000 }, async (t) => {
  const { page } = await launchFixturePage(t);
  const FILE = 'big.txt';

  await t.test('初始渲染：行号 gutter、@@ 行行号位 icon 与下方提示条就位，文件头不渲染', async () => {
    // 等待 meta（总行数）探明后重渲染补出尾部提示条
    await page.waitForFunction(() => (
      document.querySelectorAll('#diffResultsContainer .diff-expand-btn').length >= 2
    ));
    const state = await readCardState(page, FILE);
    assert.equal(state.expanded, true);
    const row22 = state.rows.find(row => row.newLine === '22');
    assert.ok(row22, 'hunk 首个上下文行应带新文件行号 22');
    assert.equal(row22.text, ' line-22');
    assert.equal(row22.oldLine, '22', '上下文行应同时带旧文件行号');
    assert.equal(state.rows.some(row => row.text.startsWith('diff --git')), false,
      'diff --git 文件头不应渲染');
    assert.equal(state.rows.some(row => row.text.startsWith('index ')), false,
      'index 元信息行不应渲染');
    // 上方入口在 @@ 行行号位（up@22），下方入口在提示条行号位（down@28），均为方向 icon
    assert.deepEqual(state.buttons.map(btn => `${btn.dir}@${btn.start}`).sort(), ['down@28', 'up@22']);
    assert.ok(state.buttons.every(btn => btn.icon), '扩展按钮应使用方向 icon');
    assert.equal(state.hints.filter(hint => hint.includes('21')).length, 1, '@@ 行应提示上方未显示 21 行');
    assert.equal(state.hints.filter(hint => hint.includes('22')).length, 1, '提示条应提示下方未显示 22 行');
    assert.match(hunkHeaderOf(state), /^@@ -22,7 \+22,7 @@$/, '初始 @@ 范围保持 git 原始值');
  });

  await t.test('向上扩展：从改动区域顶部倒序加载 20 行，@@ 行移动到扩展内容最上面', async () => {
    await clickExpand(page, FILE, 'up', '22');
    await waitForLine(page, FILE, 21);
    let state = await readCardState(page, FILE);
    const line21 = state.rows.find(row => row.newLine === '21');
    assert.ok(line21, '向上扩展后第 21 行应出现（紧贴改动区域顶部）');
    assert.equal(line21.text, ' line-21');
    assert.equal(line21.oldLine, '21', '未变更行的新旧行号应一致');
    assert.match(hunkHeaderOf(state), /^@@ -2,27 \+2,27 @@$/, '@@ 范围应更新为实际显示范围');
    // @@ 行（带 ＋）应移动到本次扩展内容的最上面行位置：先于第 21 行出现
    const hunkIdx = state.rows.findIndex(row => row.text.startsWith('@@'));
    const line21Idx = state.rows.findIndex(row => row.newLine === '21');
    assert.ok(hunkIdx < line21Idx, '@@ 行应位于扩展后内容的最上面行位置');
    const line22Idx = state.rows.findIndex(row => row.newLine === '22');
    assert.ok(line21Idx < line22Idx, '扩展行应在 @@ 行与 hunk 原始内容之间按行号排列');
    // 剩余 gap [1,1]：上方 icon 移动到新的显示顶部 2（下方提示条不受影响）
    assert.deepEqual(state.buttons.filter(btn => btn.dir === 'up').map(btn => btn.start), ['2']);
    assert.equal(state.hints.filter(hint => hint.includes('1 行')).length, 1, '剩余 1 行应提示');

    await clickExpand(page, FILE, 'up', '2');
    await waitForLine(page, FILE, 1);
    state = await readCardState(page, FILE);
    const line1 = state.rows.find(row => row.newLine === '1');
    assert.ok(line1 && line1.text === ' line-1', '顶部 gap 耗尽后第 1 行应已显示');
    assert.equal(state.rows.filter(row => row.newLine && Number(row.newLine) <= 21).length, 21,
      '顶部 1..21 行应全部显示');
    assert.match(hunkHeaderOf(state), /^@@ -1,28 \+1,28 @@$/, '顶部扩尽后 @@ 范围应覆盖到文件头');
    assert.equal(state.buttons.filter(btn => btn.dir === 'up').length, 0, '顶部耗尽后 @@ 行 icon 应消失');
    assert.equal(state.hints.filter(hint => hint.includes('21')).length, 0, '上方剩余提示应消失');
  });

  await t.test('向下扩展：从改动区域底部顺序加载，提示条贴新内容最后一行之下', async () => {
    await clickExpand(page, FILE, 'down', '28');
    await waitForLine(page, FILE, 48);
    let state = await readCardState(page, FILE);
    assert.equal(state.rows.find(row => row.newLine === '29')?.text, ' line-29');
    assert.equal(state.rows.find(row => row.newLine === '48')?.text, ' line-48');
    // 剩余 gap [49,50]：向下 icon 移动到新的显示底部 48
    assert.deepEqual(state.buttons.filter(btn => btn.dir === 'down').map(btn => btn.start), ['48']);
    assert.match(hunkHeaderOf(state), /^@@ -1,48 \+1,48 @@$/, '下方扩展同样计入 @@ 范围（顶部已扩尽到行 1）');
    // 提示条应贴在本次新加载内容的最下面一行（48）之下
    const seq = state.sequence;
    assert.ok(seq.indexOf('48') < seq.indexOf('expand'), '提示条应位于新加载内容的最下面行之后');
    await clickExpand(page, FILE, 'down', '48');
    await waitForLine(page, FILE, 50);
    state = await readCardState(page, FILE);
    assert.equal(state.rows.find(row => row.newLine === '50')?.text, ' line-50');
    assert.equal(state.buttons.length, 0, '文件行全部显示后所有扩展按钮应消失');
    assert.equal(state.hints.length, 0);
    assert.match(hunkHeaderOf(state), /^@@ -1,50 \+1,50 @@$/, '全部显示后 @@ 范围覆盖整个文件');
  });

  await t.test('文件收起后扩展状态重置：重新展开回到初始 hunk 视图', async () => {
    await page.evaluate(() => toggleAllDiffs(false));
    await page.evaluate(() => toggleAllDiffs(true));
    const state = await readCardState(page, FILE);
    assert.equal(state.rows.filter(row => row.newLine && Number(row.newLine) < 22).length, 0,
      '重置后顶部扩展行不应再展示');
    assert.equal(state.rows.filter(row => row.newLine && Number(row.newLine) > 28).length, 0,
      '重置后尾部扩展行不应再展示');
    assert.deepEqual(state.buttons.map(btn => `${btn.dir}@${btn.start}`).sort(), ['down@28', 'up@22'],
      '重置后扩展入口恢复初始状态');
    assert.match(hunkHeaderOf(state), /^@@ -22,7 \+22,7 @@$/, '重置后 @@ 范围恢复 git 原始值');
  });

  await t.test('非标准 diff（无 @@ 头）回退纯文本渲染', async () => {
    const fallback = await page.evaluate(() => {
      const file = { filePath: 'legacy.txt', diffChunk: 'hello\nworld', isImage: false, isBinary: false, added: 2, deleted: 0 };
      const card = document.createElement('div');
      card.id = 'fallbackCard';
      document.body.appendChild(card);
      card.innerHTML = renderDiffFileCard(file, { bodyHtml: renderFileBodyContent(file, 'HEAD', 'HEAD', '/', null, 'diffview::x::legacy.txt') });
      const body = card.querySelector('.diff-file-body');
      return {
        hasGutter: !!body.querySelector('.diff-line-no'),
        hasExpand: !!body.querySelector('.diff-expand-btn'),
        lineCount: body.querySelectorAll('.diff-line.line-add, .diff-line.line-del').length,
      };
    });
    assert.equal(fallback.hasGutter, false, '回退渲染不应有行号');
    assert.equal(fallback.hasExpand, false, '回退渲染不应有扩展按钮');
    assert.equal(fallback.lineCount, 0, '无 @@ 内容按普通行渲染');
  });

  await t.test('查找源码在新行结构下仍命中 hunk 内容', async () => {
    await page.evaluate(() => {
      openDiffFind();
      const input = document.getElementById('diffFindInput');
      input.value = 'CHANGED';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const count = await page.evaluate(() => diffFindState.matches.length);
    assert.equal(count, 1, '查找应命中 CHANGED 行（行号 gutter 不参与匹配）');
  });
});

test('多 hunk 文件：每个改动块同时具备向上与向下扩展入口', { timeout: 120000 }, async (t) => {
  const { page } = await launchFixturePage(t);
  const FILE = 'twin.txt';
  // hunk1 覆盖 17..23、hunk2 覆盖 77..83；中间 gap 24..76（53 行）

  await t.test('初始渲染：两块各有上下扩展入口，中间剩余由提示条承载', async () => {
    await page.waitForFunction(() => (
      [...document.querySelectorAll('.diff-file-card')]
        .find(el => el.querySelector('.diff-file-path')?.textContent === 'twin.txt')
        ?.querySelectorAll('.diff-expand-btn').length >= 4
    ));
    const state = await readCardState(page, FILE);
    assert.deepEqual(
      state.buttons.map(btn => `${btn.dir}@${btn.start}`).sort(),
      ['down@23', 'down@83', 'up@17', 'up@77'],
      '两个改动块应各有向上与向下扩展入口'
    );
    assert.equal(state.hints.filter(hint => hint.includes('16')).length, 1, '顶部 gap 提示 16 行');
    assert.equal(state.hints.filter(hint => hint.includes('53')).length, 1, '中间 gap 提示 53 行');
    assert.equal(state.hints.filter(hint => hint.includes('17')).length, 1, '尾部 gap 提示 17 行');
    assert.equal(state.hints.length, 3, '中间剩余只由下方提示条承载，hunk2 @@ 行不重复提示');
    const headers = state.rows.filter(row => row.text.startsWith('@@'));
    assert.equal(headers.length, 2, '两个改动块各有 @@ 头行');
    assert.match(headers[0].text.match(/^@@ [^@]* @@/)[0], /^@@ -17,7 \+17,7 @@$/);
    assert.match(headers[1].text.match(/^@@ [^@]* @@/)[0], /^@@ -77,7 \+77,7 @@$/);
  });

  await t.test('hunk2 向上扩展：从其改动区域顶部倒序加载，@@ 范围更新', async () => {
    await clickExpand(page, FILE, 'up', '77');
    await waitForLine(page, FILE, 76);
    const state = await readCardState(page, FILE);
    assert.equal(state.rows.find(row => row.newLine === '76')?.text, ' twin-76');
    assert.equal(state.rows.find(row => row.newLine === '57')?.text, ' twin-57', '应一次性扩展 20 行（57..76）');
    const headers = state.rows.filter(row => row.text.startsWith('@@'));
    assert.match(headers[1].text.match(/^@@ [^@]* @@/)[0], /^@@ -57,27 \+57,27 @@$/, 'hunk2 @@ 范围应更新（20 行扩展 + 7 行 hunk）');
    // hunk2 上方入口移动到新的显示顶部 57；中间提示条剩余 53-20=33 行
    assert.deepEqual(state.buttons.filter(btn => btn.dir === 'up').map(btn => btn.start).sort(), ['17', '57']);
    assert.equal(state.hints.filter(hint => hint.includes('33')).length, 1, '中间剩余应更新为 33 行');
    // @@2 应位于本次扩展内容（76 行）之上
    const hunk2Idx = state.rows.findIndex(row => row.text.startsWith('@@ -57'));
    const line76Idx = state.rows.findIndex(row => row.newLine === '76');
    assert.ok(hunk2Idx >= 0 && hunk2Idx < line76Idx, 'hunk2 @@ 行应位于其扩展内容的最上面行位置');
  });
});
