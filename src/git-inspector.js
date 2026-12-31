import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import fs from 'node:fs/promises';
import { canUseAsBase, createBaseResolver } from './worktree-bases.js';
import { rememberBaseBranches } from './base-branch-store.js';

const exec = promisify(execFile);

// git 可执行文件路径。解析优先级：configureGitPath 显式传入 > GIT_LENS_GIT_PATH 环境变量 > 'git'。
// 桌面版安装包不自带 Git，macOS 图形应用的 PATH 可能找不到命令行 git，
// 因此允许服务工厂把解析到的绝对路径注入进来，默认行为保持与原来一致。
let gitExecutable = process.env.GIT_LENS_GIT_PATH || 'git';

/**
 * 配置本模块全部 git 调用使用的可执行文件路径。
 * @param {string} [gitPath] - git 可执行文件路径；为空时保持当前配置不变
 * @returns {string} 配置后的实际路径（供诊断接口展示）
 */
export function configureGitPath(gitPath) {
  if (typeof gitPath === 'string' && gitPath.trim() !== '') {
    gitExecutable = gitPath;
  }
  return gitExecutable;
}

/**
 * 读取当前生效的 git 可执行文件路径。
 * @returns {string}
 */
export function getGitPath() {
  return gitExecutable;
}

/**
 * 探测当前生效的 git 可执行文件并读取版本，供 GET /api/diagnostics 使用（契约 §7）。
 * 探测走模块解析链得到的最终路径（configureGitPath 显式传入 > GIT_LENS_GIT_PATH > 'git'），
 * 与业务 git 调用完全同源——诊断结论即真实运行时依赖。
 * 任何失败形态（ENOENT、权限不足、非零退出、超时）一律降级为 found:false，
 * 绝不抛错，保证诊断接口本身可用（ok 恒为 true）。
 * @param {number} [timeoutMs=5000] - git --version 的超时毫秒数，超时按未找到处理
 * @returns {Promise<{found: boolean, path: string|null, version: string|null}>}
 */
export async function getGitDiagnostics(timeoutMs = 5000) {
  try {
    const { stdout } = await exec(gitExecutable, ['--version'], { timeout: timeoutMs, maxBuffer: 1024 * 1024 });
    // "git version 2.50.1 (Apple Git-155)" → "2.50.1 (Apple Git-155)"；异常输出保留原文不硬解
    const version = String(stdout).trim().replace(/^git version\s*/i, '') || null;
    return { found: true, path: gitExecutable, version };
  } catch {
    return { found: false, path: null, version: null };
  }
}

/**
 * 执行 Git 命令并读取文本输出。
 * @param {string} cwd - Git 命令的工作目录
 * @param {string[]} args - Git 参数
 * @param {string} [input] - 提供给需要读取标准输入的 Git 命令的内容
 * @returns {Promise<string>} 去除首尾空白的标准输出
 */
async function runGit(cwd, args, input) {
  try {
    const command = exec(gitExecutable, args, { cwd, maxBuffer: 20 * 1024 * 1024 });
    if (input !== undefined) command.child.stdin.end(input);
    const { stdout } = await command;
    return stdout.trim();
  } catch (err) {
    throw new Error(`Git error in ${cwd}: ${err.message}`);
  }
}

/**
 * 执行 git 命令辅助函数 (返回二进制 Buffer)
 */
function runGitRaw(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile(gitExecutable, args, { cwd, encoding: 'buffer', maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr.toString() || err.message));
      resolve(stdout);
    });
  });
}

/**
 * 执行 Git 命令并保留退出状态，适合检查“有冲突”这类预期失败结果。
 */
function runGitResult(cwd, args) {
  return new Promise((resolve) => {
    execFile(gitExecutable, args, { cwd, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err?.code ?? 0,
        stdout: stdout || '',
        stderr: stderr || ''
      });
    });
  });
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif']);

export function isImageFile(filePath) {
  if (!filePath) return false;
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

const MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif'
};

export function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

/**
 * 校验路径已归一到 base 目录内（base 自身放行，供目录流式场景使用）。
 * @param {string} targetPath - realpath 归一后的待检路径
 * @param {string} baseReal - realpath 归一后的基座目录
 * @returns {boolean} 位于 base 内（含 base 自身）时返回 true
 */
function isPathInsideBase(targetPath, baseReal) {
  return targetPath === baseReal || targetPath.startsWith(baseReal + path.sep);
}

/**
 * 获取 Git 提交或工作区中的文件二进制 Buffer
 */
export async function getFileContentBuffer(repoPath, revision, filePath, worktreePath = null) {
  // 如果指定了 worktreePath 且 revision 是 'WORKTREE'，直接从磁盘读取工作区最新文件。
  // DEF-001（P1，越界任意文件读取）：此分支曾用 path.resolve(worktreePath, filePath)
  // 直接读盘，`../../etc/passwd` 这类相对路径与绝对路径都能越出 Worktree。
  // 现在做两道包含性校验，均以 realpath 归一后的 Worktree 为基座：
  // 1) 粗筛——用归一基座重解 filePath 后必须在基座内，拒绝 `../` 回溯与绝对路径注入；
  // 2) 符号链接防逃逸——目标存在时对其实际路径 realpath 归一再比对，
  //    拒绝指向 Worktree 之外的链接（readFile 会跟随链接读到外部内容）。
  if (revision === 'WORKTREE' && worktreePath) {
    const baseReal = await toRealPathSafe(worktreePath);
    const candidate = path.resolve(baseReal, filePath);
    if (!isPathInsideBase(candidate, baseReal)) {
      throw Object.assign(new Error('filePath 解析后越出 Worktree 边界，拒绝读取'), { statusCode: 400 });
    }
    let realFull;
    try {
      realFull = await fs.realpath(candidate);
    } catch {
      // 目标不存在：保持既有“读取失败返回 null → 404”的行为
      return null;
    }
    if (!isPathInsideBase(realFull, baseReal)) {
      throw Object.assign(new Error('filePath 经符号链接指向 Worktree 之外的路径，拒绝读取'), { statusCode: 400 });
    }
    try {
      return await fs.readFile(realFull);
    } catch {
      return null;
    }
  }

  // 否则通过 git show 从对应版本获取；git 自身拒绝越界的相对/绝对路径引用，
  // show 失败时返回 null（由路由返回 404），无需额外越界校验
  try {
    const targetCwd = worktreePath || repoPath;
    const buf = await runGitRaw(targetCwd, ['show', `${revision}:${filePath}`]);
    return buf;
  } catch {
    return null;
  }
}

/** 按行读取的文件大小上限：本地审查场景下防止超大文件整段载入内存/网络 */
const FILE_LINES_MAX_BYTES = 5 * 1024 * 1024;

/**
 * 按行范围读取指定版本或工作区的文本文件内容（供 Diff 上下文扩展预览使用）。
 * 复用 getFileContentBuffer 的越界/符号链接防护；二进制与超大文件抛带
 * statusCode 的中文错误，前端据此降级为不展示扩展按钮。
 * @param {string} repoPath - 仓库根目录（revision=WORKTREE 时可省）
 * @param {string} revision - git 版本（HEAD/SHA/分支名），'WORKTREE' 表示读工作区磁盘
 * @param {string} filePath - 仓库内相对路径
 * @param {object} [options]
 * @param {number} [options.start=1] - 起始行号（1-based，闭区间）
 * @param {number} [options.count] - 返回行数；缺省表示仅查询总行数（meta 模式，lines 为空）
 * @param {string|null} [options.worktreePath=null] - revision=WORKTREE 时的读盘根目录
 * @returns {Promise<{totalLines: number, start: number, end: number, lines: string[]}>}
 */
export async function getFileLines(repoPath, revision, filePath, options = {}) {
  const { start = 1, count, worktreePath = null } = options;
  if (!Number.isInteger(start) || start < 1) {
    throw Object.assign(new Error('start 参数不合法，应为正整数行号'), { statusCode: 400 });
  }
  if (count !== undefined && (!Number.isInteger(count) || count < 1)) {
    throw Object.assign(new Error('count 参数不合法，应为正整数'), { statusCode: 400 });
  }
  const buffer = await getFileContentBuffer(repoPath, revision, filePath, worktreePath);
  if (!buffer) {
    throw Object.assign(new Error('文件在指定版本中不存在'), { statusCode: 404 });
  }
  if (buffer.length > FILE_LINES_MAX_BYTES) {
    throw Object.assign(new Error('文件过大，不支持按行扩展预览'), { statusCode: 413 });
  }
  const content = buffer.toString('utf8');
  // 含 NUL 字节视为二进制内容，拒绝按行展示
  if (content.includes('\0')) {
    throw Object.assign(new Error('二进制文件不支持按行扩展预览'), { statusCode: 415 });
  }
  const allLines = content.split('\n');
  // 结尾换行符产生的尾部空串不是真实行
  if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop();
  const totalLines = allLines.length;
  if (count === undefined) {
    return { totalLines, start: 0, end: 0, lines: [] };
  }
  // slice 越界安全：start 超过总行数时得到空数组
  const lines = allLines.slice(start - 1, start - 1 + count)
    // 容错 CRLF：行内容不携带残留的回车符
    .map(line => (line.endsWith('\r') ? line.slice(0, -1) : line));
  return { totalLines, start, end: start - 1 + lines.length, lines };
}

/**
 * 检查路径是否是有效的 Git 仓库
 */
export async function isGitRepo(targetPath) {
  try {
    const gitDir = path.join(targetPath, '.git');
    const stat = await fs.stat(gitDir);
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
}

/**
 * 检查本地引用，避免其它工作区检出的分支在 git branch 输出里带有加号前缀。
 * @param {string} repoPath - 仓库路径
 * @param {string} branchName - 完整本地分支名
 * @returns {Promise<boolean>} 分支是否存在
 */
export async function checkBranchExists(repoPath, branchName) {
  return (await runGitResult(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`])).ok;
}

/**
 * 检查指定工作区是否仍登记在仓库中。
 * @param {string} repoPath - 仓库路径
 * @param {string} worktreePath - 工作区目录
 * @returns {Promise<boolean>} 是否仍有登记
 */
export async function checkWorktreeExists(repoPath, worktreePath) {
  const worktrees = await readWorktreeList(repoPath);
  const paths = await Promise.all(worktrees.map(wt => toRealPathSafe(wt.path)));
  return paths.includes(await toRealPathSafe(worktreePath));
}

/**
 * 只读取登记信息，供基准推断、路径校验和显式 Diff 使用，避免反复扫描所有工作区。
 * @param {string} repoPath - 仓库中的任意工作区路径
 * @returns {Promise<Array<object>>} 按 Git 原顺序排列的工作区
 */
export async function readWorktreeList(repoPath) {
  // -z 保留路径中的空白与换行，也避免锁理由被 Git 转成带转义的字符串。
  const output = await runGit(repoPath, ['worktree', 'list', '--porcelain', '-z']);
  const worktrees = [];
  let current;
  for (const line of output.split('\0')) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice(9), isMain: worktrees.length === 0, isLocked: false };
      worktrees.push(current);
    } else if (line.startsWith('HEAD ')) {
      current.head = line.slice(5);
    } else if (line.startsWith('branch ')) {
      current.branch = line.slice(7).replace(/^refs\/heads\//, '');
    } else if (line === 'bare') {
      current.bare = true;
    } else if (line.startsWith('locked')) {
      current.isLocked = true;
    } else if (line.startsWith('prunable')) {
      current.isPrunable = true;
    }
  }
  await Promise.all(worktrees.map(async wt => {
    const stat = await fs.stat(wt.path).catch(() => null);
    wt.existsOnDisk = stat?.isDirectory() ?? false;
    if (wt.existsOnDisk) wt.mtime = stat.mtime;
  }));
  return worktrees;
}

/** 配置仅在用户手动修改时写入。Git 删除、重命名分支时会一起维护该配置段。 */
async function readBaseSettings(repoPath) {
  const config = await runGitResult(repoPath, ['config', '--local', '-z', '--get-regexp', '^branch\\..*\\.gitlens(base|useasbase)$']);
  if (!config.ok && config.code !== 1) throw new Error('无法读取分支的本地比较基准配置');
  const overrides = new Map();
  const disabled = new Set();
  const pinned = new Set();
  for (const record of config.stdout.split('\0')) {
    const split = record.indexOf('\n');
    if (split < 0) continue;
    const key = record.slice(0, split);
    const value = record.slice(split + 1);
    const branch = key.slice('branch.'.length, key.lastIndexOf('.'));
    if (key.endsWith('.gitlensbase')) overrides.set(branch, value);
    else if (value === 'false') disabled.add(branch);
    else if (value === 'true') pinned.add(branch);
  }
  return { overrides, disabled, pinned };
}

async function writeBaseSetting(repoPath, key, value) {
  const args = value ? ['--replace-all', key, value] : ['--unset-all', key];
  const write = await runGitResult(repoPath, ['config', '--local', ...args]);
  if (!write.ok && (value || write.code !== 5)) {
    throw Object.assign(new Error(`无法保存本地比较基准：${write.stderr.trim()}`), { statusCode: 409 });
  }
}

/**
 * 同一轮检查内共用工作区、基准和比较结果。新一轮重新读锁、分支和配置，
 * 以免用户在其它工具中切换版本后沿用旧结论。
 * @param {string} repoPath - 仓库中的任意工作区路径
 * @returns {Promise<object>} 当前登记信息、主分支、基准解析和比较方法
 */
export async function getComparisonContext(repoPath) {
  const [worktrees, { overrides, disabled, pinned }, refs] = await Promise.all([
    readWorktreeList(repoPath), readBaseSettings(repoPath),
    runGit(repoPath, ['for-each-ref', '--format=%(refname:strip=2)%00%(objectname)', 'refs/heads/'])
  ]);
  const heads = new Map(refs.split('\n').filter(Boolean).map(line => line.split('\0')));
  // 首次打开游离的主目录时也要记下已确认的本地默认分支，否则下次检出的任务会被当成主基准。
  const initial = worktrees[0].branch || await detectMainBranch(repoPath, worktrees);
  const registration = await rememberBaseBranches(worktrees, { defaultBranch: heads.has(initial) ? initial : null });
  // 原主基准被外部删除后，保留缺失状态，避免将主目录此刻检出的任务擅自提升为主基准。
  const mainBranch = registration.primary || initial;
  const defaultHead = heads.get(mainBranch) || null;
  const locks = new Map(registration.locks.map(lock => [lock.path, lock.branch]));
  const holders = new Map(worktrees.filter(wt => wt.branch).map(wt => [wt.branch, wt]));
  const automatic = new Set(locks.values());
  const bases = [];
  const missing = [];
  // 基准是 refs/heads 下的分支。原目录换分支、游离或在其它目录重新检出都不迁移身份。
  const names = new Set([mainBranch, registration.primary, ...automatic, ...pinned]);
  for (const branch of names) {
    if (!branch || (branch !== mainBranch && disabled.has(branch))) continue;
    const holder = holders.get(branch);
    const head = heads.get(branch);
    const available = holder?.existsOnDisk && !holder.isPrunable && !holder.bare;
    const base = { branch, head, path: available ? holder.path : null };
    if (!head || (holder && !available && !pinned.has(branch))) missing.push(base);
    else bases.push(base);
  }
  for (const wt of worktrees) {
    wt.lockBaseBranch = locks.get(wt.path) || null;
    wt.baseDisabled = disabled.has(wt.branch);
    wt.canToggleBase = !wt.isMain && wt.branch !== mainBranch && canUseAsBase(wt);
  }
  const resolver = createBaseResolver({ bases, missing, mainBranch, defaultHead, overrides, git: args => runGit(repoPath, args) });
  const comparisons = new Map();
  const historyCache = new Map();
  function compare(baseBranch, ref) {
    const key = `${baseBranch}\0${ref}`;
    if (!comparisons.has(key)) {
      comparisons.set(key, getUnifiedRefComparison(repoPath, baseBranch, ref, { includeHistorical: true, historyCache }));
    }
    return comparisons.get(key);
  }
  return { ...resolver, worktrees, mainBranch, compare, automatic };
}

/**
 * 为本地分支指定比较基准，空串恢复自动识别。只允许当前有效基准，防止旧页面
 * 在解锁或换分支后写入一个已失效的选择。
 * @param {{repoPath: string, branch: string, baseBranch: string}} params - 仓库、目标分支和基准
 * @returns {Promise<object>} 更新成功的分支与选择
 */
export async function setBranchBase({ repoPath, branch, baseBranch }) {
  if (typeof repoPath !== 'string' || !path.isAbsolute(repoPath) || !(await isGitRepo(repoPath))
    || typeof branch !== 'string' || !branch || typeof baseBranch !== 'string' || /[\0\r\n]/.test(branch)) {
    throw Object.assign(new Error('仓库路径或分支参数无效'), { statusCode: 400 });
  }
  const { bases, mainBranch } = await getComparisonContext(repoPath);
  if (!(await runGitResult(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok) {
    throw Object.assign(new Error('指定的本地分支不存在'), { statusCode: 404 });
  }
  if (branch === mainBranch || bases.some(wt => wt.branch === branch)) {
    throw Object.assign(new Error('基准分支无需另设比较对象'), { statusCode: 409 });
  }
  if (baseBranch && !bases.some(wt => wt.branch === baseBranch)) {
    throw Object.assign(new Error('所选基准已不可用，请刷新仓库状态'), { statusCode: 409 });
  }
  await writeBaseSetting(repoPath, `branch.${branch}.gitLensBase`, baseBranch);
  return { ok: true, branch, baseBranch };
}

/**
 * 锁定既能用于长期版本，也能单纯防止误删。切换基准身份不会修改 Git 锁及锁理由。
 * @param {{repoPath: string, worktreePath: string, branch: string, enabled: boolean}} params - 当前绑定与期望身份
 * @returns {Promise<object>} 已保存的基准身份
 */
export async function setWorktreeBase({ repoPath, worktreePath, branch, enabled }) {
  if (typeof repoPath !== 'string' || !path.isAbsolute(repoPath) || !(await isGitRepo(repoPath))
    || typeof worktreePath !== 'string' || !path.isAbsolute(worktreePath)
    || typeof branch !== 'string' || !branch || typeof enabled !== 'boolean') {
    throw Object.assign(new Error('工作区或基准参数无效'), { statusCode: 400 });
  }
  const target = await toRealPathSafe(worktreePath);
  const { worktrees, automatic } = await getComparisonContext(repoPath);
  const wt = worktrees.find(item => item.branch === branch);
  if (!wt?.canToggleBase || await toRealPathSafe(wt.path) !== target) {
    throw Object.assign(new Error('只能切换仍处于锁定状态且绑定该分支的附加工作区'), { statusCode: 409 });
  }
  await writeBaseSetting(repoPath, `branch.${branch}.gitLensUseAsBase`, enabled ? (automatic.has(branch) ? '' : 'true') : 'false');
  return { ok: true, branch, enabled };
}

/**
 * 主基准只能由用户明确切换。其它本地分支可脱离工作区单独设为基准，也可取消。
 * @param {{repoPath:string, branch:string, role:string}} params - 仓库、分支和目标身份
 * @returns {Promise<object>} 已确认的分支与新身份
 */
export async function setBranchRole({ repoPath, branch, role }) {
  if (typeof repoPath !== 'string' || !path.isAbsolute(repoPath) || !(await isGitRepo(repoPath))
    || typeof branch !== 'string' || !branch || /[\0\r\n]/.test(branch) || !['primary', 'base', 'regular'].includes(role)) {
    throw Object.assign(new Error('仓库、分支或身份参数无效'), { statusCode: 400 });
  }
  const { mainBranch, worktrees, automatic } = await getComparisonContext(repoPath);
  if (!(await runGitResult(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok) {
    throw Object.assign(new Error('指定的本地分支不存在'), { statusCode: 404 });
  }
  if (role === 'primary') {
    if (worktrees[0].branch !== branch) {
      throw Object.assign(new Error('主工作区的检出分支已变化，请刷新后再试'), { statusCode: 409 });
    }
    await rememberBaseBranches(worktrees, { primary: branch });
  } else {
    if (branch === mainBranch) throw Object.assign(new Error('请先选择另一条主基准分支'), { statusCode: 409 });
    const value = role === 'base' ? 'true' : automatic.has(branch) ? 'false' : '';
    await writeBaseSetting(repoPath, `branch.${branch}.gitLensUseAsBase`, value);
  }
  return { ok: true, branch, role };
}

/** 大仓库可能有数百条本地分支，限制同时启动的 Git 子进程数，并保留原列表顺序。 */
async function mapGitItems(items, task) {
  const results = new Array(items.length);
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(6, items.length) }, async () => {
    while (index < items.length) {
      const i = index++;
      results[i] = await task(items[i]);
    }
  }));
  return results;
}

// 用户可能在普通 git status 中隐藏了未跟踪文件。清理必须始终计入这些文件和子模块改动。
function readWorktreeChanges(worktreePath) {
  return runGit(worktreePath, [
    '--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'
  ]);
}

async function loadWorktreeStatus(wt) {
  if (!wt.existsOnDisk || wt.isPrunable || wt.bare) return;
  // Git 用全零 HEAD 表示尚无首个提交。提交信息不可用时仍可读取工作区状态。
  if (wt.head && !/^0+$/.test(wt.head)) {
    const log = await runGit(wt.path, ['log', '-1', '--format=%cr%x00%an%x00%s']).catch(() => '');
    if (log) {
      const [relativeTime, author, subject] = log.split('\0');
      wt.lastCommit = { relativeTime, author, subject };
    }
  }
  // 查询失败时保留未知状态，批量清理只接受明确无修改的工作区。
  const status = await readWorktreeChanges(wt.path).catch(() => null);
  if (status !== null) {
    wt.isDirty = status.length > 0;
    wt.dirtyCount = status ? status.split('\n').filter(Boolean).length : 0;
  }
}

/**
 * 获取各工作区相对其基准的提交、内容与未提交状态。
 * @param {string} repoPath - 仓库路径
 * @param {object} [context] - 同一次检查的基准上下文
 * @returns {Promise<Array<object>>} 工作区列表
 */
export async function getWorktrees(repoPath, context) {
  const { worktrees, resolve, compare } = context || await getComparisonContext(repoPath);
  await mapGitItems(worktrees, async wt => {
    await loadWorktreeStatus(wt);
    Object.assign(wt, await resolve(wt.branch, wt.head));
    const isBase = wt.isBase;
    const targetRef = wt.head || wt.branch;
    const comparison = !isBase && targetRef ? await compare(wt.baseHead || wt.baseBranch, targetRef) : null;
    wt.historyAheadCount = comparison?.historyAhead || 0;
    wt.historyBehindCount = comparison?.historyBehind || 0;
    wt.isContentEqualToBase = isBase || Boolean(comparison?.contentEquivalent);
    wt.isContentEqualToMain = wt.isContentEqualToBase;
    wt.hasCommittedDiff = Boolean(comparison?.hasUniqueCommittedChanges);
    wt.mergeType = comparison?.mergeType || (isBase ? 'direct' : 'unmerged');
    wt.historicalIntegration = comparison?.historicalIntegration || null;
    wt.aheadCount = comparison?.ahead || 0;
    wt.behindCount = comparison?.behind || 0;
    wt.hasDiff = Boolean(wt.isDirty || wt.hasCommittedDiff || wt.aheadCount > 0);
  });
  return worktrees;
}

/**
 * 获取当前主工作区对应的比较分支。导出供远端分支管理域服务复用（远端分支相对主干的领先/落后统计）。
 * 同一仓库可能长期在版本分支开发，origin/HEAD 未必是当前要观察的主干。
 * @param {string} repoPath - 仓库路径
 * @param {Array<object>|null} [worktrees] - 本次已读取的工作区登记
 * @returns {Promise<string>} 主工作区分支或默认分支名
 */
export async function detectMainBranch(repoPath, worktrees = null) {
  const mainWorktree = (worktrees || await readWorktreeList(repoPath)).find(wt => wt.isMain && wt.branch);
  if (mainWorktree) return mainWorktree.branch;

  let mainBranch = 'main';
  try {
    const symref = await runGit(repoPath, ['symbolic-ref', 'refs/remotes/origin/HEAD']);
    mainBranch = symref.replace(/^refs\/remotes\/origin\//, '') || 'main';
  } catch {
    // 主工作区处于 detached HEAD 且没有 origin/HEAD 时才走这里。
    // 必须按完整分支名精确匹配：旧实现用 branch --list 的文本做 includes，
    // 仅存在 main-feature 时会被误判成 main，导致该分支逃过主分支删除保护。
    const branches = (await runGit(repoPath, ['for-each-ref', '--format=%(refname:strip=2)', 'refs/heads']))
      .split('\n').map(name => name.trim()).filter(Boolean);
    if (branches.includes('main')) mainBranch = 'main';
    else if (branches.includes('master')) mainBranch = 'master';
    else if (branches.length === 1) {
      // 远端已有 main/master 时，本地唯一分支只是 feature，不能当作主干
      const remoteTrunk = (await runGit(repoPath, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes']))
        .split('\n').map(name => name.trim()).filter(Boolean)
        .some(name => /^[^/]+\/(main|master)$/.test(name));
      if (!remoteTrunk) mainBranch = branches[0];
    }
  }
  return mainBranch;
}

/**
 * 分析分支是否已经可以安全地从本地引用中移除。
 *
 * 仅依赖 `branch --merged` 会漏掉经过协调分支、cherry-pick 或 squash 合入的改动。
 * 这里同时检查提交祖先关系、最终树内容和补丁等价性，避免把已完整合入的并行分支
 * 误标成“未合并”。
 * @param {string} repoPath - 仓库路径
 * @param {string} mainBranch - 对应基准的引用或提交
 * @param {string} branchName - 目标引用或提交
 * @returns {Promise<object>} 是否合入及判断依据
 */
export async function getBranchMergeStatus(repoPath, mainBranch, branchName) {
  let isDirectlyMerged = false;
  try {
    await runGit(repoPath, ['merge-base', '--is-ancestor', branchName, mainBranch]);
    isDirectlyMerged = true;
  } catch {
    // 非祖先关系并不代表改动未合入，继续检查内容和补丁。
  }

  let mainTree;
  let isTreeEqual = false;
  try {
    const trees = await runGit(repoPath, ['rev-parse', `${mainBranch}^{tree}`, `${branchName}^{tree}`]);
    const [baseTree, branchTree] = trees.split('\n');
    mainTree = baseTree;
    isTreeEqual = Boolean(mainTree) && mainTree === branchTree;
  } catch {
    // 引用失效或仓库状态异常时按未合入处理。
  }

  // 已经是祖先时目标没有独有补丁，三方合并也会原样保留基准。避免重复遍历提交图和写树。
  if (isDirectlyMerged) {
    return {
      isMerged: true, isDirectlyMerged: true, isMergedByContent: true, isTreeEqual,
      isPatchEquivalent: true, isMergeTreeEqual: true, mergeType: 'direct'
    };
  }

  let isPatchEquivalent = false;
  try {
    const cherryOutput = await runGit(repoPath, ['cherry', mainBranch, branchName]);
    const cherryLines = cherryOutput.split('\n').map(line => line.trim()).filter(Boolean);
    // cherry 不展开合并提交。只在所有普通提交均等价时，额外核对是否漏掉独有的合并提交。
    if (cherryLines.length && cherryLines.every(line => line.startsWith('-'))) {
      const merge = await runGit(repoPath, ['rev-list', '--merges', '-1', `${mainBranch}..${branchName}`]);
      isPatchEquivalent = !merge;
    }
  } catch {
    // 没有共同基线或引用不可解析时，不能仅凭补丁结果判定安全。
  }

  let isMergeTreeEqual = false;
  try {
    // 三方合并会把主分支作为当前结果，能识别多次提交被 squash 或协调分支汇总的情况。
    // 只有合并无冲突且结果树与主分支完全一致时，才视为分支改动已全部被吸收。
    const mergeResult = await runGitResult(repoPath, ['merge-tree', '--write-tree', mainBranch, branchName]);
    if (mergeResult.ok) {
      const mergeTree = mergeResult.stdout.trim().split(/\s+/)[0];
      isMergeTreeEqual = Boolean(mergeTree) && mergeTree === mainTree;
    }
  } catch {
    // 老版本 Git 不支持 merge-tree --write-tree 时，保留前面的判断结果。
  }

  const isMergedByContent = isTreeEqual || isPatchEquivalent || isMergeTreeEqual;
  const isMerged = isMergedByContent;
  let mergeType = 'unmerged';
  if (isTreeEqual) mergeType = 'tree';
  else if (isMergeTreeEqual) mergeType = 'merge-tree';
  else if (isPatchEquivalent) mergeType = 'patch';

  return {
    isMerged,
    isDirectlyMerged,
    isMergedByContent,
    isTreeEqual,
    isPatchEquivalent,
    isMergeTreeEqual,
    mergeType
  };
}

/**
 * 统一计算两个引用之间的历史关系与有效改动。
 *
 * Git 的 rev-list 只反映提交拓扑，无法识别 squash、cherry-pick 或 revert
 * 后已经被主干吸收的改动。所有需要展示“领先/落后”的入口都应使用本函数，
 * 其中 history* 保留机械提交计数，ahead/behind 表示用户仍需处理的有效关系。
 * @param {string} repoPath 仓库路径
 * @param {string} sourceRef 基准引用
 * @param {string} targetRef 目标引用
 * @param {{includeHistorical?: boolean, historyCache?: Map}} [options] 是否启用历史整合兜底
 * @returns {Promise<object>} 统一比较结果
 */
export async function getUnifiedRefComparison(repoPath, sourceRef, targetRef, options = {}) {
  let historyAhead = 0;
  let historyBehind = 0;
  try {
    const revCounts = await runGit(repoPath, ['rev-list', '--left-right', '--count', `${sourceRef}...${targetRef}`]);
    const parts = revCounts.trim().split(/\s+/).map(Number);
    if (parts.length >= 2) {
      historyBehind = parts[0] || 0;
      historyAhead = parts[1] || 0;
    }
  } catch {
    // 引用不可解析时保留零值，调用方仍可继续展示其它状态。
  }

  let mergeStatus = {
    isMerged: false,
    isDirectlyMerged: false,
    isMergedByContent: false,
    isTreeEqual: false,
    isPatchEquivalent: false,
    isMergeTreeEqual: false,
    mergeType: 'unmerged'
  };
  try {
    mergeStatus = await getBranchMergeStatus(repoPath, sourceRef, targetRef);
  } catch {
    // 保留未吸收的降级结论。
  }

  let historicalIntegration = null;
  let contentEquivalent = mergeStatus.isMerged;
  let mergeType = mergeStatus.mergeType;
  if (options.includeHistorical && !contentEquivalent && historyAhead > 0) {
    historicalIntegration = await findHistoricalIntegration(
      repoPath,
      sourceRef,
      targetRef,
      options.historyCache || new Map()
    );
    if (historicalIntegration && historicalIntegration.unexplainedPaths.length === 0) {
      contentEquivalent = true;
      mergeType = 'historical';
    }
  }

  return {
    ...mergeStatus,
    historyAhead,
    historyBehind,
    ahead: contentEquivalent ? 0 : historyAhead,
    // 树完全一致时没有需要同步的落后内容；其它吸收方式仍保留落后计数。
    behind: mergeStatus.isTreeEqual ? 0 : historyBehind,
    contentEquivalent,
    isCommittedContentEqual: mergeStatus.isTreeEqual,
    hasUniqueCommittedChanges: historyAhead > 0 && !contentEquivalent,
    mergeType,
    historicalIntegration,
  };
}

/**
 * 传递吸收判定：识别「成果已经由其他分支进入主干」的过时快照分支。
 *
 * 背景：squash/汇总合并（如 PR 流程）只把载体分支的最终内容合入主干，
 * 各开发分支的原始提交既不是主干祖先，树/补丁也不再与主干等价，
 * 四方判定会如实输出「领先」——但这些分支的成果实际已经交付。
 * 这里对未吸收分支 B 探测是否存在已吸收载体 C 满足 B ⊂ C：
 * 命中即说明 B 的全部提交都已包含在 C 中并随 C 进入主干，标记
 * deliveredViaBranch 供前端展示「成果已交付、可直接删除」，
 * 避免把「过时快照」误解为仍有独有改动。
 *
 * 与 absorbed（四方判定）的语义区别：absorbed 表示「合并该分支不会改变主干」，
 * deliveredVia 只表示「成果已交付」——合并过时快照反而会把旧内容带回主干，
 * 因此命中后不应引导用户合并，而应引导删除。
 *
 * 性能：merge-base --is-ancestor 是纯拓扑判定（毫秒级，不读取任何树/内容对象），
 * 且带两重剪枝：只探测未吸收分支；载体 tip 提交时间必须不早于被载体
 * （B ⊂ C 时 C 至少包含到 B 的最后提交，时间上不可能更早）。命中即停。
 *
 * 原地更新分支对象：deliveredViaBranch；命中且无 Worktree 引用时同步
 * isSafeToDelete=true、isStaleOnly=false 并改写 redundancyReason（删除不会
 * 丢失任何已交付提交，语义与内容合入的安全可删一致）。
 * @param {string} repoPath 仓库路径
 * @param {Array<object>} branchList getBranches 输出的分支数组（每项含 name/isMain/isMerged/inUseByWorktree/committerTs）
 * @returns {Promise<void>}
 */
export async function annotateDeliveredViaBranches(repoPath, branchList) {
  const carriers = branchList.filter(b => !b.isMain && !b.isBase && !b.baseUncertain && b.isMerged);
  const candidates = branchList.filter(b => !b.isMain && !b.isBase && !b.baseUncertain && !b.isMerged && !b.deliveredViaBranch);
  if (carriers.length === 0 || candidates.length === 0) return;

  for (const branch of candidates) {
    const branchTs = branch.committerTs || 0;
    // 即使载体包含分支全部提交，也只能证明它交付到了载体自己的基准。
    const carrierCandidates = carriers.filter(c => c.baseBranch === branch.baseBranch && (c.committerTs || 0) >= branchTs);
    for (const carrier of carrierCandidates) {
      try {
        await runGit(repoPath, ['merge-base', '--is-ancestor', branch.head || branch.name, carrier.head || carrier.name]);
        branch.deliveredViaBranch = carrier.name;
        if (!branch.inUseByWorktree && !branch.isProtected) {
          branch.isSafeToDelete = true;
          branch.isStaleOnly = false;
          branch.redundancyReason = `成果已由 ${carrier.name} 合入 ${branch.baseBranch || '主分支'}，本分支为过时快照且无 Worktree 引用 (安全可删)`;
        }
        break;
      } catch {
        // 非祖先关系，继续尝试下一个候选载体
      }
    }
  }
}

/**
 * 把分支层面的传递吸收结论同步到 worktree 条目（按分支名匹配，原地更新）。
 * /api/inspect 中 getWorktrees 与 getBranches 并行执行，worktree 自身的
 * 四方判定没有全局分支视图，需要在组装阶段用分支侧结论补标。
 * @param {Array<object>} worktrees getWorktrees 输出
 * @param {Array<object>} branches getBranches 输出（已经过 annotateDeliveredViaBranches）
 */
export function annotateWorktreesFromBranches(worktrees, branches) {
  const byName = new Map(branches.map(branch => [branch.name, branch]));
  for (const wt of worktrees) {
    const branch = wt.branch ? byName.get(wt.branch) : null;
    if (!branch || branch.baseBranch !== wt.baseBranch || wt.isBase || wt.baseUncertain) continue;

    if (branch.deliveredViaBranch) {
      wt.deliveredViaBranch = branch.deliveredViaBranch;
    }

    // squash 合并后，分支的原始提交仍会机械领先主干；分支列表已通过
    // historicalIntegration 证明这些路径均被主干后续提交解释，Worktree 也必须复用该结论。
    if (branch.mergeType === 'historical'
      && branch.historicalIntegration
      && branch.historicalIntegration.unexplainedPaths.length === 0) {
      wt.isContentEqualToBase = true;
      wt.isContentEqualToMain = true;
      wt.hasCommittedDiff = false;
      wt.aheadCount = 0;
      wt.hasDiff = Boolean(wt.isDirty);
    }
  }
}

/**
 * worktree 侧的传递吸收兜底探测。
 *
 * worktree 列表的「领先 N 提交」来自 getWorktrees 内部的四方判定，而分支列表
 * 还有历史整合推断（findHistoricalIntegration）这层兜底——squash/PR 合并后的
 * 开发分支常常在分支面板已显示「内容已合入主干」，worktree 面板却仍显示领先。
 * 这里对 hasCommittedDiff=true 的 worktree 分支直接探测载体：
 * 若存在已吸收分支 C 使 branch ⊂ C，则该分支的成果已随 C 进入主干，
 * 标记 deliveredViaBranch 供前端替换「领先」徽章。
 *
 * 性能与 annotateDeliveredViaBranches 相同：merge-base --is-ancestor 纯拓扑判定
 * + 载体时间剪枝 + 命中即停。
 * @param {string} repoPath 仓库路径
 * @param {Array<object>} worktrees getWorktrees 输出
 * @param {Array<object>} branches getBranches 输出（提供载体候选与 tip 时间戳）
 * @returns {Promise<void>}
 */
export async function annotateDeliveredViaWorktrees(repoPath, worktrees, branches) {
  const carrierPool = branches.filter(b => !b.isMain && !b.isBase && !b.baseUncertain && b.isMerged);
  if (carrierPool.length === 0) return;
  const tsByName = new Map(branches.map(b => [b.name, b.committerTs || 0]));

  for (const wt of worktrees) {
    if (!wt.branch || wt.isBase || wt.baseUncertain || !wt.hasCommittedDiff || wt.deliveredViaBranch) continue;
    const branchTs = tsByName.get(wt.branch) || 0;
    for (const carrier of carrierPool) {
      // 排除自身：分支面板与 worktree 面板判定口径不同（前者含历史整合推断），
      // worktree 分支可能自身已在载体池，而 X ⊂ X 恒真会造成「自己交付自己」的荒谬标记
      if (carrier.name === wt.branch || carrier.baseBranch !== wt.baseBranch) continue;
      if ((carrier.committerTs || 0) < branchTs) continue;
      try {
        await runGit(repoPath, ['merge-base', '--is-ancestor', wt.head || wt.branch, carrier.head || carrier.name]);
        wt.deliveredViaBranch = carrier.name;
        break;
      } catch {
        // 非祖先关系，继续尝试下一个候选载体
      }
    }
  }
}

/**
 * 比较分支相对共同基线改过的文件，给未合入分支提供可核查的内容证据。
 * @param {string} repoPath 仓库路径
 * @param {string} mainBranch 当前主工作区分支
 * @param {string} branchName 待检查分支
 * @returns {Promise<object|null>} 改动文件数量、一致数量及仍有差异的路径
 */
async function compareBranchChangedFiles(repoPath, mainBranch, branchName) {
  try {
    const base = await runGit(repoPath, ['merge-base', mainBranch, branchName]);
    const changedRaw = await runGitRaw(repoPath, ['diff', '--name-only', '-z', base, branchName]);
    const changedPaths = changedRaw.toString('utf8').split('\0').filter(Boolean);
    if (!changedPaths.length) return { changedCount: 0, equalCount: 0, differentPaths: [] };

    const differentRaw = await runGitRaw(repoPath, [
      'diff', '--name-only', '-z', mainBranch, branchName, '--', ...changedPaths
    ]);
    const differentPaths = differentRaw.toString('utf8').split('\0').filter(Boolean);
    return {
      changedCount: changedPaths.length,
      equalCount: changedPaths.length - differentPaths.length,
      differentPaths
    };
  } catch {
    return null;
  }
}

/**
 * 解析 --raw -z 的目标文件模式和对象 ID。路径可以包含空格、换行、通配符，
 * 不能把展示用的路径字符串当作内容相同的证据。禁用重命名后，旧路径的删除也要核对。
 */
function parseChangedTrees(raw) {
  const commits = [];
  const fields = raw.split('\0');
  let current;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i].trimStart();
    if (!field) continue;
    if (!field.startsWith(':')) {
      const [sha, tree, timestamp] = field.split(':');
      current = { sha, tree, timestamp: Number(timestamp), paths: new Map() };
      commits.push(current);
      continue;
    }
    // git diff 没有 log 的提交头，整个输出只有一组路径。
    if (!current) {
      current = { paths: new Map() };
      commits.push(current);
    }
    const [, mode, , object] = field.split(' ');
    current.paths.set(fields[++i], `${mode}:${object}`);
  }
  return commits;
}

/**
 * 识别 squash 后基准继续演进的情况。多个版本常会分别修改相同的配置或源码，
 * 只有历史提交确实包含全部目标内容，或整棵树等于含目标提交的载体，才算交付。
 */
async function findHistoricalIntegration(repoPath, mainBranch, branchName, historyCache) {
  try {
    const base = await runGit(repoPath, ['merge-base', mainBranch, branchName]);
    const flags = ['--raw', '--no-abbrev', '--no-renames', '-z'];
    const diff = await runGit(repoPath, ['diff', ...flags, base, branchName, '--']);
    const changes = parseChangedTrees(diff)[0]?.paths;
    if (!changes?.size) return null;
    const changedPaths = [...changes.keys()];

    // 多个版本可能从同一提交分叉，各自之后的整合记录不能混用。
    const range = `${base}..${mainBranch}`;
    if (!historyCache.has(range)) {
      const args = ['log', '--no-merges', '--format=%H:%T:%ct', ...flags, range, '--'];
      historyCache.set(range, runGit(repoPath, args).then(parseChangedTrees));
    }
    const history = await historyCache.get(range);
    const branchTipTimestamp = Number(await runGit(repoPath, ['show', '-s', '--format=%ct', branchName]));
    let carrierTrees;
    for (let i = history.length - 1; i >= 0; i--) {
      const commit = history[i];
      if (commit.timestamp < branchTipTimestamp || !changedPaths.every(p => commit.paths.has(p))) continue;
      if (!changedPaths.every(p => commit.paths.get(p) === changes.get(p))) {
        // 协调分支可能先修订功能再整体 squash。一次性找出确实包含该分支的载体树。
        if (!carrierTrees) {
          const trees = await runGit(repoPath, ['for-each-ref', `--contains=${branchName}`, '--format=%(tree)', 'refs/heads/']);
          carrierTrees = new Set(trees.split('\n'));
        }
        if (!carrierTrees.has(commit.tree)) continue;
      }
      const current = await runGit(repoPath, ['diff', '--name-only', '--no-renames', '-z', mainBranch, branchName, '--']);
      const currentDifferencePaths = current.split('\0').filter(p => changes.has(p));
      const laterEvolutionPaths = new Set();
      for (let j = 0; j < i; j++) {
        for (const p of history[j].paths.keys()) {
          if (changes.has(p)) laterEvolutionPaths.add(p);
        }
      }
      return {
        integrationCommit: commit.sha,
        changedPaths,
        currentDifferencePaths,
        explainedPaths: currentDifferencePaths,
        unexplainedPaths: [],
        laterEvolutionPaths: [...laterEvolutionPaths]
      };
    }
  } catch {
    // 历史不完整或引用失效时，不能凭路径推断已经交付。
  }
  return null;
}

/**
 * 获取本地分支相对各自基准的冗余分析，包括未被任何工作区检出的分支。
 * @param {string} repoPath - 仓库路径
 * @param {object} [context] - 同一次检查的基准上下文
 * @returns {Promise<{mainBranch: string, branches: Array<object>}>} 主分支和所有本地分支
 */
export async function getBranches(repoPath, context) {
  const { worktrees, mainBranch, resolve, compare } = context || await getComparisonContext(repoPath);
  const active = new Set(worktrees.map(w => w.branch).filter(Boolean));
  // NUL 分隔保留合法分支名和标题中的竖线。只取 refs/heads 下的完整分支名。
  const format = '%(refname:strip=2)%00%(objectname)%00%(authordate:relative)%00%(authorname)%00%(subject)%00%(committerdate:iso8601)%00';
  const raw = await runGit(repoPath, ['for-each-ref', '--format=' + format, 'refs/heads/']);
  const records = raw.split('\0\n').filter(Boolean);
  const branches = await mapGitItems(records, async record => {
    const [name, head, relativeTime, author, subject, isoDate] = record.split('\0');
    const base = await resolve(name, head);
    const isMain = name === mainBranch;
    // 保留既有 master/dev 删除保护，不能据分支名推断它是别人的基准或已合入。
    const isProtected = isMain || base.isBase || name === 'master' || name === 'dev';
    const comparison = base.isBase || isMain
      ? { contentEquivalent: true, isDirectlyMerged: true, isMergedByContent: true, isTreeEqual: true, mergeType: 'direct' }
      : await compare(base.baseHead || base.baseBranch, head);
    const isMerged = comparison.contentEquivalent;
    const inUseByWorktree = active.has(name);
    const contentComparison = !isMerged ? await compareBranchChangedFiles(repoPath, base.baseHead || base.baseBranch, head) : null;
    const committerTs = new Date(isoDate).getTime() || 0;
    const daysOld = Math.floor((Date.now() - committerTs) / 86400000);
    const isStale = !isProtected && daysOld > 30;
    const isSafeToDelete = !isProtected && !base.baseUncertain && Boolean(base.baseHead) && isMerged && !inUseByWorktree;
    const isStaleOnly = isStale && !isSafeToDelete && !inUseByWorktree;

    let redundancyReason = null;
    if (isSafeToDelete) {
      const reason = {
        direct: '提交已合入',
        tree: '文件内容与基准一致',
        'merge-tree': '合并结果与基准一致',
        historical: `历史整合提交 ${comparison.historicalIntegration?.integrationCommit.slice(0, 8)} 已覆盖分支改动`,
        patch: '分支补丁已等价合入'
      }[comparison.mergeType];
      redundancyReason = `${reason}（基准 ${base.baseBranch}），无 Worktree 引用，可安全删除`;
    } else if (isStaleOnly) {
      redundancyReason = `超过 ${daysOld} 天未活动陈旧分支`;
    }
    return {
      name, head, relativeTime, author, subject, daysOld, isMain, isProtected, ...base,
      isMerged, aheadCount: comparison.ahead ?? 0, behindCount: comparison.behind ?? 0,
      isDirectlyMerged: comparison.isDirectlyMerged,
      isMergedByContent: comparison.isMergedByContent || comparison.mergeType === 'historical',
      isTreeEqual: comparison.isTreeEqual,
      isPatchEquivalent: comparison.isPatchEquivalent,
      isMergeTreeEqual: comparison.isMergeTreeEqual,
      mergeType: comparison.mergeType,
      contentComparison,
      historicalIntegration: comparison.historicalIntegration || null,
      inUseByWorktree, committerTs, isStale, isSafeToDelete, isStaleOnly, redundancyReason
    };
  });
  await annotateDeliveredViaBranches(repoPath, branches);
  return { mainBranch, branches };
}

/**
 * 总览与清理使用同一轮快照；同名分支和工作区仅计算一次比较与基准。
 * @param {string} repoPath - 仓库路径
 * @returns {Promise<object>} 主分支、工作区及分支的统一判定
 */
export async function inspectRepository(repoPath) {
  const context = await getComparisonContext(repoPath);
  const [worktrees, { branches, mainBranch }] = await Promise.all([
    getWorktrees(repoPath, context), getBranches(repoPath, context)
  ]);
  annotateWorktreesFromBranches(worktrees, branches);
  // 分支与工作区共用比较器，按分支名同步即可。无需再次遍历同一组载体。
  const protectedNames = new Set(branches.filter(b => b.isProtected).map(b => b.name));
  for (const wt of worktrees) {
    // 总览和预览共用相同结论。不能依赖“未显示领先”反推安全，状态未知也必须排除。
    wt.isSafeToRemove = Boolean(!wt.isMain && !wt.isBase && !wt.isLocked && !wt.baseUncertain && wt.baseHead
      && !protectedNames.has(wt.branch) && wt.existsOnDisk && !wt.isPrunable && wt.isDirty === false
      && (wt.isContentEqualToBase || wt.deliveredViaBranch));
  }
  return { mainBranch, worktrees, branches };
}

/**
 * 清理候选必须具有明确且可复核的比较基准。失联工作区由 prune 单独处理。
 * @param {string} repoPath - 仓库路径
 * @returns {Promise<{worktrees: Array<object>, branches: Array<object>}>} 候选与预览时的版本信息
 */
export async function getCleanupCandidates(repoPath) {
  const { worktrees, branches } = await inspectRepository(repoPath);
  const snapshot = item => ({
    head: item.head, baseBranch: item.baseBranch, baseHead: item.baseHead, mergeType: item.mergeType || null
  });
  return {
    worktrees: worktrees.filter(wt => wt.isSafeToRemove)
      .map(wt => ({ path: wt.path, branch: wt.branch || '', ...snapshot(wt) })),
    branches: branches.filter(b => b.isSafeToDelete).map(b => ({ name: b.name, ...snapshot(b) }))
  };
}

/**
 * 批量执行时逐项检查预览之后可能移动的分支和基准。前一项移除工作区后，
 * 后续项不能再依赖同一份登记信息。提交不变时可沿用本轮已核验的内容判定。
 * @param {string} repoPath - 仓库路径
 * @param {object} candidate - 当前待移除的工作区或分支快照
 * @param {object} [options] - 单项操作允许用户明确确认尚未判明的归属
 * @param {boolean} [options.manual] - 是否为单项手动确认
 * @returns {Promise<void>} 绑定、锁或提交变化时拒绝执行
 */
export async function verifyCleanupCandidate(repoPath, candidate, { manual = false } = {}) {
  const { worktrees, resolve, mainBranch } = await getComparisonContext(repoPath);
  const name = candidate.name || candidate.branch;
  const wt = candidate.path && worktrees.find(item => item.path === candidate.path);
  const readHead = branch => runGit(repoPath, ['rev-parse', '--verify', `refs/heads/${branch}`]).catch(() => null);
  const [base, head, baseHead] = await Promise.all([
    resolve(name, candidate.head),
    name ? readHead(name) : wt?.head,
    readHead(candidate.baseBranch)
  ]);
  if (!head || (!manual && !baseHead) || base.isBase || name === mainBranch
    || base.baseUncertain !== (manual && candidate.baseUncertain === true)
    || base.baseBranch !== candidate.baseBranch
    || candidate.head !== head || candidate.baseHead !== baseHead
    || (candidate.path && (!wt || wt.isMain || wt.isLocked || wt.isPrunable || !wt.existsOnDisk
      || wt.head !== head || (wt.branch || '') !== candidate.branch))
    || (!candidate.path && worktrees.some(item => item.branch === name))) {
    throw Object.assign(new Error('基准或目标状态已变化，已取消清理'), { statusCode: 409 });
  }
  if (wt && !manual) {
    const status = await readWorktreeChanges(wt.path);
    if (status) throw Object.assign(new Error('工作区出现未提交修改，已取消清理'), { statusCode: 409 });
  }
}

/**
 * 只删除用户明确强删或再次确认已交付的分支。Git 的 -d 默认检查 upstream/HEAD，
 * 从主目录执行时并不知道已锁定的其它基准，必须在这里先核对实际归属。
 * @param {string} repoPath - 仓库路径
 * @param {string} branchName - 本地分支名
 * @param {boolean} [force] - 是否明确放弃未合入提交
 * @param {object} [expected] - 操作确认时的分支与基准快照
 * @returns {Promise<object>} 删除结果
 */
export async function deleteBranch(repoPath, branchName, force = false, expected = null) {
  if (force !== true) {
    const { branches } = await getBranches(repoPath);
    const branch = branches.find(b => b.name === branchName);
    if (!branch?.isSafeToDelete || (expected && (expected.head !== branch.head || expected.baseBranch !== branch.baseBranch
      || expected.baseHead !== branch.baseHead))) {
      throw Object.assign(new Error('分支未合入对应基准、仍被占用或状态已变化，已取消删除'), { statusCode: 409 });
    }
    await verifyCleanupCandidate(repoPath, branch);
  } else if (expected) {
    await verifyCleanupCandidate(repoPath, { ...expected, name: branchName, path: null }, {
      manual: expected.baseUncertain === true
    });
  } else {
    // 兼容尚未提交快照的旧版客户端。Git 可以阻止删除已检出的分支，但主区游离时仍需应用保护。
    const { worktrees, mainBranch, bases } = await getComparisonContext(repoPath);
    if (branchName === mainBranch || bases.some(base => base.branch === branchName) || worktrees.some(wt => wt.branch === branchName)) {
      throw Object.assign(new Error('基准分支和已检出的分支不能删除'), { statusCode: 409 });
    }
  }
  await runGit(repoPath, ['branch', '-D', '--', branchName]);
  const stillExists = await checkBranchExists(repoPath, branchName);
  return { deleted: !stillExists, branchName };
}

/**
 * 移除 Worktree
 */
export async function removeWorktree(repoPath, worktreePath, force = false) {
  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push('--', worktreePath);
  await runGit(repoPath, args);
  const stillExists = await checkWorktreeExists(repoPath, worktreePath);
  return { removed: !stillExists, worktreePath };
}

/**
 * 校验 worktree 别名：trim 后允许空（清空别名），否则 1-60 个可见字符且不含控制字符。
 * @param {unknown} name - 待校验的别名
 * @returns {string} 规整后的别名（空串表示清除）
 */
export function normalizeWorktreeName(name) {
  if (name === undefined || name === null) return '';
  if (typeof name !== 'string') {
    throw Object.assign(new Error('工作区名称必须为字符串'), { statusCode: 400 });
  }
  const trimmed = name.trim();
  if (!trimmed) return '';
  if (/[\n\r\0]/.test(trimmed) || trimmed.length > 60) {
    throw Object.assign(new Error('工作区名称需为 1-60 个字符且不含换行等控制字符'), { statusCode: 400 });
  }
  return trimmed;
}

/**
 * 在指定目录基于指定分支创建新的 Worktree。
 *
 * branchMode 语义：
 * - 'existing'：检出已有本地分支（git worktree add <path> <branch>）；该分支已被
 *   其他 worktree 检出时 git 会拒绝，这里前置给出中文指引；
 * - 'new'：以 startPoint（本地分支名或「远端/分支」，缺省 HEAD）为起点新建分支并检出
 *   （git worktree add -b <branchName> <path> [<startPoint>]）；起点为远端跟踪分支时
 *   git 默认建立 upstream。分支名已存在时新建模式拒绝。
 *
 * @param {object} params
 * @param {string} params.repoPath - 仓库路径
 * @param {string} params.worktreePath - 新 worktree 的绝对目录（须不存在或为空目录）
 * @param {'existing'|'new'} params.branchMode - 分支来源模式
 * @param {string} params.branchName - existing 为已有本地分支名；new 为新建分支名
 * @param {string} [params.startPoint] - new 模式的起点引用（缺省 HEAD）
 * @returns {Promise<{ok: boolean, path: string, branch: string, head: string}>}
 */
export async function createWorktree({ repoPath, worktreePath, branchMode, branchName, startPoint }) {
  if (!repoPath || !path.isAbsolute(repoPath) || !(await isGitRepo(repoPath))) {
    throw Object.assign(new Error('repoPath 必须为 Git 仓库的绝对路径'), { statusCode: 400 });
  }
  if (!worktreePath || !path.isAbsolute(worktreePath) || worktreePath === path.parse(worktreePath).root) {
    throw Object.assign(new Error('worktree 目录必须为非根的绝对路径'), { statusCode: 400 });
  }
  if (branchMode !== 'existing' && branchMode !== 'new') {
    throw Object.assign(new Error('branchMode 只允许 existing 或 new'), { statusCode: 400 });
  }
  if (typeof branchName !== 'string' || branchName.startsWith('-') || /[\s\0]/.test(branchName) || branchName.length > 250) {
    throw Object.assign(new Error('分支名不合法'), { statusCode: 400 });
  }
  const refFormat = await runGitResult(repoPath, ['check-ref-format', '--branch', branchName]);
  if (!refFormat.ok) {
    throw Object.assign(new Error(`分支名「${branchName}」不是合法的分支名`), { statusCode: 400 });
  }

  // 目标目录：不存在，或存在且为空目录（git worktree add 本身允许空目录复用）
  const pathStat = await fs.stat(worktreePath).then(s => s, () => null);
  if (pathStat) {
    if (!pathStat.isDirectory()) {
      throw Object.assign(new Error('目标路径已存在且不是目录'), { statusCode: 409 });
    }
    const entries = await fs.readdir(worktreePath);
    if (entries.length > 0) {
      throw Object.assign(new Error('目标目录已存在且非空，请更换目录'), { statusCode: 409 });
    }
  }

  const worktrees = await readWorktreeList(repoPath);
  if (branchMode === 'existing') {
    const exists = await runGitResult(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]);
    if (!exists.ok) {
      throw Object.assign(new Error(`本地分支「${branchName}」不存在；如需以远端分支为起点，请改用「新建分支」模式`), { statusCode: 404 });
    }
    const holder = worktrees.find(wt => wt.branch === branchName);
    if (holder) {
      throw Object.assign(new Error(`分支「${branchName}」已被工作区 ${holder.path} 检出，git 不允许两个工作区共享同一分支`), { statusCode: 409 });
    }
  } else {
    // 新建分支名不得与既有分支冲突（-b 直接报错，这里前置给出可操作的指引）
    const dup = await runGitResult(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`]);
    if (dup.ok) {
      throw Object.assign(new Error(`本地分支「${branchName}」已存在，无法新建同名分支；如需检出它请改用「已有分支」模式`), { statusCode: 409 });
    }
  }

  const args = ['worktree', 'add'];
  if (branchMode === 'new') args.push('-b', branchName);
  args.push(worktreePath);
  if (branchMode === 'existing') {
    args.push(branchName);
  } else if (typeof startPoint === 'string' && startPoint.trim() !== '') {
    // 起点只接受可解析引用（本地分支 / 远端跟踪分支），拒绝选项注入
    const ref = startPoint.trim();
    if (ref.startsWith('-') || /[\s\0]/.test(ref) || ref.length > 250) {
      throw Object.assign(new Error('起点引用不合法'), { statusCode: 400 });
    }
    const startOk = await runGitResult(repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (!startOk.ok) {
      throw Object.assign(new Error(`起点引用「${ref}」不可解析（可用本地分支或「远端/分支」）`), { statusCode: 404 });
    }
    args.push(await checkBranchExists(repoPath, ref) ? `refs/heads/${ref}` : ref);
  } else {
    // 在几个版本同头时，只记 HEAD 会永久丢失来源。把当前具名分支写进 Git 自己的创建记录。
    const branch = await runGit(repoPath, ['branch', '--show-current']);
    if (branch) args.push(`refs/heads/${branch}`);
  }

  try {
    await runGit(repoPath, args);
  } catch (err) {
    throw Object.assign(new Error(`创建 Worktree 失败：${err.message}`), { statusCode: 409 });
  }

  // 检出后读取实际分支（new 模式下 -b 的分支即 branchName；upstream 由 git 按起点自动建立）
  const branch = (await runGit(worktreePath, ['branch', '--show-current']).catch(() => '')) || branchName;
  const head = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  return { ok: true, path: path.resolve(worktreePath), branch, head };
}

/**
 * 对指定 Worktree 上锁 / 解锁（git worktree lock / unlock）。
 * 上锁后的 worktree 会被 git 保护：`worktree remove`、`prune` 等破坏性操作拒绝生效。
 * @param {object} params
 * @param {string} params.repoPath - 仓库路径
 * @param {string} params.worktreePath - 目标 worktree 绝对路径
 * @param {boolean} params.lock - true 上锁，false 解锁
 * @param {string} [params.reason] - 上锁原因（可选，git worktree lock --reason）
 * @returns {Promise<{ok: boolean, worktreePath: string, locked: boolean}>}
 */
export async function setWorktreeLock({ repoPath, worktreePath, lock, reason }) {
  if (!repoPath || !path.isAbsolute(repoPath) || !(await isGitRepo(repoPath))) {
    throw Object.assign(new Error('repoPath 必须为 Git 仓库的绝对路径'), { statusCode: 400 });
  }
  if (!worktreePath || !path.isAbsolute(worktreePath)) {
    throw Object.assign(new Error('worktree 路径必须为绝对路径'), { statusCode: 400 });
  }
  const worktrees = await readWorktreeList(repoPath);
  const targetReal = await toRealPathSafe(worktreePath);
  const entries = await Promise.all(worktrees.map(async wt => ({ wt, realPath: await toRealPathSafe(wt.path) })));
  const target = entries.find(entry => entry.realPath === targetReal)?.wt;
  if (!target || target.existsOnDisk === false) {
    throw Object.assign(new Error('指定的工作区不属于当前仓库或已失联'), { statusCode: 404 });
  }
  if (typeof lock !== 'boolean') {
    throw Object.assign(new Error('lock 必须为布尔值'), { statusCode: 400 });
  }
  if (lock && target.isLocked) {
    throw Object.assign(new Error('该工作区已处于上锁状态'), { statusCode: 409 });
  }
  if (!lock && !target.isLocked) {
    throw Object.assign(new Error('该工作区当前未上锁'), { statusCode: 409 });
  }

  const args = lock ? ['worktree', 'lock'] : ['worktree', 'unlock'];
  if (lock && typeof reason === 'string' && reason.trim()) {
    const cleanReason = reason.trim();
    if (/[\n\r\0]/.test(cleanReason) || cleanReason.length > 200) {
      throw Object.assign(new Error('上锁原因需为 1-200 个字符且不含换行等控制字符'), { statusCode: 400 });
    }
    args.push('--reason', cleanReason);
  }
  args.push(target.path);
  try {
    await runGit(repoPath, args);
  } catch (err) {
    throw Object.assign(new Error(`${lock ? '上锁' : '解锁'}失败：${err.message}`), { statusCode: 409 });
  }
  // 上锁与下一次界面刷新之间也可能切换分支，按本次操作时的检出记录登记。
  target.isLocked = lock;
  await rememberBaseBranches(worktrees);
  return { ok: true, worktreePath: target.path, locked: lock };
}

/**
 * 以别名同步重命名 Worktree 根目录（git worktree move）。
 *
 * 语义约束：
 * - 主工作区目录承载共享 .git（全部衍生 worktree 的 .git 文件按绝对路径指向它），
 *   重命名会破坏整个仓库链接，一律拒绝（上层可仅保留应用内别名）；
 * - 目录名取别名的文件系统安全形式（路径分隔符/盘符冒号等替换为 '-'）；
 * - 已加锁的工作区 git 拒绝 move，这里自动「解锁 → 移动 → 按原样重新上锁」
 *   （原锁原因从 porcelain 解析后原样带回）。
 * @param {object} params
 * @param {string} params.repoPath - 仓库路径
 * @param {string} params.worktreePath - 目标 worktree 当前路径
 * @param {string} params.newName - 目标名称（别名，目录名取其安全形式）
 * @returns {Promise<{ok: boolean, from: string, to: string, moved: boolean, locked: boolean}>}
 */
export async function renameWorktreeDirectory({ repoPath, worktreePath, newName }) {
  if (!repoPath || !path.isAbsolute(repoPath) || !(await isGitRepo(repoPath))) {
    throw Object.assign(new Error('repoPath 必须为 Git 仓库的绝对路径'), { statusCode: 400 });
  }
  if (!worktreePath || !path.isAbsolute(worktreePath)) {
    throw Object.assign(new Error('worktree 路径必须为绝对路径'), { statusCode: 400 });
  }
  if (typeof newName !== 'string' || !newName.trim()) {
    throw Object.assign(new Error('名称不能为空'), { statusCode: 400 });
  }

  const worktrees = await readWorktreeList(repoPath);
  const targetReal = await toRealPathSafe(worktreePath);
  const entries = await Promise.all(worktrees.map(async wt => ({ wt, realPath: await toRealPathSafe(wt.path) })));
  const target = entries.find(entry => entry.realPath === targetReal)?.wt;
  if (!target || target.existsOnDisk === false) {
    throw Object.assign(new Error('指定的工作区不属于当前仓库或已失联'), { statusCode: 404 });
  }
  if (target.isMain) {
    throw Object.assign(
      new Error('主工作区目录承载共享 .git，重命名会破坏全部衍生工作区；主工作区仅支持改应用内别名，不重命名目录'),
      { statusCode: 409 }
    );
  }

  // 目录名安全化：路径分隔符/盘符冒号/控制字符替换为 '-'，去首尾空白与点（Windows 兼容）
  const baseName = newName.trim().replace(/[/\\:*?"<>|\0\r\n]/g, '-').replace(/^[.\s]+|[.\s]+$/g, '');
  if (!baseName) {
    throw Object.assign(new Error(`名称「${newName}」无法用作目录名`), { statusCode: 400 });
  }
  const fromPath = target.path;
  const parentDir = path.dirname(fromPath);
  const toPath = path.join(parentDir, baseName);
  if (toPath === fromPath) {
    return { ok: true, from: fromPath, to: toPath, moved: false, locked: Boolean(target.isLocked) };
  }
  const targetStat = await fs.stat(toPath).then(() => true, () => false);
  if (targetStat) {
    throw Object.assign(new Error(`目标目录「${toPath}」已存在，无法重命名`), { statusCode: 409 });
  }

  // 锁定原因从 porcelain 解析（isLocked 已知结论，这里取 --reason 以便移动后原样恢复）。
  // 关闭 quotePath：中文等原因默认会被 C 风格转义加引号，原样带回会写入乱码
  const porcelain = await runGit(repoPath, ['-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain']);
  let lockReason = null;
  const lines = porcelain.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].startsWith('worktree ') && path.resolve(lines[i].slice(9).trim()) === path.resolve(fromPath)) {
      for (let j = i + 1; j < lines.length && !lines[j].startsWith('worktree '); j += 1) {
        if (lines[j].startsWith('locked')) {
          lockReason = lines[j].slice(6).trim() || null;
        }
      }
      break;
    }
  }
  const wasLocked = Boolean(target.isLocked);
  // 移动目录时的临时解锁不等于用户主动解锁。此时检出的可能已是另一个版本的任务。
  const previousLock = wasLocked && (await rememberBaseBranches(worktrees)).locks.find(lock => lock.path === fromPath);
  let unlocked = false;
  if (wasLocked) {
    try {
      await runGit(repoPath, ['worktree', 'unlock', fromPath]);
      unlocked = true;
    } catch (err) {
      throw Object.assign(new Error(`重命名前自动解锁失败：${err.message}`), { statusCode: 409 });
    }
  }
  try {
    await runGit(repoPath, ['worktree', 'move', fromPath, toPath]);
  } catch (err) {
    // 移动失败必须恢复上锁状态，不留下静默解锁的工作区
    if (unlocked) {
      await runGit(repoPath, wasLocked && lockReason
        ? ['worktree', 'lock', '--reason', lockReason, fromPath]
        : ['worktree', 'lock', fromPath]).catch(() => {});
    }
    throw Object.assign(new Error(`重命名工作区目录失败：${err.message}`), { statusCode: 409 });
  }
  if (wasLocked) {
    try {
      await runGit(repoPath, lockReason
        ? ['worktree', 'lock', '--reason', lockReason, toPath]
        : ['worktree', 'lock', toPath]);
    } catch (err) {
      // 移动已完成，重新上锁失败只提示不回滚
      throw Object.assign(
        new Error(`目录已重命名为 ${toPath}，但恢复上锁失败，请手动执行 git worktree lock：${err.message}`),
        { statusCode: 409 }
      );
    }
  }
  if (previousLock) {
    await rememberBaseBranches(await readWorktreeList(repoPath), { movedLock: { path: toPath, branch: previousLock.branch } });
  }
  return { ok: true, from: fromPath, to: toPath, moved: true, locked: wasLocked };
}

/**
 * 执行 worktree prune (清理无效的元数据引用)
 */
export async function pruneWorktrees(repoPath) {
  return await runGit(repoPath, ['worktree', 'prune']);
}

/**
 * 将 unified diff 拆分为按文件归类的映射表
 */
function splitDiffByFiles(rawDiff) {
  const fileDiffs = {};
  if (!rawDiff) return fileDiffs;

  const chunks = rawDiff.split(/^(?=diff --git )/m);
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const m = chunk.match(/^diff --git a\/(.+?) b\/(.+?)(?:\r?\n|$)/m);
    if (m) {
      const filePath = m[2];
      fileDiffs[filePath] = chunk;
    }
  }
  return fileDiffs;
}

/**
 * 将路径归一化为真实路径（跟随符号链接）。
 * macOS 下 /tmp 实际是 /private/tmp 的符号链接，用户传入路径与 git 登记路径可能
 * 一边是链接形式一边是真实形式，直接 path.resolve 比较会失配；realpath 失败
 * （目录已被删除）时退回 path.resolve，保证失联 worktree 仍可参与比较。
 */
async function toRealPathSafe(targetPath) {
  try {
    return await fs.realpath(targetPath);
  } catch {
    // 目标自身不存在（如已失联 worktree 的目录被删）：改用真实存在的父目录
    // realpath 拼出规范形式，保证与 git 登记的真实路径仍在同一命名空间下比较
    try {
      return path.join(await fs.realpath(path.dirname(targetPath)), path.basename(targetPath));
    } catch {
      return path.resolve(targetPath);
    }
  }
}

/**
 * 校验通用 ref 选择器参数：kind 必须为 worktree|branch，value 必须为非空字符串。
 * @param {{kind: string, value: string}} selector - source/target 选择器
 * @param {'source'|'target'} role - 出错时用于定位是哪一侧参数不合法
 */
function validateRefSelector(selector, role) {
  if (!selector || typeof selector !== 'object' || Array.isArray(selector)) {
    throw Object.assign(new Error(`${role} 参数不合法：必须为 { kind, value } 对象`), { statusCode: 400 });
  }
  if (selector.kind !== 'worktree' && selector.kind !== 'branch') {
    throw Object.assign(new Error(`${role} 参数不合法：kind 必须为 'worktree' 或 'branch'`), { statusCode: 400 });
  }
  if (typeof selector.value !== 'string' || selector.value.trim() === '') {
    throw Object.assign(new Error(`${role} 参数不合法：value 必须为非空字符串`), { statusCode: 400 });
  }
}

/**
 * 构造返回结构里的 worktree 元数据：保留原有全部字段，仅新增 kind
 */
function buildWorktreeMeta(wt) {
  return {
    kind: 'worktree',
    path: wt.path,
    branch: wt.branch || 'HEAD',
    head: wt.head,
    isMain: wt.isMain,
    isDirty: wt.isDirty,
    lastCommit: wt.lastCommit
  };
}

/**
 * 构造返回结构里的 branch 元数据：分支没有工作区，isDirty 恒为 false，不返回 path
 */
function buildBranchMeta(info) {
  return {
    kind: 'branch',
    branch: info.value,
    head: info.head,
    isMain: false,
    isDirty: false
  };
}

/**
 * 把 ref 选择器解析为统一的描述对象。
 * - worktree：按 realpath 在 Git 登记列表中匹配，并校验磁盘存在性；
 *   未登记返回 404，已失联（目录被删或 porcelain 标记 prunable）返回 409
 * - branch：用 rev-parse --verify 校验本地分支存在并取分支头 SHA，不存在返回 404
 * @returns {Promise<{kind: string, value: string, refName: string,
 *   realPath?: string, worktree?: object, head?: string}>}
 */
async function resolveRefSelector(repoPath, selector, worktrees, worktreeRealPaths) {
  if (selector.kind === 'worktree') {
    const requestedRealPath = await toRealPathSafe(selector.value);
    const index = worktreeRealPaths.indexOf(requestedRealPath);
    if (index === -1) {
      throw Object.assign(new Error('指定的 Worktree 路径不存在或未被 Git 登记'), { statusCode: 404 });
    }
    const wt = worktrees[index];
    // 目录被删或 porcelain 标记 prunable 时，工作区状态与未提交内容都不可信，
    // 直接拒绝而不是带着失联数据继续计算
    if (!wt.existsOnDisk || wt.isPrunable) {
      throw Object.assign(
        new Error(`Worktree 已失联：${wt.path} 不在磁盘上或已被 Git 标记为 prunable，请先清理失效 Worktree 再比较`),
        { statusCode: 409 }
      );
    }
    return {
      kind: 'worktree',
      value: selector.value,
      refName: wt.branch || wt.head || 'HEAD',
      realPath: requestedRealPath,
      worktree: wt
    };
  }
  // branch：--quiet 校验 refs/heads/<name>，避免把 git 的英文报错透传给前端；
  // 统一加 refs/heads/ 前缀也保证 value 不会被 git 当作选项或其他引用解析
  try {
    const head = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${selector.value}`]);
    return { kind: 'branch', value: selector.value, refName: selector.value, head };
  } catch {
    throw Object.assign(new Error(`分支 ${selector.value} 不存在`), { statusCode: 404 });
  }
}

/**
 * 通用 Diff：source/target 均为 { kind: 'worktree'|'branch', value: string }，
 * 支持（若可用）三种模式：
 * 1. 'uncommitted': 仅未提交以及 untracked（仅 target 为 worktree 时可用）
 * 2. 'all': 提交和未提交以及 untracked (全量；target 为 branch 时与 committed 等价)
 * 3. 'committed': 仅已提交 (忽略未提交及 untracked)
 *
 * 语义矩阵：
 * - worktree ↔ worktree：完全保持原 getWorktreeDiff 行为（含同 Worktree 自审锁定 uncommitted）
 * - 同一 Worktree（同路径）：进入本地自审模式
 * - branch ↔ branch：只比较已提交内容；uncommitted 恒不可用；all 与 committed 等价；
 *   同名分支返回全零空结果，且绝不读取任何 Worktree 的脏内容
 * - branch ↔ worktree / worktree ↔ branch：committed 按 target 相对 source 的领先提交计算；
 *   uncommitted/all 仅当 target 为 worktree 时保留；方向性保持「ahead 指 target 相对
 *   source 领先的提交数，文件 Diff 只展示 Target 一侧的改动」
 *
 * 自动模式（未指定或指定无效时）的回退优先级：
 * target 为 worktree 时优先 'uncommitted'（如有脏代码或新增未跟踪），
 * 若无 fallback 到 'all'（如有实际文件差异），最低优先级为 'committed'；
 * target 为 branch 时只可能有已提交差异，默认即为 'committed'。
 *
 * @param {string} repoPath 仓库路径
 * @param {{kind: 'worktree'|'branch', value: string}} source - 来源 ref 选择器
 * @param {{kind: 'worktree'|'branch', value: string}} target - 目标 ref 选择器
 * @param {string|null} [requestedMode] - 请求模式 'uncommitted'|'all'|'committed'
 * @returns {Promise<object>} Diff 结果，baseRevision 为比较基准的提交或空树对象 SHA
 */
export async function getRefDiff(repoPath, source, target, requestedMode = null) {
  validateRefSelector(source, 'source');
  validateRefSelector(target, 'target');

  // 仅任一侧为 worktree 时才拉取 worktree 列表；纯 branch↔branch 不读任何工作区状态
  let worktrees = null;
  let worktreeRealPaths = null;
  if (source.kind === 'worktree' || target.kind === 'worktree') {
    worktrees = await readWorktreeList(repoPath);
    worktreeRealPaths = await Promise.all(worktrees.map(wt => toRealPathSafe(wt.path)));
  }
  const sourceInfo = await resolveRefSelector(repoPath, source, worktrees, worktreeRealPaths);
  const targetInfo = await resolveRefSelector(repoPath, target, worktrees, worktreeRealPaths);
  // 手工比对有明确的两个端点，无需推断其余分支的归属或读取无关工作区的状态。
  const selected = new Set([sourceInfo.worktree, targetInfo.worktree].filter(Boolean));
  await Promise.all([...selected].map(loadWorktreeStatus));

  // 特殊场景 1：同一 Worktree 自己和自己 diff（工作区自审查模式）。
  // 此时仅允许且锁定【仅未提交以及未跟踪】模式，其它模式不可用
  if (sourceInfo.kind === 'worktree' && targetInfo.kind === 'worktree' && sourceInfo.realPath === targetInfo.realPath) {
    const uncommittedData = await getUncommittedDiff(targetInfo.worktree.path);
    const uncommittedFiles = uncommittedData.files || [];
    return {
      isSameWorktree: true,
      source: buildWorktreeMeta(sourceInfo.worktree),
      target: buildWorktreeMeta(targetInfo.worktree),
      baseRevision: uncommittedData.baseRevision,
      ahead: 0,
      behind: 0,
      effectiveMode: 'uncommitted',
      modesAvailable: {
        uncommitted: true,
        all: false,
        committed: false
      },
      counts: {
        uncommitted: uncommittedFiles.length,
        all: uncommittedFiles.length,
        committed: 0
      },
      files: uncommittedFiles
    };
  }

  // 特殊场景 2：同名 branch↔branch。两者指向同一提交，短路返回全零空结果；
  // 显式短路也确保这条路径绝不会去读任何 Worktree 的脏内容
  if (sourceInfo.kind === 'branch' && targetInfo.kind === 'branch' && sourceInfo.value === targetInfo.value) {
    return {
      source: buildBranchMeta(sourceInfo),
      target: buildBranchMeta(targetInfo),
      baseRevision: targetInfo.head,
      ahead: 0,
      behind: 0,
      historyAhead: 0,
      historyBehind: 0,
      contentEquivalent: true,
      mergeType: 'direct',
      isCommittedContentEqual: true,
      effectiveMode: 'committed',
      modesAvailable: {
        uncommitted: false,
        all: false,
        committed: false
      },
      counts: {
        uncommitted: 0,
        all: 0,
        committed: 0
      },
      files: []
    };
  }

  const sourceHead = sourceInfo.head || sourceInfo.worktree.head;
  const targetHead = targetInfo.head || targetInfo.worktree.head;
  const targetIsWorktree = targetInfo.kind === 'worktree';

  // 提交计数、内容吸收与历史整合统一由同一个比较器计算，避免 Diff 与其它面板
  // 在 squash/cherry-pick/revert 场景显示不同结论。
  const comparison = await getUnifiedRefComparison(repoPath, sourceHead, targetHead, { includeHistorical: true });
  const {
    historyAhead,
    historyBehind,
    ahead,
    behind,
    isCommittedContentEqual
  } = comparison;

  // 文件 Diff 只展示 Target 一侧的提交。Target 没有领先提交、或改动已被 Source
  // 吸收（cherry-pick/revert 抵消/squash）时，不产生属于 Target 的文件 Diff。
  const hasTargetCommittedChanges = comparison.hasUniqueCommittedChanges;
  // 固定到本次比较的提交，供图片预览复用同一基准，避免分支移动后读到其它版本。
  let targetDiffBase = targetHead;
  if (hasTargetCommittedChanges) {
    try {
      // 分叉场景以共同祖先为基准，避免把 Main 独有提交混入 Target Diff。
      targetDiffBase = await runGit(repoPath, ['merge-base', sourceHead, targetHead]);
    } catch {
      // 无共同祖先时没有三点语义可用，退回 Source 作为比较基准。
      targetDiffBase = sourceHead;
    }
  }

  // 2. 检查 Target 工作区自身的未提交/未跟踪改动。
  // target 为分支时没有工作区可比，恒跳过，uncommitted 语义整体不可用
  let uncommittedData = { files: [] };
  if (targetIsWorktree) {
    uncommittedData = await getUncommittedDiff(targetInfo.worktree.path);
  }
  const uncommittedFiles = uncommittedData.files || [];
  const hasUncommitted = uncommittedFiles.length > 0;

  // 3. 计算【仅已提交】(committed) 的 diff（ref 级计算，与 worktree/branch 无关）
  let committedDiff = '';
  if (hasTargetCommittedChanges) {
    try {
      committedDiff = await runGit(repoPath, ['diff', '-p', '-U3', targetDiffBase, targetHead]);
    } catch (err) {
      committedDiff = `获取 Diff 失败: ${err.message}`;
    }
  }
  const committedFileMap = splitDiffByFiles(committedDiff);
  const committedFiles = [];
  try {
    const numstatOut = hasTargetCommittedChanges
      ? await runGit(repoPath, ['diff', '--numstat', targetDiffBase, targetHead])
      : '';
    for (const line of numstatOut.split('\n')) {
      if (!line.trim()) continue;
      const [added, deleted, filePath] = line.split('\t');
      const isImg = isImageFile(filePath);
      const isBin = isImg || added === '-' || deleted === '-';
      committedFiles.push({
        filePath,
        status: 'M',
        added: isBin ? 0 : (added === '-' ? 0 : parseInt(added, 10)),
        deleted: isBin ? 0 : (deleted === '-' ? 0 : parseInt(deleted, 10)),
        isBinary: isBin,
        isImage: isImg,
        diffChunk: committedFileMap[filePath] || ''
      });
    }
  } catch {}

  const hasCommitted = committedFiles.length > 0;

  // 4. 计算【全量：已提交 + 未提交 + untracked】(all)。
  //    - target 为 worktree：保持原行为，在目标 worktree cwd 下执行 `git diff <base>`
  //      （隐含把工作区算进来，领先分支以共同祖先为基准；落后分支以自身 HEAD 为基准，
  //      只保留本地未提交修改），并把 untracked 补入；
  //    - target 为 branch：没有工作区可比，等价于在 repoPath 下执行
  //      `git diff <base> <targetHead>`，结果与 committed 完全一致，直接复用。
  let allFiles = [];
  if (targetIsWorktree) {
    try {
      const allNumstat = await runGit(targetInfo.worktree.path, ['diff', targetDiffBase, '--numstat']);
      const allDiffRaw = await runGit(targetInfo.worktree.path, ['diff', targetDiffBase, '-p', '-U3']);
      const allDiffMap = splitDiffByFiles(allDiffRaw);
      const seenAll = new Set();

      for (const line of allNumstat.split('\n')) {
        if (!line.trim()) continue;
        const [added, deleted, filePath] = line.split('\t');
        seenAll.add(filePath);
        const isImg = isImageFile(filePath);
        const isBin = isImg || added === '-' || deleted === '-';
        allFiles.push({
          filePath,
          status: 'M',
          added: isBin ? 0 : (added === '-' ? 0 : parseInt(added, 10)),
          deleted: isBin ? 0 : (deleted === '-' ? 0 : parseInt(deleted, 10)),
          isBinary: isBin,
          isImage: isImg,
          diffChunk: allDiffMap[filePath] || ''
        });
      }

      // 把 untracked 补入 allFiles
      if (uncommittedFiles) {
        for (const uf of uncommittedFiles) {
          if (uf.status === '?' && !seenAll.has(uf.filePath)) {
            allFiles.push(uf);
          }
        }
      }
    } catch {
      allFiles = committedFiles;
    }
  } else {
    allFiles = committedFiles;
  }

  // 5. 决定有效模式 (有效优先级策略)
  // 用户指定了有效模式则优先遵从；若未指定或自动判断：
  // 优先级 1: uncommitted (仅未提交以及 untracked，如果有的话)
  // 优先级 2: all (提交和未提交以及 untracked)
  // 优先级 3: committed (仅含已提交)
  // target 为分支时 'uncommitted' 恒不可用，视同无效模式走自动判定（只会落在 committed）
  let effectiveMode = requestedMode;
  const modeUsable = Boolean(effectiveMode)
    && ['uncommitted', 'all', 'committed'].includes(effectiveMode)
    && (targetIsWorktree || effectiveMode !== 'uncommitted');
  if (!modeUsable) {
    if (targetIsWorktree && hasUncommitted) {
      effectiveMode = 'uncommitted';
    } else if (targetIsWorktree && (hasCommitted || allFiles.length > 0)) {
      effectiveMode = 'all';
    } else {
      effectiveMode = 'committed';
    }
  }

  // 根据 effectiveMode 选定输出的 files 列表
  let activeFiles = [];
  if (effectiveMode === 'uncommitted') {
    activeFiles = uncommittedFiles;
  } else if (effectiveMode === 'all') {
    activeFiles = allFiles;
  } else {
    activeFiles = committedFiles;
  }

  return {
    source: sourceInfo.kind === 'worktree' ? buildWorktreeMeta(sourceInfo.worktree) : buildBranchMeta(sourceInfo),
    target: targetInfo.kind === 'worktree' ? buildWorktreeMeta(targetInfo.worktree) : buildBranchMeta(targetInfo),
    baseRevision: effectiveMode === 'uncommitted' ? uncommittedData.baseRevision : targetDiffBase,
    ahead,
    behind,
    historyAhead,
    historyBehind,
    isCommittedContentEqual,
    contentEquivalent: comparison.contentEquivalent,
    mergeType: comparison.mergeType,
    historicalIntegration: comparison.historicalIntegration,
    effectiveMode,
    modesAvailable: {
      uncommitted: hasUncommitted,
      all: allFiles.length > 0,
      committed: hasCommitted
    },
    counts: {
      uncommitted: uncommittedFiles.length,
      all: allFiles.length,
      committed: committedFiles.length
    },
    files: activeFiles
  };
}

/**
 * 获取两个 Worktree 之间或目标工作区的 Diff（兼容入口）。
 * 三种模式与自动回退语义见 getRefDiff；本函数是 worktree 选择器下的委托包装，
 * 除 source/target 元数据新增 kind 字段外，公开行为与泛化前完全一致，
 * 确保 /api/diff-worktrees 与现有前端零改动兼容。
 */
export async function getWorktreeDiff(repoPath, sourcePath, targetPath, requestedMode = null) {
  return getRefDiff(
    repoPath,
    { kind: 'worktree', value: sourcePath },
    { kind: 'worktree', value: targetPath },
    requestedMode
  );
}

/**
 * 比较工作区和暂存区的本地变更，并补充未跟踪文件。
 * @param {string} worktreePath - 工作区路径
 * @returns {Promise<object>} 文件 Diff、基准对象及变更统计
 */
export async function getUncommittedDiff(worktreePath) {
  try {
    const stat = await fs.stat(worktreePath);
    if (!stat.isDirectory()) throw new Error('Worktree 路径不存在');
  } catch {
    throw new Error('Worktree 路径不存在或不可读');
  }

  const statusOutput = await runGit(worktreePath, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind']);
  const statusLines = statusOutput.split('\n');
  const branchOidPrefix = '# branch.oid ';
  const branchOid = statusLines.find(line => line.startsWith(branchOidPrefix))?.slice(branchOidPrefix.length);
  const isInitial = branchOid === '(initial)';
  // 首次提交前没有 HEAD。按仓库的对象格式计算空树哈希，无需向对象库写入。
  const baseRevision = isInitial
    ? await runGit(worktreePath, ['hash-object', '-t', 'tree', '--stdin'], '')
    : branchOid || 'HEAD';
  // 让统计与补丁使用同样的非 ASCII 路径表示，供下方按路径匹配。
  const diffArgs = ['-c', 'core.quotepath=false', 'diff'];

  let numstatOut = '';
  try {
    numstatOut = await runGit(worktreePath, [...diffArgs, '--numstat', baseRevision, '--']);
  } catch {}

  let rawDiff = '';
  try {
    rawDiff = await runGit(worktreePath, [...diffArgs, '-p', '-U3', baseRevision, '--']);
  } catch (err) {
    rawDiff = `获取未提交 Diff 失败: ${err.message}`;
  }

  // 按文件拆分 diff 内容
  const fileDiffMap = splitDiffByFiles(rawDiff);

  const files = [];
  const processedFiles = new Set();

  if (numstatOut) {
    for (const line of numstatOut.split('\n')) {
      if (!line.trim()) continue;
      const [added, deleted, filePath] = line.split('\t');
      processedFiles.add(filePath);
      const isImg = isImageFile(filePath);
      const isBin = isImg || added === '-' || deleted === '-';
      files.push({
        filePath,
        status: isInitial ? 'A' : 'M',
        added: isBin ? 0 : (added === '-' ? 0 : parseInt(added, 10)),
        deleted: isBin ? 0 : (deleted === '-' ? 0 : parseInt(deleted, 10)),
        isBinary: isBin,
        isImage: isImg,
        diffChunk: fileDiffMap[filePath] || ''
      });
    }
  }

  // 排除 verification/ 目录（测试验收/截图等过程文件）及常见的本地构建或工具链临时目录
  const IGNORED_UNTRACKED_PREFIXES = ['verification/', '.verification/', '.playwright/', '.cypress/'];

  try {
    // 用 NUL 分隔的原始路径读盘，避免 Git 转义非 ASCII 字符或丢失文件名中的空白。
    const untrackedRaw = await runGitRaw(worktreePath, ['ls-files', '--others', '--exclude-standard', '-z']);
    for (const filePath of untrackedRaw.toString('utf8').split('\0')) {
      if (!filePath || processedFiles.has(filePath)) continue;
      if (IGNORED_UNTRACKED_PREFIXES.some(prefix => filePath.startsWith(prefix))) continue;
      processedFiles.add(filePath);
      
      const isImg = isImageFile(filePath);
      let addedLines = 0;
      let newContent = '';
      let isBin = isImg;

      if (!isImg) {
        try {
          const full = path.join(worktreePath, filePath);
          const st = await fs.stat(full);
          if (st.size < 512 * 1024) { // 小于 512KB 读取
            const content = await fs.readFile(full, 'utf-8');
            if (content.includes('\0')) {
              isBin = true;
            } else {
              const lines = content.split('\n');
              addedLines = lines.length;
              newContent = lines.map(l => '+' + l).join('\n');
            }
          } else {
            isBin = true;
          }
        } catch {}
      }

      const customChunk = (isImg || isBin)
        ? `Binary file ${filePath} has been added\n`
        : `diff --git a/${filePath} b/${filePath}\nnew file mode 100644\n--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${addedLines} @@\n${newContent}\n`;

      files.push({
        filePath,
        status: '?',
        added: (isImg || isBin) ? 0 : addedLines,
        deleted: 0,
        isBinary: isImg || isBin,
        isImage: isImg,
        diffChunk: customChunk
      });
    }
  } catch {}

  let totalAdded = 0;
  let totalDeleted = 0;
  files.forEach(f => {
    if (!f.isBinary) {
      totalAdded += f.added || 0;
      totalDeleted += f.deleted || 0;
    }
  });

  return {
    worktreePath,
    baseRevision,
    totalFiles: files.length,
    totalAdded,
    totalDeleted,
    statusCount: statusLines.filter(line => line && !line.startsWith('# ')).length,
    files
  };
}

/**
 * 提交列表和领先/落后徽标必须使用相同的顶点与基准。分支入口可能在另一工作区
 * 执行，不能根据调用目录决定归属。显式传入的 Diff / MR 基准始终优先。
 */
async function resolveHistoryRefs(worktreePath, options) {
  // 两个入口共用同一套引用校验。允许中文等本地分支名，拒绝选项及范围表达式。
  for (const key of ['base', 'ref']) {
    const value = options[key];
    if (value && (typeof value !== 'string' || !/^(?!-)[\p{L}\p{M}\p{N}_/.-]+$/u.test(value) || value.includes('..'))) {
      throw Object.assign(new Error(`${key} 参数包含非法字符`), { statusCode: 400 });
    }
  }
  const context = await getComparisonContext(worktreePath);
  const realPath = await toRealPathSafe(worktreePath);
  const paths = await Promise.all(context.worktrees.map(wt => toRealPathSafe(wt.path)));
  const current = context.worktrees[paths.indexOf(realPath)];
  const branch = options.ref || current?.branch || 'HEAD';
  // 优先解析本地分支。分支与标签同名时，Git 对短名称的默认解释可能指向另一个版本。
  async function readCommit(ref) {
    return runGit(worktreePath, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).catch(() => null);
  }
  const head = options.ref ? await readCommit(`refs/heads/${branch}`) || await readCommit(branch)
    : current?.head || await readCommit('HEAD');
  if (!head) throw Object.assign(new Error('指定的分支不存在'), { statusCode: 404 });
  const resolved = options.base ? null : await context.resolve(options.ref || current?.branch, head);
  const base = options.base || resolved.baseBranch;
  const baseRef = resolved?.baseHead || await readCommit(`refs/heads/${base}`) || await readCommit(base)
    || (!base.startsWith('origin/') ? await readCommit(`refs/remotes/origin/${base}`) : null);
  return { branch, head, base, baseRef };
}

/**
 * 获取指定 worktree 的提交记录
 * @param {string} worktreePath - worktree 绝对路径
 * @param {object} options
 * @param {number} [options.limit=30] - 返回条数 (1-100)
 * @param {number} [options.offset=0] - 偏移量
 * @param {string} [options.base] - 基准分支，缺省使用目标分支所属基准
 * @param {string} [options.author] - 按作者过滤 (直通 git --author)
 * @param {string} [options.since] - 起始时间过滤 (直通 git --since, ISO 日期或日期时间)
 * @param {string} [options.until] - 结束时间过滤 (直通 git --until, ISO 日期或日期时间)
 * @param {string} [options.grep] - 按提交说明关键词过滤 (字面匹配, 不作正则解析)
 * @param {string} [options.ref] - 分支查看模式：以该引用（分支名）为提交列表顶点，
 *        取代 worktree 当前分支；用于分支列表直接查看任意分支的提交记录
 */
export async function getWorktreeCommits(worktreePath, options = {}) {
  const limit = Math.min(Math.max(parseInt(options.limit, 10) || 30, 1), 100);
  const offset = Math.max(parseInt(options.offset, 10) || 0, 0);
  const requestedFullHistory = options.fullHistory === true
    || options.fullHistory === 'true'
    || options.fullHistory === '1';

  // 0. 路径安全校验: 必须为存在的绝对路径目录 (防止 ENOENT 透传为 500)
  if (!worktreePath || !path.isAbsolute(worktreePath)) {
    throw Object.assign(new Error('worktree 路径必须为绝对路径'), { statusCode: 400 });
  }
  // 过滤参数白名单校验: 全部可选, 缺省时行为与原来完全一致。
  // author/grep 为自由文本, 原始值禁止换行/NUL(防注入), trim 后禁止空值/超长/'-' 开头(防 flag 注入)。
  // since/until 限定为数值范围合法的 ISO 日期或日期时间, 避免任意字符串透传给 git 解析。
  const ISO_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})([ T](\d{2}):(\d{2})(:(\d{2}))?)?$/;
  const commitFilters = {};

  if (options.author !== undefined && options.author !== null) {
    if (typeof options.author !== 'string' || /[\n\r\0]/.test(options.author)) {
      throw Object.assign(new Error('author 参数不合法'), { statusCode: 400 });
    }
    const author = options.author.trim();
    if (author.length < 1 || author.length > 200 || author.startsWith('-')) {
      throw Object.assign(new Error('author 参数不合法'), { statusCode: 400 });
    }
    commitFilters.author = author;
  }

  if (options.grep !== undefined && options.grep !== null) {
    if (typeof options.grep !== 'string' || /[\n\r\0]/.test(options.grep)) {
      throw Object.assign(new Error('grep 参数不合法'), { statusCode: 400 });
    }
    const grep = options.grep.trim();
    if (grep.length < 1 || grep.length > 200 || grep.startsWith('-')) {
      throw Object.assign(new Error('grep 参数不合法'), { statusCode: 400 });
    }
    commitFilters.grep = grep;
  }

  for (const [key, rawValue] of [['since', options.since], ['until', options.until]]) {
    if (rawValue === undefined || rawValue === null) continue;
    const value = typeof rawValue === 'string' ? rawValue.trim() : '';
    const match = typeof rawValue === 'string' ? ISO_DATETIME_RE.exec(value) : null;
    let valid = false;
    if (match) {
      // 纯格式正则放得过宽(如 2026-13-99), 必须再校验各段数值范围
      const [, , month, day, , hour, minute, , second] = match;
      valid = Number(month) >= 1 && Number(month) <= 12
        && Number(day) >= 1 && Number(day) <= 31
        && (hour === undefined
          || (Number(hour) <= 23 && Number(minute) <= 59 && (second === undefined || Number(second) <= 59)));
    }
    if (!valid) {
      throw Object.assign(new Error(`${key} 参数不合法`), { statusCode: 400 });
    }
    commitFilters[key] = value;
  }

  // 把过滤参数转成 rev-list 与 log 共用的 flag: 两处必须一致,
  // 否则 totalCommits(计数) 与分页/hasMore(列表) 会错位。
  // grep 固定加 --fixed-strings, 按字面匹配, 避免用户输入被当作正则导致 git 报错。
  const filterFlags = [];
  if (commitFilters.author) filterFlags.push(`--author=${commitFilters.author}`);
  if (commitFilters.grep) filterFlags.push(`--grep=${commitFilters.grep}`, '--fixed-strings');
  if (commitFilters.since) filterFlags.push(`--since=${commitFilters.since}`);
  if (commitFilters.until) filterFlags.push(`--until=${commitFilters.until}`);

  try {
    const stat = await fs.stat(worktreePath);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    throw Object.assign(new Error('指定的 worktree 路径不存在'), { statusCode: 404 });
  }

  const { branch, head, base, baseRef } = await resolveHistoryRefs(worktreePath, options);
  // 各基准默认展示完整历史。功能分支的基准不可解析时，不能回退到整条历史。
  const isBaseWorktree = branch === base;
  const isFullHistory = isBaseWorktree || requestedFullHistory;
  const baseAvailable = Boolean(baseRef);
  let revRange = isFullHistory ? head : null;
  if (!isFullHistory && baseAvailable) {
    const comparison = await getUnifiedRefComparison(worktreePath, baseRef, head, { includeHistorical: true });
    if (comparison.hasUniqueCommittedChanges) revRange = `${baseRef}..${head}`;
  }

  // 4. 获取提交总数
  let totalCommits = 0;
  if (revRange) {
    try {
      const countOutput = await runGit(worktreePath, ['rev-list', '--count', ...filterFlags, revRange]);
      totalCommits = parseInt(countOutput, 10) || 0;
    } catch {
      totalCommits = 0;
    }
  }

  // 5. 获取提交列表
  const delimiter = '---COMMIT_END_X---';
  const format = `%H%n%h%n%an%n%ae%n%aI%n%cr%n%s%n%b%n${delimiter}`;
  let rawLogs = '';
  if (revRange) {
    try {
      rawLogs = await runGit(worktreePath, [
        'log',
        ...filterFlags,
        revRange,
        `--format=${format}`,
        `--skip=${offset}`,
        `--max-count=${limit}`
      ]);
    } catch {
      rawLogs = '';
    }
  }

  const commits = [];
  if (rawLogs.trim()) {
    const rawChunks = rawLogs.split(delimiter);
    for (const chunk of rawChunks) {
      const trimmed = chunk.trim();
      if (!trimmed) continue;
      const [cHash, shortHash, author, authorEmail, date, relativeTime, subject, ...bodyLines] = trimmed.split('\n');
      commits.push({
        hash: cHash || '',
        shortHash: shortHash || (cHash ? cHash.slice(0, 7) : ''),
        author: author || '',
        authorEmail: authorEmail || '',
        date: date || '',
        relativeTime: relativeTime || '',
        subject: subject || '',
        body: bodyLines.join('\n').trim()
      });
    }
  }

  return {
    ok: true,
    worktreePath,
    branch: branch || 'HEAD',
    head,
    base,
    baseAvailable,
    isFullHistory,
    isMainHistory: isBaseWorktree,
    totalCommits,
    returnedCount: commits.length,
    hasMore: offset + commits.length < totalCommits,
    commits
  };
}

/**
 * 获取指定 worktree 相对基准分支的领先/落后提交数
 * @param {string} worktreePath - worktree 绝对路径
 * @param {object} options
 * @param {string} [options.base] - 基准分支，缺省使用目标分支所属基准
 * @param {string} [options.ref] - 分支查看模式：统计该引用（而非 worktree 当前 HEAD）相对基准的领先/落后
 * @returns {Promise<object>} 基准可解析时 baseAvailable=true 且 ahead/behind 为数字；
 *          基准不可解析时不抛错，返回 baseAvailable=false 且 ahead/behind 为 null，由前端隐藏徽章
 */
export async function getWorktreeAheadBehind(worktreePath, options = {}) {
  // 0. 路径与 base/ref 参数校验，风格与 getWorktreeCommits 保持一致 (防止 ENOENT 透传为 500)
  if (!worktreePath || !path.isAbsolute(worktreePath)) {
    throw Object.assign(new Error('worktree 路径必须为绝对路径'), { statusCode: 400 });
  }
  try {
    const stat = await fs.stat(worktreePath);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    throw Object.assign(new Error('指定的 worktree 路径不存在'), { statusCode: 404 });
  }

  const { branch: worktreeBranch, base, baseRef, head: targetRef } = await resolveHistoryRefs(worktreePath, options);
  if (!baseRef) {
    return {
      ok: true,
      worktreePath,
      baseBranch: base,
      worktreeBranch,
      baseAvailable: false,
      ahead: null,
      behind: null
    };
  }

  // 4. 统一计算历史计数与有效领先/落后结论，确保提交抽屉、Diff 和列表口径一致。
  const comparison = await getUnifiedRefComparison(worktreePath, baseRef, targetRef, {
    includeHistorical: true
  });

  const result = {
    ok: true,
    worktreePath,
    baseBranch: base,
    worktreeBranch,
    baseAvailable: true,
    ahead: comparison.ahead,
    behind: comparison.behind,
    historyAhead: comparison.historyAhead,
    historyBehind: comparison.historyBehind
  };

  // contentEquivalent 表示目标没有需要合并的独有提交；mergeType 便于前端解释
  // squash、cherry-pick、revert 等非祖先关系。
  result.contentEquivalent = comparison.contentEquivalent;
  result.mergeType = comparison.mergeType;
  result.hasUniqueCommittedChanges = comparison.hasUniqueCommittedChanges;
  result.historicalIntegration = comparison.historicalIntegration;

  return result;
}


/**
 * 获取指定提交的详情（元信息 + 逐文件变更统计）
 * @param {string} worktreePath - worktree 绝对路径
 * @param {string} sha - 提交 SHA（7-40 位十六进制）
 * @returns {Promise<object>} 含 hash/author/body/parents/isMerge/filesChanged/insertions/deletions/files 等字段
 */
export async function getCommitDetail(worktreePath, sha) {
  // 校验顺序与错误风格保持和 getWorktreeCommits 一致：路径 -> 目录存在性
  if (!worktreePath || !path.isAbsolute(worktreePath)) {
    throw Object.assign(new Error('worktree 路径必须为绝对路径'), { statusCode: 400 });
  }
  // sha 只放行十六进制，杜绝把 git 选项或任意字符串当作参数拼进去
  if (!sha || !/^[0-9a-fA-F]{7,40}$/.test(sha)) {
    throw Object.assign(new Error('sha 参数不合法'), { statusCode: 400 });
  }
  try {
    const stat = await fs.stat(worktreePath);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    throw Object.assign(new Error('指定的 worktree 路径不存在'), { statusCode: 404 });
  }

  // 校验提交确实存在，同时把短 SHA / tag 对象统一解析为完整提交 SHA
  let resolvedSha = '';
  try {
    resolvedSha = await runGit(worktreePath, ['rev-parse', '--verify', `${sha}^{commit}`]);
  } catch {
    throw Object.assign(new Error('指定的提交不存在'), { statusCode: 404 });
  }

  // 元信息：%P 后接 %b 再接自定义分隔符，保证正文含空行/多段时按行切分不串位
  const metaDelimiter = '---COMMIT_DETAIL_END_X---';
  const metaFormat = `%H%n%h%n%an%n%ae%n%aI%n%cr%n%s%n%P%n%b%n${metaDelimiter}`;
  const metaOutput = await runGit(worktreePath, ['show', '-s', `--format=${metaFormat}`, resolvedSha]);
  const metaLines = metaOutput.split(metaDelimiter)[0].split('\n');
  const [cHash, shortHash, author, authorEmail, date, relativeTime, subject, parentLine] = metaLines;
  // 第 8 行之后到分隔符之间的内容是完整正文（格式化时末尾多出一个换行，trim 掉）
  const body = metaLines.slice(8).join('\n').trim();
  const parents = (parentLine || '').split(/\s+/).filter(Boolean);
  const isMerge = parents.length >= 2;

  // 文件统计：--root 保证根提交（首次提交）也产出统计。
  // 注意：方案对 merge 的契约是"对第一父提交做 diff"，但实测 git 2.50 下
  // diff-tree --first-parent 对 merge 无输出、-m --first-parent 又不去重，
  // 因此对 merge 改用显式区间 <sha>^1 <sha>，与该契约等价且跨版本行为稳定。
  const diffArgs = ['diff-tree', '--root', '--numstat', '--stat'];
  if (isMerge) {
    diffArgs.push(`${resolvedSha}^1`, resolvedSha);
  } else {
    diffArgs.push(resolvedSha);
  }
  let statOutput = '';
  try {
    statOutput = await runGit(worktreePath, diffArgs);
  } catch {
    // 统计失败不阻断详情返回，降级为空统计
    statOutput = '';
  }

  // 输出布局：可选的 commit SHA 行 -> 逐文件 numstat 行(add\tdelete\tpath) -> --stat 汇总块
  const files = [];
  let summary = null;
  const numstatRe = /^(\d+|-)\t(\d+|-)\t(.+)$/;
  const summaryRe = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/;
  for (const line of statOutput.split('\n')) {
    if (!line) continue;
    const numstatMatch = line.match(numstatRe);
    if (numstatMatch) {
      // added/deleted 为 '-' 表示二进制文件，计数记 0 并打 isBinary 标记
      const isBinary = numstatMatch[1] === '-' || numstatMatch[2] === '-';
      files.push({
        filePath: numstatMatch[3],
        added: isBinary ? 0 : (parseInt(numstatMatch[1], 10) || 0),
        deleted: isBinary ? 0 : (parseInt(numstatMatch[2], 10) || 0),
        isBinary
      });
      continue;
    }
    const summaryMatch = line.match(summaryRe);
    if (summaryMatch) {
      summary = {
        filesChanged: parseInt(summaryMatch[1], 10) || 0,
        insertions: summaryMatch[2] === undefined ? 0 : (parseInt(summaryMatch[2], 10) || 0),
        deletions: summaryMatch[3] === undefined ? 0 : (parseInt(summaryMatch[3], 10) || 0)
      };
    }
  }

  // 汇总以 --stat 汇总行为准（git 自己处理了二进制文件），解析失败时用 numstat 求和兜底
  const filesChanged = summary ? summary.filesChanged : files.length;
  const insertions = summary ? summary.insertions : files.reduce((sum, f) => sum + f.added, 0);
  const deletions = summary ? summary.deletions : files.reduce((sum, f) => sum + f.deleted, 0);

  return {
    ok: true,
    worktreePath,
    hash: cHash || resolvedSha,
    shortHash: shortHash || (cHash ? cHash.slice(0, 7) : ''),
    author: author || '',
    authorEmail: authorEmail || '',
    date: date || '',
    relativeTime: relativeTime || '',
    subject: subject || '',
    body,
    parents,
    isMerge,
    filesChanged,
    insertions,
    deletions,
    files
  };
}

/**
 * 获取单条提交的逐文件文本 Diff（供提交详情面板的「查看 Diff」使用）。
 * 校验顺序与 merge/根提交的 diff 策略和 getCommitDetail 完全一致：
 * - 普通/根提交用 `diff-tree --root`（--root 保证首次提交也有输出）
 * - merge 提交用显式区间 <sha>^1 <sha>，等价于"对第一父提交做 diff"，
 *   原因同 getCommitDetail：diff-tree --first-parent 对 merge 无输出且跨版本行为不稳
 */
export async function getCommitDiff(worktreePath, sha) {
  // 校验顺序与错误风格和 getCommitDetail 一致：绝对路径 400 -> sha 正则 400 -> 目录 404 -> 提交 404
  if (!worktreePath || !path.isAbsolute(worktreePath)) {
    throw Object.assign(new Error('worktree 路径必须为绝对路径'), { statusCode: 400 });
  }
  // sha 只放行十六进制，杜绝把 git 选项或任意字符串当作参数拼进去
  if (!sha || !/^[0-9a-fA-F]{7,40}$/.test(sha)) {
    throw Object.assign(new Error('sha 参数不合法'), { statusCode: 400 });
  }
  try {
    const stat = await fs.stat(worktreePath);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    throw Object.assign(new Error('指定的 worktree 路径不存在'), { statusCode: 404 });
  }

  let resolvedSha = '';
  try {
    resolvedSha = await runGit(worktreePath, ['rev-parse', '--verify', `${sha}^{commit}`]);
  } catch {
    throw Object.assign(new Error('指定的提交不存在'), { statusCode: 404 });
  }

  // 父提交数量决定 diff 策略：0 个为根提交，>=2 个为 merge 提交
  const parentLine = await runGit(worktreePath, ['show', '-s', '--format=%P', resolvedSha]);
  const isMerge = (parentLine || '').trim().split(/\s+/).filter(Boolean).length >= 2;

  // core.quotepath=false 让 numstat 与 diff --git 头对非 ASCII 文件名都不加引号，
  // 保证按文件路径把 diff 拆分结果和 numstat 统计对得上
  const quotedPathArgs = ['-c', 'core.quotepath=false'];
  const rangeArgs = isMerge ? [`${resolvedSha}^1`, resolvedSha] : ['--root', resolvedSha];

  // 完整 unified diff，-U3 上下文与既有 formatDiffLines 渲染管线保持一致
  let rawDiff = '';
  try {
    rawDiff = await runGit(worktreePath, [...quotedPathArgs, 'diff-tree', '-p', '-U3', ...rangeArgs]);
  } catch {
    // diff 获取失败时按无文本差异处理，保持 200 与空列表，不阻断面板展示
    rawDiff = '';
  }
  if (!rawDiff.trim()) {
    // 空提交或无实际变化：仍返回 200，files 为空数组
    return { ok: true, worktreePath, sha: resolvedSha, isMerge, files: [] };
  }

  // 逐文件 +/- 行数统计（merge 时同样对第一父的区间取）
  let numstatOutput = '';
  try {
    numstatOutput = await runGit(worktreePath, [...quotedPathArgs, 'diff-tree', '--numstat', ...rangeArgs]);
  } catch {
    // 统计失败不阻断 diff 展示，降级为按 diff 拆分结果补齐
    numstatOutput = '';
  }

  const fileDiffMap = splitDiffByFiles(rawDiff);
  const files = [];
  const seenPaths = new Set();
  // numstat 行格式：added\tdeleted\tpath，'-' 表示二进制文件
  const numstatRe = /^(\d+|-)\t(\d+|-)\t(.+)$/;
  for (const line of numstatOutput.split('\n')) {
    if (!line) continue;
    const match = line.match(numstatRe);
    if (!match) continue;
    const filePath = match[3];
    seenPaths.add(filePath);
    const isBinary = match[1] === '-' || match[2] === '-';
    files.push({
      filePath,
      added: isBinary ? 0 : (parseInt(match[1], 10) || 0),
      deleted: isBinary ? 0 : (parseInt(match[2], 10) || 0),
      isBinary,
      isImage: isImageFile(filePath),
      // 二进制文件的 diff 段只有 "Binary files differ" 头，没有可渲染文本，按契约给空串
      diffChunk: isBinary ? '' : (fileDiffMap[filePath] || '')
    });
  }

  // numstat 失败或个别文件缺失统计时，按 diff 拆分结果补齐条目，保证文件不丢
  for (const filePath of Object.keys(fileDiffMap)) {
    if (seenPaths.has(filePath)) continue;
    files.push({
      filePath,
      added: 0,
      deleted: 0,
      isBinary: false,
      isImage: isImageFile(filePath),
      diffChunk: fileDiffMap[filePath]
    });
  }

  return {
    ok: true,
    worktreePath,
    sha: resolvedSha,
    isMerge,
    files
  };
}

/**
 * 从 runGit 抛出的错误信息中提取一句话失败摘要。
 * promisify(execFile) 失败时的 err.message 形如
 * "Command failed: git cherry-pick xxx\n<git stderr 多行输出>"，
 * 优先取 CONFLICT/error:/fatal: 开头的关键行；取不到时回退为第二条非空行
 * （第一条通常是命令回显）。超长摘要截断到 200 字符，避免刷爆前端 alert。
 * @param {string} rawMessage - runGit 抛出的原始错误信息
 * @returns {string} 单行中文场景友好的失败摘要
 */
function summarizeGitFailure(rawMessage) {
  const lines = String(rawMessage || '').split('\n').map(l => l.trim()).filter(Boolean);
  const keyLine = lines.find(l => /^(CONFLICT|error:|fatal:)/i.test(l));
  const summary = keyLine || lines[1] || lines[0] || '未知原因';
  return summary.length > 200 ? `${summary.slice(0, 200)}...` : summary;
}

/**
 * 对指定 worktree 的当前分支执行 cherry-pick 或 revert 写操作。
 *
 * 校验链与 getCommitDetail 完全一致：action 白名单 400 -> 绝对路径 400 ->
 * sha 正则 400 -> 目录 404 -> rev-parse 验证 404。
 *
 * 执行失败（含冲突）时必须现场回滚：cherry-pick 失败执行 `git cherry-pick --abort`，
 * revert 失败执行 `git revert --abort`，本工具绝不留下半完成的 sequencer 状态；
 * 回滚抛 409 中文错误（含失败原因摘要），abort 自身失败且工作区仍有残留时
 * 在错误信息中额外提醒用户手动处理。
 * @param {string} worktreePath - worktree 绝对路径（写操作作用于其当前分支）
 * @param {string} action - 仅允许 'cherry-pick' | 'revert'
 * @param {string} sha - 目标提交 SHA（7-40 位十六进制，接受短 SHA）
 * @returns {Promise<object>} { ok, action, sha: 完整 SHA, newHead: 操作后的 HEAD }
 */
export async function commitAction(worktreePath, action, sha) {
  // action 白名单前置：两种写操作之外一律拒绝，防止任意 git 子命令被拼进参数
  if (action !== 'cherry-pick' && action !== 'revert') {
    throw Object.assign(new Error('action 参数不合法'), { statusCode: 400 });
  }
  // 以下校验顺序与错误风格和 getCommitDetail 保持一致
  if (!worktreePath || !path.isAbsolute(worktreePath)) {
    throw Object.assign(new Error('worktree 路径必须为绝对路径'), { statusCode: 400 });
  }
  // sha 只放行十六进制，杜绝把 git 选项或任意字符串当作参数拼进去
  if (!sha || !/^[0-9a-fA-F]{7,40}$/.test(sha)) {
    throw Object.assign(new Error('sha 参数不合法'), { statusCode: 400 });
  }
  try {
    const stat = await fs.stat(worktreePath);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    throw Object.assign(new Error('指定的 worktree 路径不存在'), { statusCode: 404 });
  }

  // 校验提交确实存在，同时把短 SHA 统一解析为完整提交 SHA
  let resolvedSha = '';
  try {
    resolvedSha = await runGit(worktreePath, ['rev-parse', '--verify', `${sha}^{commit}`]);
  } catch {
    throw Object.assign(new Error('指定的提交不存在'), { statusCode: 404 });
  }

  const isCherryPick = action === 'cherry-pick';

  // 语义前置校验：cherry-pick 一个已在目标分支历史中的提交、或 revert 一个不在
  // 目标分支历史中的提交，都是用户对作用目标的误判（典型场景：在提交来源 worktree
  // 上 pick 自己的提交），直接 409 中文提示，避免落到 git 层的空提交/报错
  let isAncestor = false;
  try {
    await runGit(worktreePath, ['merge-base', '--is-ancestor', resolvedSha, 'HEAD']);
    isAncestor = true;
  } catch {
    // 退出码非 0 即非祖先，按 false 处理
  }
  if (isCherryPick && isAncestor) {
    throw Object.assign(new Error('该提交已在目标分支上，无需 Cherry-pick（如需应用到其他分支，请在目标工作区选择器中切换目标）'), { statusCode: 409 });
  }
  if (!isCherryPick && !isAncestor) {
    throw Object.assign(new Error('该提交不在目标分支历史中，无法 Revert（Revert 只能撤销当前分支上已存在的提交）'), { statusCode: 409 });
  }

  // revert 用 --no-edit 跳过交互式编辑器；abort 参数与执行参数一一对应
  const actionArgs = isCherryPick
    ? ['cherry-pick', resolvedSha]
    : ['revert', '--no-edit', resolvedSha];
  const abortArgs = isCherryPick
    ? ['cherry-pick', '--abort']
    : ['revert', '--abort'];

  try {
    await runGit(worktreePath, actionArgs);
  } catch (err) {
    // 执行失败（含冲突）时现场回滚，把仓库恢复到操作前的干净状态
    let rollbackNote = '已恢复仓库原状';
    try {
      await runGit(worktreePath, abortArgs);
    } catch {
      // abort 失败不代表现场一定脏（如无进行中的 sequencer），再核实工作区是否真有残留，
      // 只有确实残留未恢复改动时才提醒用户手动处理，避免误报
      let dirty = true;
      try {
        dirty = (await runGit(worktreePath, ['status', '--porcelain'])).length > 0;
      } catch {}
      if (dirty) {
        rollbackNote = `自动回滚（git ${abortArgs.join(' ')}）失败，工作区仍有未恢复的改动，请手动执行 git ${abortArgs.join(' ')} 或手工还原现场`;
      }
    }
    throw Object.assign(
      new Error(`${action} 执行失败（${rollbackNote}）：${summarizeGitFailure(err.message)}`),
      { statusCode: 409 }
    );
  }

  const newHead = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  return { ok: true, action, sha: resolvedSha, newHead };
}

/**
 * 获取指定 worktree 的 stash 列表
 * @param {string} worktreePath - worktree 绝对路径
 * @returns {Promise<Array<{ref: string, shortHash: string, relativeTime: string, subject: string}>>}
 */
export async function getStashList(worktreePath) {
  if (!worktreePath || !path.isAbsolute(worktreePath)) {
    throw Object.assign(new Error('worktree 路径必须为绝对路径'), { statusCode: 400 });
  }
  try {
    const stat = await fs.stat(worktreePath);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    throw Object.assign(new Error('指定的 worktree 路径不存在'), { statusCode: 404 });
  }
  // %gd=stash@{n} 引用名, %h=短哈希, %cr=相对时间, %gs=stash 备注（含自定 message）
  const output = await runGit(worktreePath, ['stash', 'list', '--format=%gd%x00%h%x00%cr%x00%gs']);
  if (!output) return [];
  return output.split('\n').filter(Boolean).map(line => {
    const [ref = '', shortHash = '', relativeTime = '', subject = ''] = line.split('\0');
    return { ref, shortHash, relativeTime, subject };
  });
}

/**
 * 对指定 worktree 执行 stash 相关写操作。
 *
 * 校验链与 commitAction 一致：action 白名单 400 -> 绝对路径 400 -> 目录 404。
 * action 语义：
 * - push：git stash push -u（含未跟踪文件），message 可选；无本地改动时返回 409
 * - pop：git stash pop [stash@{n}]；冲突时 git 会保留该 stash，返回 409 并说明
 * - drop：git stash drop stash@{n}，stashRef 必须匹配 stash@{数字}
 * - discard：restore --staged + restore + clean -fd，丢弃全部未提交修改（含未跟踪文件），不可恢复
 * - restore：只还原已跟踪文件的暂存与工作区修改，保留未跟踪文件
 * - clean：只删除未跟踪文件，保留已跟踪文件的修改
 * @param {string} worktreePath - worktree 绝对路径
 * @param {string} action - 仅允许 'push' | 'pop' | 'drop' | 'discard' | 'restore' | 'clean'
 * @param {object} [extra]
 * @param {string} [extra.message] - push 的可选备注（禁换行/NUL、禁 '-' 开头、≤200 字符）
 * @param {string} [extra.stashRef] - pop/drop 的目标 stash 引用（格式 stash@{n}）
 * @param {string} [extra.targetWorktree] - pop 的目标 Worktree 路径
 * @param {string} [extra.targetBranch] - pop 的目标本地分支
 * @param {string} [extra.newWorktreePath] - 目标分支尚无 Worktree 时新建目录的绝对路径
 * @returns {Promise<object>} { ok, action, ... }
 */
export async function stashAction(worktreePath, action, extra = {}) {
  if (!['push', 'pop', 'drop', 'discard', 'restore', 'clean'].includes(action)) {
    throw Object.assign(new Error('action 参数不合法'), { statusCode: 400 });
  }
  if (!worktreePath || !path.isAbsolute(worktreePath)) {
    throw Object.assign(new Error('worktree 路径必须为绝对路径'), { statusCode: 400 });
  }
  try {
    const stat = await fs.stat(worktreePath);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    throw Object.assign(new Error('指定的 worktree 路径不存在'), { statusCode: 404 });
  }

  // pop/drop 的目标 stash 引用白名单：只允许 stash@{数字}，杜绝任意 ref 或选项注入
  const STASH_REF_RE = /^stash@\{\d+\}$/;
  if ((action === 'pop' || action === 'drop') && extra.stashRef !== undefined && extra.stashRef !== null && extra.stashRef !== '') {
    if (!STASH_REF_RE.test(extra.stashRef)) {
      throw Object.assign(new Error('stashRef 参数不合法'), { statusCode: 400 });
    }
  }

  if (action === 'push') {
    // 无本地改动时 git stash push 只打印 "No local changes to save" 且退出码为 0，
    // 无法从异常感知空操作，必须先自查工作区状态
    const dirty = await runGit(worktreePath, ['status', '--porcelain']);
    if (!dirty) {
      throw Object.assign(new Error('没有可暂存的本地改动'), { statusCode: 409 });
    }
    const args = ['stash', 'push', '-u'];
    if (extra.message !== undefined && extra.message !== null && String(extra.message).trim() !== '') {
      const message = String(extra.message);
      // 备注为自由文本：禁换行/NUL 防注入，禁 '-' 开头防被当作 git 选项
      if (/[\n\r\0]/.test(message) || message.trim().startsWith('-') || message.length > 200) {
        throw Object.assign(new Error('message 参数不合法'), { statusCode: 400 });
      }
      args.push('-m', message.trim());
    }
    try {
      await runGit(worktreePath, args);
    } catch (err) {
      // 无本地改动时 git 报 "No local changes to save"，转成 409 中文提示
      throw Object.assign(new Error(`Stash 失败：${summarizeGitFailure(err.message)}`), { statusCode: 409 });
    }
    return { ok: true, action };
  }

  if (action === 'pop') {
    if (extra.targetWorktree && extra.targetBranch) {
      throw Object.assign(new Error('只能选择一个恢复目标'), { statusCode: 400 });
    }
    const sourceRoot = await runGit(worktreePath, ['rev-parse', '--show-toplevel']);
    const worktrees = await readWorktreeList(worktreePath);
    let targetPath = worktreePath;
    let createdWorktree = false;
    if (extra.targetWorktree) {
      if (typeof extra.targetWorktree !== 'string' || !path.isAbsolute(extra.targetWorktree)) {
        throw Object.assign(new Error('目标 Worktree 路径必须为绝对路径'), { statusCode: 400 });
      }
      const targetRealPath = await toRealPathSafe(extra.targetWorktree);
      const target = await Promise.all(worktrees.map(async wt => ({ wt, realPath: await toRealPathSafe(wt.path) })))
        .then(entries => entries.find(entry => entry.realPath === targetRealPath)?.wt);
      if (!target || !target.existsOnDisk || target.isPrunable) {
        throw Object.assign(new Error('目标 Worktree 不属于当前仓库或已失联'), { statusCode: 404 });
      }
      targetPath = target.path;
    } else if (extra.targetBranch) {
      if (typeof extra.targetBranch !== 'string' || extra.targetBranch.startsWith('-') || /[\r\n\0]/.test(extra.targetBranch)) {
        throw Object.assign(new Error('目标分支参数不合法'), { statusCode: 400 });
      }
      const exists = await runGitResult(worktreePath, ['show-ref', '--verify', '--quiet', `refs/heads/${extra.targetBranch}`]);
      if (!exists.ok) throw Object.assign(new Error('目标本地分支不存在'), { statusCode: 404 });
      const bound = worktrees.find(wt => wt.branch === extra.targetBranch && wt.existsOnDisk && !wt.isPrunable);
      if (bound) {
        if (extra.newWorktreePath) throw Object.assign(new Error('目标分支已有 Worktree，无需指定新目录'), { statusCode: 400 });
        targetPath = bound.path;
      } else {
        const newPath = extra.newWorktreePath;
        if (typeof newPath !== 'string' || !path.isAbsolute(newPath) || newPath === path.parse(newPath).root) {
          throw Object.assign(new Error('未绑定的分支需要指定新 Worktree 的绝对目录'), { statusCode: 400 });
        }
        const existing = await fs.stat(newPath).then(() => true, () => false);
        if (existing) throw Object.assign(new Error('新 Worktree 目录已存在，请选择不存在的目录'), { statusCode: 409 });
        try {
          await runGit(sourceRoot, ['worktree', 'add', newPath, extra.targetBranch]);
        } catch (err) {
          throw Object.assign(new Error(`创建目标 Worktree 失败：${summarizeGitFailure(err.message)}`), { statusCode: 409 });
        }
        targetPath = newPath;
        createdWorktree = true;
      }
    }
    if (!createdWorktree) {
      const dirty = await runGit(targetPath, ['status', '--porcelain']);
      if (dirty) throw Object.assign(new Error('目标 Worktree 存在未提交修改，请先处理后再恢复 Stash'), { statusCode: 409 });
    }
    const args = ['stash', 'pop'];
    if (extra.stashRef) args.push(extra.stashRef);
    try {
      await runGit(targetPath, args);
    } catch (err) {
      // pop 冲突时 git 不会删除该 stash，现场保留在冲突状态由用户解决
      throw Object.assign(
        new Error(`Stash pop 失败，目标 Worktree：${targetPath}。该 stash 仍会保留；若发生冲突，请在目标 Worktree 解决：${summarizeGitFailure(err.message)}`),
        { statusCode: 409 }
      );
    }
    return { ok: true, action, targetWorktree: targetPath, createdWorktree };
  }

  if (action === 'drop') {
    if (!extra.stashRef) {
      throw Object.assign(new Error('drop 操作必须指定 stashRef'), { statusCode: 400 });
    }
    try {
      await runGit(worktreePath, ['stash', 'drop', extra.stashRef]);
    } catch (err) {
      throw Object.assign(new Error(`Stash drop 失败：${summarizeGitFailure(err.message)}`), { statusCode: 409 });
    }
    return { ok: true, action };
  }

  // 三种清理范围分开执行，避免仅想还原已跟踪修改时误删未跟踪文件。
  if (action === 'discard' || action === 'restore') {
    await runGit(worktreePath, ['restore', '--staged', '.']);
    await runGit(worktreePath, ['restore', '.']);
  }
  if (action === 'discard' || action === 'clean') await runGit(worktreePath, ['clean', '-fd']);
  return { ok: true, action };
}

/** `git pull --ff-only` 的超时毫秒数（契约 §19 冻结为 120 秒） */
const PULL_TIMEOUT_MS = 120000;

/**
 * 对指定工作区执行 `git pull --ff-only`（契约 §19：主工作区 Pull 按钮）。
 *
 * 语义约定：
 * - 仅快进拉取，绝不产生 merge commit，分叉时直接失败并引导用户手动处理；
 * - changed 以执行前后 HEAD 是否变化判定，不猜测输出文案；
 * - git 层失败（非快进/无上游/超时/网络等）不抛错，返回 ok:false 且 exitCode 保留，
 *   并在原始输出之后按常见失败追加中文修复提示；
 * - 参数/非仓库类校验失败抛带 statusCode 的 400 中文错误。
 * @param {string} worktreePath - 工作区绝对路径
 * @returns {Promise<{ok: boolean, changed: boolean, output: string, exitCode: number}>}
 */
export async function pullWorktree(worktreePath) {
  if (!worktreePath || !path.isAbsolute(worktreePath)) {
    throw Object.assign(new Error('worktree 路径必须为非空的绝对路径'), { statusCode: 400 });
  }
  // 非 Git 仓库（含路径不存在、普通目录）统一按 400 中文处理，
  // 避免把 git 自身的英文报错透传成 500
  if (!(await isGitRepo(worktreePath))) {
    throw Object.assign(new Error('指定路径不是 Git 仓库，无法拉取'), { statusCode: 400 });
  }

  // 执行前 HEAD：空仓库等无法解析 HEAD 的场景按 null 处理，不阻断拉取
  let headBefore = null;
  try {
    headBefore = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  } catch {}

  let pullOk = true;
  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  let killedByTimeout = false;
  try {
    const result = await exec(gitExecutable, ['pull', '--ff-only'], {
      cwd: worktreePath,
      timeout: PULL_TIMEOUT_MS,
      maxBuffer: 20 * 1024 * 1024
    });
    stdout = String(result.stdout || '');
    stderr = String(result.stderr || '');
  } catch (err) {
    // promisify(execFile) 失败时 stdout/stderr 挂在错误对象上，须一并保留供前端展示
    pullOk = false;
    stdout = String(err.stdout || '');
    stderr = String(err.stderr || '');
    killedByTimeout = err.killed === true;
    // 超时被 kill 时 code 为 null（signal 记录 SIGTERM）；ENOENT 等非数字 code 按 -1 兜底
    exitCode = typeof err.code === 'number' ? err.code : -1;
  }

  if (!pullOk) {
    // 合并 stdout 与 stderr 为原始输出；修复提示的判定依据是 git 原始文案而非
    // 退出码（不同版本/场景下退出码不稳定）
    const merged = (stdout + stderr).trim();
    // 提示顺序与契约 §19 列举顺序一致：非快进 → 无上游 → 超时
    const hints = [];
    if (/not possible to fast-forward/i.test(merged)) hints.push('无法快进：请先手动合并或变基后再拉取');
    if (/no (upstream|tracking information)/i.test(merged)) hints.push('该分支没有配置上游分支');
    if (killedByTimeout) hints.push('拉取超时');
    // 中文修复提示固定追加在原始输出末尾，前端按末行提取 toast 摘要
    const output = hints.length ? `${merged}\n${hints.join('\n')}` : merged;
    return { ok: false, changed: false, output, exitCode };
  }

  // changed 用前后 HEAD 对比判定；空仓库首次建立 HEAD 时 before 为 null 同样判为有变化
  let headAfter = null;
  try {
    headAfter = await runGit(worktreePath, ['rev-parse', 'HEAD']);
  } catch {}
  return { ok: true, changed: headBefore !== headAfter, output: (stdout + stderr).trim(), exitCode: 0 };
}
