import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import url from 'node:url';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createBaseBranchScope } from './base-branch-store.js';
import {
  isGitRepo,
  readWorktreeList,
  getComparisonContext,
  inspectRepository,
  setBranchBase,
  setBranchRole,
  setWorktreeBase,
  getCleanupCandidates,
  verifyCleanupCandidate,
  deleteBranch,
  removeWorktree,
  pruneWorktrees,
  pullWorktree,
  checkBranchExists,
  checkWorktreeExists,
  createWorktree,
  setWorktreeLock,
  renameWorktreeDirectory,
  normalizeWorktreeName,
  getWorktreeDiff,
  getUncommittedDiff,
  getFileContentBuffer,
  getFileLines,
  getMimeType,
  getWorktreeCommits,
  getWorktreeAheadBehind,
  getCommitDetail,
  getCommitDiff,
  commitAction,
  getStashList,
  stashAction,
  getRefDiff,
  configureGitPath as configureInspectorGitPath,
  getGitDiagnostics
} from './git-inspector.js';
import {
  listMergeRequests,
  createMergeRequest,
  getMergeRequest,
  mergeRequestAction,
  configureGitPath as configureMrGitPath
} from './merge-request-service.js';
import {
  listRemoteBranches,
  createRemoteBranch,
  checkoutBranch,
  mergeRef,
  getMergeState,
  getConflictFile,
  resolveConflictFile,
  commitMerge,
  abortMerge,
  fetchRemotes,
  listLocalBranches,
  deleteRemoteBranch,
  deleteLocalBranch,
  configureGitPath as configureRemoteBranchGitPath
} from './remote-branch-service.js';

const execFileAsync = promisify(execFile);

/** JSON 请求体默认字节上限：2MB，与契约 §2.1 保持一致 */
const DEFAULT_REQUEST_BODY_LIMIT = 2 * 1024 * 1024;

/** 关闭服务时等待在途请求的最长时间，超时后强制销毁全部连接 */
const CLOSE_GRACE_PERIOD_MS = 3000;

// CSP 策略（契约 §14 G3 冻结）：静态页与 API 同源响应统一携带，逐字符冻结，
// 修改必须先经协调 Agent 修订契约。script-src 'self' 禁止内联脚本，
// style-src 暂保留 'unsafe-inline'，object/frame/form 一律锁死。
const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'none'";

/** 静态资源精确白名单：pathname 相等匹配，天然免疫目录遍历与编码变形 */
const STATIC_FILE_WHITELIST = {
  '/app.js': { file: 'app.js', contentType: 'text/javascript; charset=utf-8' },
  '/app.css': { file: 'app.css', contentType: 'text/css; charset=utf-8' },
  '/manifest.webmanifest': { file: 'manifest.webmanifest', contentType: 'application/manifest+json; charset=utf-8' },
  '/assets/git-lens-icon-light.png': { file: 'assets/git-lens-icon-light.png', contentType: 'image/png' }
};

/**
 * 调用服务所在电脑的系统目录选择器，取消选择时返回 null。
 * 浏览器的目录上传控件不会提供服务端可用的绝对路径，因此需要本机对话框。
 * @returns {Promise<string|null>} 用户选择的目录绝对路径；取消或用户关闭对话框返回 null
 */
export async function chooseScanDirectory() {
  let command;
  let args;
  if (process.platform === 'darwin') {
    command = 'osascript';
    args = ['-e', 'POSIX path of (choose folder with prompt "选择要扫描的 Workspace 目录")'];
  } else if (process.platform === 'win32') {
    command = 'powershell.exe';
    args = [
      '-NoProfile', '-STA', '-Command',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = "选择要扫描的 Workspace 目录"; if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) }'
    ];
  } else {
    command = 'zenity';
    args = ['--file-selection', '--directory', '--title=选择要扫描的 Workspace 目录'];
  }

  try {
    const { stdout } = await execFileAsync(command, args, { maxBuffer: 16 * 1024 });
    return stdout.trim() || null;
  } catch (err) {
    if (err.code === 1) return null;
    if (err.code === 'ENOENT' && process.platform === 'linux') {
      try {
        const { stdout } = await execFileAsync('kdialog', ['--getexistingdirectory', os.homedir(), '--title', '选择要扫描的 Workspace 目录'], { maxBuffer: 16 * 1024 });
        return stdout.trim() || null;
      } catch (fallbackError) {
        if (fallbackError.code === 1) return null;
        if (fallbackError.code === 'ENOENT') {
          throw new Error('当前系统缺少目录选择器，请安装 zenity 或 kdialog，或使用手动输入路径。');
        }
        throw new Error(`打开目录选择器失败：${fallbackError.message}`);
      }
    }
    throw new Error(`打开目录选择器失败：${err.message}`);
  }
}

/**
 * 将用户输入的目录转换为绝对路径，支持使用 ~ 表示用户主目录。
 * @param {unknown} value - 用户输入的目录字符串
 * @returns {string|null} 归一化后的绝对路径；空值或非字符串返回 null
 */
function normalizeScanDirectory(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const isHomeRelative = trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\');
  const expanded = isHomeRelative
    ? path.join(os.homedir(), trimmed.slice(1).replace(/^[/\\]+/, ''))
    : trimmed;
  return path.resolve(expanded);
}

/**
 * 解析用于比较的真实路径，兼容 macOS 上 /var 与 /private/var 这类符号链接别名。
 * @param {string} targetPath - 待解析路径
 * @returns {Promise<string>} realpath 结果；路径不存在时回退 path.resolve
 */
async function getComparablePath(targetPath) {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/** 确认框打开后基准可能发生变化，不能静默用另一个版本的结论替换用户看到的预览。 */
function matchesCleanupPreview(candidate, preview) {
  if (!candidate) return false;
  // 兼容仅传路径或名称的旧入口，它们仍需通过服务端重新计算与逐项校验。
  if (preview === undefined) return true;
  return Array.isArray(preview) && preview.some(item => item && item.path === candidate.path
    && item.name === candidate.name && item.branch === candidate.branch && item.head === candidate.head
    && item.baseBranch === candidate.baseBranch && item.baseHead === candidate.baseHead);
}

/**
 * 移除 Worktree 后可选删除它的绑定分支，供单项与批量入口复用。
 * 删除分支前再次核对绑定关系，避免页面数据过期时删除其它分支。
 * @param {string} repoPath - 仓库路径
 * @param {string} worktreePath - Worktree 路径
 * @param {boolean} force - 是否强制移除
 * @param {string|null} branchName - 绑定分支名
 * @param {boolean} shouldDeleteBranch - 是否连带删除绑定分支
 * @param {((realPath: string) => Promise<void>)|null} [onRemoved] - 移除成功后的清理回调（按移除前的 realpath 键）
 * @param {object|null} [candidate] - 批量清理的当前候选
 * @param {object|null} [expected] - 用户单独确认的工作区快照
 */
async function removeWorktreeWithBranch(repoPath, worktreePath, force, branchName, shouldDeleteBranch, onRemoved = null, candidate = null, expected = null) {
  if (candidate) {
    await verifyCleanupCandidate(repoPath, candidate);
  } else if (expected) {
    const snapshot = { ...expected, name: null, branch: branchName || '', path: worktreePath };
    await verifyCleanupCandidate(repoPath, snapshot, { manual: true });
  } else {
    const { worktrees, bases } = await getComparisonContext(repoPath);
    const comparableWorktreePath = await getComparablePath(worktreePath);
    let boundWorktree = null;
    for (const worktree of worktrees) {
      if (await getComparablePath(worktree.path) === comparableWorktreePath) {
        boundWorktree = worktree;
        break;
      }
    }
    if (!boundWorktree || boundWorktree.isMain || boundWorktree.isLocked
      || bases.some(base => base.branch === boundWorktree.branch)) {
      throw new Error('主工作区、基准分支所在工作区、已加锁或未登记的工作区不能移除');
    }
    if (shouldDeleteBranch && (!branchName || boundWorktree.branch !== branchName)) {
      throw new Error('只能删除与该 Worktree 强绑定的非主分支');
    }
  }

  // 目录移除后无法再 realpath，别名键必须在移除前取好
  const aliasKey = await getComparablePath(worktreePath);
  const result = await removeWorktree(repoPath, worktreePath, force);
  if (result.removed && onRemoved) {
    try {
      await onRemoved(aliasKey);
    } catch {
      // Worktree 已移除且无法回滚，别名清理失败不改变移除结论
    }
  }
  let branchDeleted = false;
  let branchDeleteError = null;
  if (shouldDeleteBranch && result.removed) {
    try {
      const branchResult = await deleteBranch(repoPath, branchName, true, candidate || expected);
      branchDeleted = branchResult.deleted;
      if (!branchDeleted) branchDeleteError = '分支删除后仍然存在';
    } catch (err) {
      // Worktree 已经移除，无法回滚；把分支删除失败明确返回给前端。
      branchDeleteError = err.message;
    }
  }
  return {
    ...result,
    branchName: shouldDeleteBranch ? branchName : null,
    branchDeleted,
    branchDeleteError
  };
}

/**
 * 构造带 statusCode 的错误对象，供顶层统一按状态码返回中文错误。
 * @param {string} message - 中文错误信息
 * @param {number} statusCode - HTTP 状态码
 * @returns {Error}
 */
function httpError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

/**
 * 以常数时间比较两个会话凭据字符串，避免逐字节比较造成的时序侧信道。
 * @param {string} actual - 请求携带的凭据
 * @param {string} expected - 服务实例持有的凭据
 * @returns {boolean} 两者一致时返回 true
 */
function timingSafeEqual(actual, expected) {
  const a = Buffer.from(String(actual), 'utf-8');
  const b = Buffer.from(String(expected), 'utf-8');
  if (a.length !== b.length) {
    // 长度不同时仍执行一次比较，保持耗时与命中场景接近
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * 校验工厂参数并填充默认值。
 * @param {object} options - createGitLensServer 的原始参数
 * @returns {object} 归一化后的配置
 */
function normalizeOptions(options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('创建 Git Lens 服务失败：必须传入 options 配置对象');
  }
  const configDir = options.configDir;
  if (typeof configDir !== 'string' || configDir.trim() === '') {
    throw new TypeError('创建 Git Lens 服务失败：configDir 必须为非空字符串');
  }

  const mode = options.mode || 'browser';
  if (mode !== 'browser' && mode !== 'desktop') {
    throw new TypeError(`创建 Git Lens 服务失败：mode 只支持 'browser' 或 'desktop'，收到「${mode}」`);
  }

  const sessionToken = options.sessionToken || null;
  if (mode === 'desktop' && !sessionToken) {
    throw new TypeError('创建 Git Lens 服务失败：desktop 模式必须提供 sessionToken 会话凭据');
  }

  const port = options.port === undefined || options.port === null ? 0 : options.port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new TypeError(`创建 Git Lens 服务失败：port 必须为 0-65535 的整数，收到「${options.port}」`);
  }

  const requestBodyLimit = options.requestBodyLimit === undefined || options.requestBodyLimit === null
    ? DEFAULT_REQUEST_BODY_LIMIT
    : options.requestBodyLimit;
  if (!Number.isInteger(requestBodyLimit) || requestBodyLimit <= 0) {
    throw new TypeError(`创建 Git Lens 服务失败：requestBodyLimit 必须为正整数，收到「${options.requestBodyLimit}」`);
  }

  const handshake = options.handshake && typeof options.handshake === 'object' ? options.handshake : null;
  if (handshake && (typeof handshake.runId !== 'string' || handshake.runId === '')) {
    throw new TypeError('创建 Git Lens 服务失败：handshake.runId 必须为非空字符串');
  }

  return {
    configDir,
    host: options.host || '127.0.0.1',
    port,
    mode,
    sessionToken,
    chooseScanDirectory: typeof options.chooseScanDirectory === 'function' ? options.chooseScanDirectory : chooseScanDirectory,
    requestBodyLimit,
    // 静态根目录：默认与 index.html 同源（public/）；测试可注入临时目录
    staticRoot: typeof options.staticRoot === 'string' && options.staticRoot.trim() !== ''
      ? options.staticRoot
      : path.join(path.dirname(url.fileURLToPath(import.meta.url)), '../public'),
    handshake,
    log: typeof options.log === 'function' ? options.log : null
  };
}

/**
 * 创建 Git Lens HTTP 服务实例。本模块导入时零副作用（不创建 server、不监听、不读配置），
 * 所有副作用都发生在 createGitLensServer 调用之后，供 CLI 与 Electron 主进程复用。
 * @param {object} options
 * @param {string}   options.configDir            必填；配置目录（扫描目录与本地 MR 数据的根）
 * @param {string}  [options.host='127.0.0.1']    监听地址；桌面版与测试一律环回
 * @param {number}  [options.port=0]              0 = 系统分配随机端口
 * @param {'browser'|'desktop'} [options.mode='browser'] 访问边界模式，见契约 §4
 * @param {string|null} [options.sessionToken]    desktop 模式必填；browser 模式忽略
 * @param {() => Promise<string|null>} [options.chooseScanDirectory] 覆盖目录选择器；缺省用系统对话框实现
 * @param {string}  [options.gitPath]             git 可执行文件路径；缺省取 GIT_LENS_GIT_PATH，再缺省 'git'
 * @param {number}  [options.requestBodyLimit=2*1024*1024] JSON 请求体字节上限
 * @param {{ runId: string }} [options.handshake] 提供时启用 GET /api/test-handshake（仅测试注入）
 * @param {string}  [options.staticRoot]          静态资源根目录（index.html/app.js/app.css）；缺省为仓库 public/
 * @param {(level: 'info'|'warn'|'error', message: string) => void} [options.log]
 * @returns {{ server: http.Server, ready: Promise<{host: string, port: number}>, close: () => Promise<void> }}
 */
export function createGitLensServer(options) {
  const config = normalizeOptions(options);
  const configDir = config.configDir;
  const configFilePath = path.join(configDir, 'config.json');
  const withBaseBranches = createBaseBranchScope(configDir);

  // 显式传入 gitPath 时注入两块 Git 调用模块；未传入时保持模块默认
  // （GIT_LENS_GIT_PATH 环境变量 > 'git'），行为与既有部署完全一致。
  if (options.gitPath) {
    configureInspectorGitPath(options.gitPath);
    configureMrGitPath(options.gitPath);
    configureRemoteBranchGitPath(options.gitPath);
  }

  const log = (level, message) => {
    if (config.log) {
      config.log(level, message);
      return;
    }
    if (level === 'error') console.error(message);
    else if (level === 'warn') console.warn(message);
    else console.log(message);
  };

  /**
   * 读取扫描目录配置。配置文件不存在时按首次使用处理。
   * @returns {Promise<{customDirectories: string[]}>}
   */
  async function readScanConfig() {
    try {
      const raw = await fs.readFile(configFilePath, 'utf-8');
      const parsed = JSON.parse(raw);
      const customDirectories = Array.isArray(parsed.customDirectories)
        ? parsed.customDirectories.map(normalizeScanDirectory).filter(Boolean)
        : [];
      return { customDirectories: [...new Set(customDirectories)] };
    } catch {
      return { customDirectories: [] };
    }
  }

  /**
   * 保存扫描目录配置，并保证配置目录存在。
   * @param {string[]} customDirectories - 归一化后的目录列表
   */
  async function writeScanConfig(customDirectories) {
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(configFilePath, JSON.stringify({ customDirectories }, null, 2) + '\n', 'utf-8');
  }

  /**
   * 返回当前用户的自定义目录，供接口和仓库发现逻辑共同使用。
   */
  async function getScanConfig() {
    const { customDirectories } = await readScanConfig();
    return { customDirectories, scanDirectories: [...customDirectories] };
  }

  // 星标持久化（契约 §16）：stars.json 与 config.json 同目录落位，
  // 路径在工厂内按本实例 configDir 解析（configDir 为工厂级常量、模块级无缓存），
  // 因此 web 与桌面共享同一 configDir 时星标自动互通，隔离目录互不可见。
  const starsFilePath = path.join(configDir, 'stars.json');

  // worktree 别名元数据：与星标同目录落位，键为 worktree realpath，跨会话保留
  const worktreeMetaFilePath = path.join(configDir, 'worktree-meta.json');

  /**
   * 读取星标列表。文件不存在按空列表处理（首次使用）；JSON 损坏或结构异常
   * 同样视为空列表且不抛错（记 warn 日志），避免一个坏文件拖垮整个页面。
   * @returns {Promise<string[]>} 去重后的仓库绝对路径列表（保持插入顺序）
   */
  async function readStars() {
    try {
      const raw = await fs.readFile(starsFilePath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed.starred)) return [];
      // 读取即归一化：过滤非字符串项并去重，容忍历史脏数据
      return [...new Set(parsed.starred.filter(item => typeof item === 'string' && item.trim() !== ''))];
    } catch (err) {
      if (err.code !== 'ENOENT') {
        log('warn', `stars.json 读取失败，已按空星标列表处理：${err.message}`);
      }
      return [];
    }
  }

  /**
   * 原子写入星标列表：先写同目录临时文件再 rename 替换，避免写入中途
   * 崩溃留下半截 JSON；rename 失败时尽力清理临时文件。
   * @param {string[]} starred - 去重后的仓库绝对路径列表
   */
  async function writeStars(starred) {
    await fs.mkdir(configDir, { recursive: true });
    // 临时文件与目标同目录，保证 rename 在同一文件系统上原子生效；随机后缀避免并发互踩
    const tmp = `${starsFilePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      await fs.writeFile(tmp, JSON.stringify({ version: 1, starred }, null, 2) + '\n', 'utf-8');
      await fs.rename(tmp, starsFilePath);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * 发现扫描目录中的 Git 仓库。目录本身是仓库时直接收录，否则只检查直接子目录。
   * @param {string[]|null} [scanDirectories] - 扫描目录列表；缺省读配置
   */
  async function discoverRepos(scanDirectories = null) {
    if (!scanDirectories) scanDirectories = (await getScanConfig()).scanDirectories;
    const repos = [];
    const seenPaths = new Set();
    for (const base of scanDirectories) {
      try {
        if (await isGitRepo(base)) {
          const repoPath = path.resolve(base);
          if (!seenPaths.has(repoPath)) {
            seenPaths.add(repoPath);
            repos.push({ name: path.basename(repoPath), path: repoPath, group: path.basename(path.dirname(repoPath)) });
          }
          continue;
        }
        const entries = await fs.readdir(base, { withFileTypes: true });
        for (const ent of entries) {
          if (ent.isDirectory() && !ent.name.startsWith('.')) {
            const fullPath = path.join(base, ent.name);
            if (await isGitRepo(fullPath) && !seenPaths.has(path.resolve(fullPath))) {
              seenPaths.add(path.resolve(fullPath));
              repos.push({ name: ent.name, path: fullPath, group: path.basename(base) });
            }
          }
        }
      } catch {
        // 忽略不存在或暂时无法读取的目录
      }
    }
    return repos;
  }

  // 批量远端刷新节流：桌面多标签/浏览器多页面共享同一服务端，窗口内重复调用直接
  // 跳过，避免并发对同一仓库 fetch 造成 git 锁冲突与重复网络开销
  let lastBatchFetchAt = 0;

  /**
   * 批量刷新指定仓库的远端（逐仓库 git fetch --prune --all，受限并发）。
   * 供全局自动刷新覆盖「已打开标签页对应的仓库」使用。安全边界：只处理扫描
   * 配置内的仓库（与 discoverRepos 结果取交集，清单外路径一律忽略，自动刷新
   * 永不触碰未配置目录）。与单仓库 fetchRemotes 共用同一容错口径——单个仓库
   * 无远端（409）或网络失败只计入 failedCount，不影响其余仓库；枚举层异常才抛错。
   * @param {{repos?: unknown, minIntervalMs?: number, concurrency?: number}} [options]
   *   repos 为仓库绝对路径列表（非法项与清单外路径忽略）；minIntervalMs 为节流
   *   窗口（调用方传自动刷新档位间隔，多标签页按同一窗口去重）；concurrency
   *   为并发 fetch 的仓库数上限
   * @returns {Promise<object>} ok 恒为 true（枚举受理即成功）；skipped 表示节流跳过
   */
  async function fetchRepoRemotesBatch({ repos = [], minIntervalMs = 0, concurrency = 4 } = {}) {
    const now = Date.now();
    if (minIntervalMs > 0 && now - lastBatchFetchAt < minIntervalMs) {
      return {
        ok: true,
        skipped: true,
        lastFetchedAt: lastBatchFetchAt ? new Date(lastBatchFetchAt).toISOString() : null
      };
    }
    const discovered = await discoverRepos();
    // 交集比较统一做 realpath 归一：macOS /tmp 等符号链接下，扫描路径与调用方
    // 传入路径可能形式不同（/var/... vs /private/...），仅 resolve 会误判为清单外
    const allowed = new Set();
    for (const item of discovered) {
      allowed.add(await fs.realpath(item.path).catch(() => path.resolve(item.path)));
    }
    const targets = [];
    const seen = new Set();
    const requested = Array.isArray(repos) ? repos.filter(item => typeof item === 'string' && item.trim() !== '') : [];
    for (const repoPath of requested) {
      const resolved = await fs.realpath(repoPath).catch(() => path.resolve(repoPath));
      if (allowed.has(resolved) && !seen.has(resolved)) {
        seen.add(resolved);
        targets.push(resolved);
      }
    }
    if (targets.length === 0) {
      return { ok: true, skipped: false, total: 0, okCount: 0, failedCount: 0, results: [] };
    }
    const results = [];
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
      while (cursor < targets.length) {
        const repoPath = targets[cursor++];
        try {
          const result = await fetchRemotes(repoPath);
          results.push({ repo: repoPath, ok: result.ok === true, output: result.ok ? '' : String(result.output || '') });
        } catch (err) {
          // 仓库级失败（无远端 409、超时等）计入结果不中断全局，其余仓库继续
          results.push({ repo: repoPath, ok: false, output: err.message });
        }
      }
    });
    await Promise.all(workers);
    lastBatchFetchAt = Date.now();
    const failedCount = results.filter(item => !item.ok).length;
    return {
      ok: true,
      skipped: false,
      total: targets.length,
      okCount: results.length - failedCount,
      failedCount,
      results
    };
  }

  /**
   * 读取 worktree 别名元数据（<configDir>/worktree-meta.json）。
   * 文件不存在或结构异常时按空映射处理（记 warn 日志），键为 worktree realpath。
   * @returns {Promise<Object<string, {name: string}>>} realpath → 元数据映射
   */
  async function readWorktreeMeta() {
    try {
      const raw = await fs.readFile(worktreeMetaFilePath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.worktrees !== 'object' || parsed.worktrees === null) return {};
      const result = {};
      for (const [key, value] of Object.entries(parsed.worktrees)) {
        if (typeof key === 'string' && value && typeof value === 'object' && typeof value.name === 'string') {
          result[key] = { name: value.name };
        }
      }
      return result;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        log('warn', `worktree-meta.json 读取失败，已按空映射处理：${err.message}`);
      }
      return {};
    }
  }

  /**
   * 原子写入 worktree 别名元数据（临时文件 + rename，与 stars.json 同一模式）。
   * @param {Object<string, {name: string}>} meta - realpath → 元数据映射
   */
  async function writeWorktreeMeta(meta) {
    await fs.mkdir(configDir, { recursive: true });
    const tmp = `${worktreeMetaFilePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      await fs.writeFile(tmp, JSON.stringify({ version: 1, worktrees: meta }, null, 2) + '\n', 'utf-8');
      await fs.rename(tmp, worktreeMetaFilePath);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * 按 realpath 键清除 worktree 别名元数据。
   * 与 setWorktreeName 的区别：移除 worktree 后目录已不存在，无法重新 realpath，
   * 因此由调用方传入移除前取得的键。
   * @param {string} key - worktree 的 realpath
   */
  async function clearWorktreeNameByKey(key) {
    try {
      const meta = await readWorktreeMeta();
      if (!meta[key]) return;
      delete meta[key];
      await writeWorktreeMeta(meta);
    } catch (err) {
      // 别名清理发生在 worktree 移除之后，失败不能回滚；至少留下可定位的告警
      log('warn', `清理 Worktree 别名失败（${key}）：${err.message}`);
    }
  }

  /**
   * 设置单个 worktree 的别名；空名清除该条目，其余条目保持不变。
   * @param {string} worktreePath - worktree 路径（realpath 归一后作为键）
   * @param {string} name - 规整后的别名（空串表示清除）
   */
  async function setWorktreeName(worktreePath, name) {
    const key = await fs.realpath(worktreePath).catch(() => path.resolve(worktreePath));
    const meta = await readWorktreeMeta();
    if (name) {
      meta[key] = { name };
    } else {
      delete meta[key];
    }
    await writeWorktreeMeta(meta);
  }

  /**
   * 发送 JSON 响应（统一 charset）。
   * @param {http.ServerResponse} res
   * @param {number} statusCode
   * @param {object} payload
   */
  function sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  }

  /**
   * 解析 realpath 后的配置目录。首次使用时目录可能尚未创建，创建后取 realpath，
   * 保证握手与诊断接口始终返回规范路径。
   * @returns {Promise<string>}
   */
  async function resolveRealConfigDir() {
    try {
      return await fs.realpath(configDir);
    } catch {
      await fs.mkdir(configDir, { recursive: true });
      return fs.realpath(configDir);
    }
  }

  const server = http.createServer((req, res) => {
    withBaseBranches(() => handleRequest(req, res)).catch(err => {
      // handler 自身不应抛错；兜底防止未捕获异常拖垮整个进程
      log('error', `请求处理发生未预期错误：${err && err.stack ? err.stack : err}`);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: '服务器内部错误' });
      else res.destroy();
    });
  });

  // 监听后回填的实际地址；port:0 场景由 listen 回调写入真实端口，
  // 访问边界校验（Host/Origin）依赖这个值，不能使用调用方传入的占位端口。
  let actualHost = config.host;
  let actualPort = config.port;

  const ready = new Promise((resolve, reject) => {
    let settled = false;
    server.once('error', err => {
      if (settled) return;
      settled = true;
      // 端口占用是最常见的启动失败，给出可直接展示给用户的中文提示
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`端口 ${config.port} 已被占用，无法启动 Git Lens Web 服务，请更换端口或先停止占用该端口的进程`));
      } else {
        reject(new Error(`Git Lens Web 服务监听 ${config.host}:${config.port} 失败：${err.code || err.message}`));
      }
    });
    server.listen(config.port, config.host, () => {
      settled = true;
      const address = server.address();
      actualHost = config.host;
      actualPort = address.port;
      resolve({ host: actualHost, port: actualPort });
    });
  });

  ready.catch(err => {
    // 监听失败已通过 ready reject 交给调用方处理；这里兜底记录，避免无人 await 时被吞掉
    log('error', err.message);
  });

  /**
   * 关闭服务：停止接受新连接 → 等待在途请求结束 → 超时后强制销毁全部连接。
   * 幂等：重复调用 resolve 同一结果。
   * @returns {Promise<void>}
   */
  let closing = null;
  function close() {
    if (closing) return closing;
    closing = new Promise(resolve => {
      server.close(() => resolve());
      // 宽限期到点后强制销毁残余连接（如浏览器持有的 keep-alive 长连接），
      // unref 保证等待方全部退出时进程不被这个定时器拖住
      const timer = setTimeout(() => {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      }, CLOSE_GRACE_PERIOD_MS);
      timer.unref();
    });
    return closing;
  }

  /**
   * 逐请求入口：先执行访问边界校验（Host/Origin/会话凭据/请求体类型），
   * 再进入既有路由。所有拒绝路径返回中文错误。
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async function handleRequest(req, res) {
    const parsed = url.parse(req.url, true);
    const pathname = parsed.pathname;

    // CSP（契约 §14 G3 冻结）：本实例发出的所有响应统一携带，含静态页、API、静态资源与拒绝响应
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);

    // ---- 访问边界（契约 §4）：所有请求统一执行，先于任何业务逻辑 ----

    // 1. Host 校验：防 DNS rebinding。只接受本机主机名 + 本实例实际端口。
    const hostHeader = String(req.headers.host || '').toLowerCase();
    const allowedHosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
    if (!allowedHosts.includes(hostHeader)) {
      return sendJson(res, 403, { ok: false, error: '拒绝访问：Host 头不是本机地址，疑似 DNS rebinding 或跨机访问' });
    }

    // 2. Origin 校验：携带 Origin 的请求仅接受本机同源来源；
    //    Origin: null（sandboxed iframe/重定向）与其他站点一律拒绝。
    const origin = req.headers.origin;
    const allowedOrigins = [`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`];
    const originAllowed = origin !== undefined && allowedOrigins.includes(origin);
    if (origin !== undefined && !originAllowed) {
      return sendJson(res, 403, { ok: false, error: '拒绝访问：请求来源不在本机允许列表内' });
    }

    // 3. CORS 收紧：不再发送 Access-Control-Allow-Origin: *。
    //    预检仅对本机同源来源放行（此时 originAllowed 为真），其余已被上面的 Origin 校验拒绝。
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Git-Lens-Session',
        Vary: 'Origin'
      });
      return res.end();
    }

    // 4. desktop 模式会话凭据：每个 /api 请求必须携带主进程注入的 token。
    //    browser 模式无主进程托管凭据，忽略该头。
    if (config.mode === 'desktop' && pathname.startsWith('/api/')) {
      const token = req.headers['x-git-lens-session'];
      if (typeof token !== 'string' || !timingSafeEqual(token, config.sessionToken)) {
        return sendJson(res, 403, { ok: false, error: '拒绝访问：缺少或会话凭据不匹配' });
      }
    }

    // 5. 请求体类型检查：/api 的 POST 必须是 JSON。
    //    （契约 §4 第一次修订）choose-scan-directory 的例外已收紧：UI 已为该调用
    //    补齐 'Content-Type': 'application/json'，现在与其他 /api POST 一律同规则。
    if (req.method === 'POST' && pathname.startsWith('/api/')) {
      const contentType = String(req.headers['content-type'] || '').trim().toLowerCase();
      if (!contentType.startsWith('application/json')) {
        return sendJson(res, 415, { ok: false, error: '不支持的请求格式：Content-Type 必须为 application/json' });
      }
    }

    try {
      /**
       * 读取 JSON 请求体；超过 requestBodyLimit 时抛 413（中文错误）。
       * 超限后丢弃后续数据并等请求自然结束再响应，保证拒绝响应可靠送达。
       */
      const readJson = () => new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let oversized = false;
        req.on('data', chunk => {
          size += chunk.length;
          if (size > config.requestBodyLimit) {
            oversized = true;
            chunks.length = 0;
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => {
          if (oversized) {
            reject(httpError(`请求体超过大小限制（最大 ${config.requestBodyLimit} 字节）`, 413));
            return;
          }
          const raw = Buffer.concat(chunks).toString('utf-8');
          try { resolve(raw ? JSON.parse(raw) : {}); }
          catch (e) { reject(e); }
        });
        req.on('error', reject);
      });

      // 测试模式握手接口：两个条件（测试模式环境变量 + 工厂注入 runId）缺一不可，
      // 生产实例不可探测；不满足时按未知路径处理返回 404。
      if (pathname === '/api/test-handshake' && req.method === 'GET') {
        if (config.handshake && process.env.GIT_LENS_TEST_MODE === '1') {
          return sendJson(res, 200, {
            ok: true,
            runId: config.handshake.runId,
            configDir: await resolveRealConfigDir(),
            host: actualHost,
            port: actualPort,
            pid: process.pid
          });
        }
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Not Found');
      }

      // 12. API: Git 环境诊断（契约 §7）。探测走与业务调用同一解析链的最终 git 路径，
      // git 缺失/超时时 found:false 且 ok 仍为 true——诊断接口自身绝不能因环境损坏而 500。
      if (pathname === '/api/diagnostics' && req.method === 'GET') {
        const git = await getGitDiagnostics();
        return sendJson(res, 200, {
          ok: true,
          git,
          configDir: await resolveRealConfigDir(),
          platform: process.platform,
          node: process.version
        });
      }

      // 1. API: 发现项目列表
      if (pathname === '/api/projects' && req.method === 'GET') {
        const repos = await discoverRepos();
        return sendJson(res, 200, { ok: true, repos });
      }

      // 1.5 API: 获取当前扫描目录配置
      if (pathname === '/api/scan-directories' && req.method === 'GET') {
        const config = await getScanConfig();
        return sendJson(res, 200, { ok: true, ...config });
      }

      // 2. API: 分析指定仓库状态
      if (pathname === '/api/inspect' && req.method === 'GET') {
        const repoPath = parsed.query.path;
        if (!repoPath || !(await isGitRepo(repoPath))) {
          return sendJson(res, 400, { ok: false, error: 'Path is not a valid git repository' });
        }

        const { worktrees, branches, mainBranch } = await inspectRepository(repoPath);

        // 工作区别名注入（worktree-meta.json 以 realpath 为键，逐个归一后匹配）
        const worktreeMetaMap = await readWorktreeMeta();
        if (Object.keys(worktreeMetaMap).length > 0) {
          await Promise.all(worktrees.map(async (wt) => {
            const real = await fs.realpath(wt.path).catch(() => path.resolve(wt.path));
            if (worktreeMetaMap[real]) wt.name = worktreeMetaMap[real].name;
          }));
        }

        const staleWorktrees = worktrees.filter(w => !w.isMain && !w.isLocked && (!w.existsOnDisk || w.isPrunable));
        const redundantBranches = branches.filter(b => b.redundancyReason);

        return sendJson(res, 200, {
          ok: true,
          repoPath,
          mainBranch,
          summary: {
            totalWorktrees: worktrees.length,
            cleanableWorktreesCount: worktrees.filter(w => w.isSafeToRemove).length,
            staleWorktreesCount: staleWorktrees.length,
            cleanableBranchesCount: branches.filter(b => b.isSafeToDelete).length,
            totalBranches: branches.length,
            redundantBranchesCount: redundantBranches.length
          },
          worktrees,
          branches
        });
      }

      // 1.6 API: 保存自定义扫描目录
      if (pathname === '/api/scan-directories' && req.method === 'POST') {
        const body = await readJson();
        if (!Array.isArray(body.directories)) {
          return sendJson(res, 400, { ok: false, error: 'directories 必须是目录路径数组' });
        }

        const normalizedDirectories = body.directories.map(normalizeScanDirectory);
        if (normalizedDirectories.some(dir => !dir)) {
          return sendJson(res, 400, { ok: false, error: '目录路径不能为空' });
        }

        const customDirectories = [...new Set(normalizedDirectories)];
        const invalidDirectories = [];
        for (const directory of customDirectories) {
          try {
            const stat = await fs.stat(directory);
            if (!stat.isDirectory()) invalidDirectories.push(directory);
          } catch {
            invalidDirectories.push(directory);
          }
        }

        if (invalidDirectories.length > 0) {
          return sendJson(res, 400, {
            ok: false,
            error: '以下路径不存在或不是目录',
            invalidDirectories
          });
        }

        await writeScanConfig(customDirectories);
        const config = await getScanConfig();
        return sendJson(res, 200, { ok: true, ...config });
      }

      // 1.7 API: 仓库星标持久化（契约 §16）。GET 供页面启动拉取唯一事实源；
      // POST 为单项增删（幂等：重复加星去重、取消不存在的星不动列表）。
      // Host/Origin/会话凭据/请求体限制由入口统一执行，此处无特例。
      if (pathname === '/api/stars' && req.method === 'GET') {
        const starred = await readStars();
        return sendJson(res, 200, { ok: true, starred });
      }

      if (pathname === '/api/stars' && req.method === 'POST') {
        const { repoPath, starred } = await readJson();
        if (typeof repoPath !== 'string' || repoPath.trim() === '') {
          return sendJson(res, 400, { ok: false, error: 'repoPath 必须为非空字符串' });
        }
        if (typeof starred !== 'boolean') {
          return sendJson(res, 400, { ok: false, error: 'starred 必须为布尔值' });
        }
        let stars = await readStars();
        if (starred) {
          if (!stars.includes(repoPath)) stars = [...stars, repoPath];
        } else {
          stars = stars.filter(item => item !== repoPath);
        }
        await writeStars(stars);
        return sendJson(res, 200, { ok: true, starred: stars });
      }

      // 系统对话框只接受本机页面的调用（Origin 已在全局边界校验中限制）。
      if (pathname === '/api/choose-scan-directory' && req.method === 'POST') {
        const directory = await config.chooseScanDirectory();
        return sendJson(res, 200, { ok: true, directory });
      }

      if (pathname === '/api/worktree-base' && req.method === 'POST') {
        return sendJson(res, 200, await setWorktreeBase(await readJson()));
      }

      if (pathname === '/api/branch-role' && req.method === 'POST') {
        return sendJson(res, 200, await setBranchRole(await readJson()));
      }

      // 基准选择按本地分支保存，同一仓库从任一工作区进入都能复用。
      if (pathname === '/api/branch-base' && req.method === 'POST') {
        const { repoPath, branch, baseBranch } = await readJson();
        return sendJson(res, 200, await setBranchBase({ repoPath, branch, baseBranch }));
      }

      // 3. API: 清理分支 (精细化判定，返回单项删除状态)
      if (pathname === '/api/delete-branch' && req.method === 'POST') {
        const { repoPath, branchName, force, expected } = await readJson();
        if (!repoPath || !branchName) throw new Error('Missing repoPath or branchName');
        const result = await deleteBranch(repoPath, branchName, force === true, expected);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, ...result }));
      }

      // 4. API: 移除 Worktree (精细化判定，返回单项移除状态)
      if (pathname === '/api/remove-worktree' && req.method === 'POST') {
        const { repoPath, worktreePath, force, branchName, deleteBranch: shouldDeleteBranch, expected } = await readJson();
        if (!repoPath || !worktreePath) throw new Error('Missing repoPath or worktreePath');
        let result;
        try {
          result = await removeWorktreeWithBranch(
            repoPath, worktreePath, force === true, branchName, shouldDeleteBranch === true, clearWorktreeNameByKey, null, expected
          );
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, ...result }));
      }

      // 4.1 批量清理预览：只返回已同步且干净的 Worktree、未绑定的已合入分支。
      if (pathname === '/api/cleanup-candidates' && req.method === 'GET') {
        const repoPath = parsed.query.path;
        if (!repoPath || !(await isGitRepo(repoPath))) {
          return sendJson(res, 400, { ok: false, error: '仓库路径无效' });
        }
        const candidates = await getCleanupCandidates(repoPath);
        return sendJson(res, 200, { ok: true, ...candidates });
      }

      // 4.2 执行前重新核验每个候选；只处理用户在预览中确认的路径。
      if (pathname === '/api/cleanup-synced-worktrees' && req.method === 'POST') {
        const { repoPath, paths, deleteBoundBranches, preview } = await readJson();
        if (!repoPath || !(await isGitRepo(repoPath)) || !Array.isArray(paths)
          || paths.length > 100 || paths.some(item => typeof item !== 'string' || !path.isAbsolute(item))) {
          return sendJson(res, 400, { ok: false, error: '清理参数无效' });
        }
        const current = await getCleanupCandidates(repoPath);
        const results = [];
        for (const worktreePath of new Set(paths)) {
          try {
            const comparablePath = await getComparablePath(worktreePath);
            let candidate = null;
            for (const item of current.worktrees) {
              if (await getComparablePath(item.path) === comparablePath) {
                candidate = item;
                break;
              }
            }
            if (!matchesCleanupPreview(candidate, preview)) {
              results.push({ path: worktreePath, removed: false, error: '状态已变化，不再符合安全清理条件' });
              continue;
            }
            const result = await removeWorktreeWithBranch(
              repoPath, candidate.path, false, candidate.branch, deleteBoundBranches === true && Boolean(candidate.branch),
              clearWorktreeNameByKey, candidate
            );
            results.push({ path: worktreePath, ...result });
          } catch (err) {
            results.push({ path: worktreePath, removed: false, error: err.message });
          }
        }
        return sendJson(res, 200, { ok: true, results });
      }

      // 4.3 分支批量清理只接受预览中的名称，并逐项重新核验绑定与合入状态。
      if (pathname === '/api/cleanup-redundant-branches' && req.method === 'POST') {
        const { repoPath, names, preview } = await readJson();
        if (!repoPath || !(await isGitRepo(repoPath)) || !Array.isArray(names)
          || names.length > 100 || names.some(item => typeof item !== 'string' || !item.trim())) {
          return sendJson(res, 400, { ok: false, error: '清理参数无效' });
        }
        const current = await getCleanupCandidates(repoPath);
        const results = [];
        for (const branchName of new Set(names)) {
          try {
            const candidate = current.branches.find(item => item.name === branchName);
            if (!matchesCleanupPreview(candidate, preview)) {
              results.push({ name: branchName, deleted: false, error: '状态已变化，不再符合安全清理条件' });
              continue;
            }
            const result = await deleteBranch(repoPath, branchName, true, candidate);
            results.push({ name: branchName, ...result });
          } catch (err) {
            results.push({ name: branchName, deleted: false, error: err.message });
          }
        }
        return sendJson(res, 200, { ok: true, results });
      }

      // 5. API: 单项检查分支状态
      if (pathname === '/api/check-branch' && req.method === 'GET') {
        const repoPath = parsed.query.path;
        const branchName = parsed.query.branch;
        if (!repoPath || !branchName) throw new Error('Missing repoPath or branchName');
        const exists = await checkBranchExists(repoPath, branchName);
        return sendJson(res, 200, { ok: true, branchName, exists });
      }

      // 6. API: 单项检查 Worktree 状态
      if (pathname === '/api/check-worktree' && req.method === 'GET') {
        const repoPath = parsed.query.path;
        const worktreePath = parsed.query.worktree;
        if (!repoPath || !worktreePath) throw new Error('Missing repoPath or worktreePath');
        const exists = await checkWorktreeExists(repoPath, worktreePath);
        return sendJson(res, 200, { ok: true, worktreePath, exists });
      }

      // 7. API: 获取两个 Worktree 之间的对比 Diff (支持 mode 参数: uncommitted | all | committed)
      if (pathname === '/api/diff-worktrees' && req.method === 'GET') {
        const repoPath = parsed.query.path;
        const source = parsed.query.source;
        const target = parsed.query.target;
        const mode = parsed.query.mode || null;
        if (!repoPath || !source || !target) {
          return sendJson(res, 400, { ok: false, error: 'Missing path, source, or target parameter' });
        }
        const diffData = await getWorktreeDiff(repoPath, source, target, mode);
        return sendJson(res, 200, { ok: true, diff: diffData });
      }

      // 8. API: 获取指定 Worktree 的提交记录
      if (pathname === '/api/worktree-commits' && req.method === 'GET') {
        const worktreePath = parsed.query.worktree;
        if (!worktreePath) {
          return sendJson(res, 400, { ok: false, error: 'Missing worktree parameter' });
        }
        try {
          const result = await getWorktreeCommits(worktreePath, {
            limit: parsed.query.limit,
            offset: parsed.query.offset,
            base: parsed.query.base,
            fullHistory: parsed.query.fullHistory,
            author: parsed.query.author,
            since: parsed.query.since,
            until: parsed.query.until,
            grep: parsed.query.grep,
            ref: parsed.query.ref
          });
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 8.1 API: 获取单条提交详情（元信息 + 逐文件统计）
      if (pathname === '/api/commit-detail' && req.method === 'GET') {
        const worktreePath = parsed.query.worktree;
        const sha = parsed.query.sha;
        if (!worktreePath || !sha) {
          return sendJson(res, 400, { ok: false, error: 'Missing worktree or sha parameter' });
        }
        try {
          const result = await getCommitDetail(worktreePath, sha);
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 8.2 API: 获取指定 Worktree 相对基准分支的领先/落后统计
      if (pathname === '/api/worktree-ahead-behind' && req.method === 'GET') {
        const worktreePath = parsed.query.worktree;
        if (!worktreePath) {
          return sendJson(res, 400, { ok: false, error: 'Missing worktree parameter' });
        }
        try {
          const result = await getWorktreeAheadBehind(worktreePath, { base: parsed.query.base, ref: parsed.query.ref });
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 8.3 API: 获取单条提交的逐文件文本 Diff（merge 对第一父、根提交用 --root，规则与 8.1 一致）
      if (pathname === '/api/commit-diff' && req.method === 'GET') {
        const worktreePath = parsed.query.worktree;
        const sha = parsed.query.sha;
        if (!worktreePath || !sha) {
          return sendJson(res, 400, { ok: false, error: 'Missing worktree or sha parameter' });
        }
        try {
          const result = await getCommitDiff(worktreePath, sha);
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 9. API: 获取指定 Worktree 的本地未提交改动 (Dirty/Uncommitted Diff)
      if (pathname === '/api/uncommitted-diff' && req.method === 'GET') {
        const worktreePath = parsed.query.worktree;
        if (!worktreePath) {
          return sendJson(res, 400, { ok: false, error: 'Missing worktree parameter' });
        }
        const uncommitted = await getUncommittedDiff(worktreePath);
        return sendJson(res, 200, { ok: true, uncommitted });
      }

      // 10. API: 对指定 Worktree 的当前分支执行 cherry-pick / revert 写操作。
      // 请求体 { worktree, action, sha }；所有业务校验（action 白名单/路径/sha）都在
      // commitAction 内完成并抛带 statusCode 的中文错误，冲突等失败时后端已自动回滚现场。
      if (pathname === '/api/commit-action' && req.method === 'POST') {
        const { worktree, action, sha } = await readJson();
        try {
          const result = await commitAction(worktree, action, sha);
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 11.1 API: 获取指定 Worktree 的 stash 列表
      if (pathname === '/api/stash-list' && req.method === 'GET') {
        const worktreePath = parsed.query.worktree;
        if (!worktreePath) {
          return sendJson(res, 400, { ok: false, error: 'Missing worktree parameter' });
        }
        try {
          const stashes = await getStashList(worktreePath);
          return sendJson(res, 200, { ok: true, stashes });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 11.2 API: 对指定 Worktree 执行 stash 与未提交修改操作。
      // pop 可另选同仓库的目标 Worktree 或分支；未绑定的分支需指定新 Worktree 目录。
      if (pathname === '/api/stash-action' && req.method === 'POST') {
        const { worktree, action, message, stashRef, targetWorktree, targetBranch, newWorktreePath } = await readJson();
        try {
          const result = await stashAction(worktree, action, { message, stashRef, targetWorktree, targetBranch, newWorktreePath });
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 11.5 API: 本地 Merge Request 列表（可按 status 过滤）。
      // 业务校验（仓库路径/状态白名单）收敛在 listMergeRequests 内，err.statusCode 统一捕获。
      if (pathname === '/api/merge-requests' && req.method === 'GET') {
        try {
          const result = await listMergeRequests({
            configDir,
            repoPath: parsed.query.repoPath,
            status: parsed.query.status
          });
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 11.6 API: 创建本地 Merge Request（重复 open MR 返回 409）
      if (pathname === '/api/merge-requests' && req.method === 'POST') {
        const { repoPath, sourceBranch, targetBranch, title, description } = await readJson();
        try {
          const result = await createMergeRequest({ configDir, repoPath, sourceBranch, targetBranch, title, description });
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 11.7 API: 获取单条 Merge Request（id 为 UUID，非法格式返回 400，不存在返回 404）
      if (pathname.startsWith('/api/merge-requests/') && req.method === 'GET') {
        const mrId = pathname.slice('/api/merge-requests/'.length);
        try {
          const result = await getMergeRequest({ configDir, repoPath: parsed.query.repoPath, id: decodeURIComponent(mrId) });
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 11.8 API: Merge Request 审阅/合并操作（approve/request_changes/reject/cancel/merge）。
      // 合并会真实修改目标分支的 Worktree（--no-ff），冲突时服务端已自动 merge --abort，MR 保持 open。
      if (pathname === '/api/merge-requests/action' && req.method === 'POST') {
        const { repoPath, id, action, reason } = await readJson();
        try {
          const result = await mergeRequestAction({ configDir, repoPath, id, action, reason });
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 7.5 API: Worktree/Branch 通用 Diff。sourceType/targetType 取 worktree|branch，
      // source/target 按类型分别为 Worktree 路径或本地分支名；语义见 getRefDiff。
      if (pathname === '/api/diff-refs' && req.method === 'GET') {
        const repoPath = parsed.query.path;
        const sourceType = parsed.query.sourceType;
        const source = parsed.query.source;
        const targetType = parsed.query.targetType;
        const target = parsed.query.target;
        const mode = parsed.query.mode || null;
        if (!repoPath || !sourceType || !source || !targetType || !target) {
          return sendJson(res, 400, { ok: false, error: '缺少 path、sourceType、source、targetType 或 target 参数' });
        }
        try {
          const diffData = await getRefDiff(repoPath, { kind: sourceType, value: source }, { kind: targetType, value: target }, mode);
          return sendJson(res, 200, { ok: true, diff: diffData });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 8.5 API: 获取指定版本或工作区的原始文件二进制流 (如图片显示)
      if (pathname === '/api/raw-file' && req.method === 'GET') {
        const repoPath = parsed.query.repoPath;
        const revision = parsed.query.revision || 'HEAD';
        const filePath = parsed.query.filePath;
        const worktreePath = parsed.query.worktreePath || null;

        if (!filePath) {
          return sendJson(res, 400, { ok: false, error: 'Missing filePath parameter' });
        }

        const buffer = await getFileContentBuffer(repoPath, revision, filePath, worktreePath);
        if (!buffer) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          return res.end('File not found in git revision or worktree');
        }

        const mime = getMimeType(filePath);
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': buffer.length,
          'Cache-Control': 'no-cache'
        });
        return res.end(buffer);
      }

      // 8.6 API: 按行读取指定版本或工作区的文本文件内容（Diff 上下文扩展预览）。
      // meta=1 时只返回 totalLines（供前端判断是否存在可扩展的未显示行）；
      // count 默认 20、上限 500，与前端 DIFF_EXPAND_STEP/上限保持一致。
      // 路径越界防护由 getFileLines 内的 getFileContentBuffer 承担，与 raw-file 同级。
      if (pathname === '/api/file-lines' && req.method === 'GET') {
        const repoPath = parsed.query.repoPath;
        const revision = parsed.query.revision || 'HEAD';
        const filePath = parsed.query.filePath;
        const worktreePath = parsed.query.worktreePath || null;
        if (!filePath) {
          return sendJson(res, 400, { ok: false, error: '缺少 filePath 参数' });
        }
        const metaOnly = parsed.query.meta === '1';
        const start = parsed.query.start ? parseInt(parsed.query.start, 10) : 1;
        const count = parsed.query.count ? parseInt(parsed.query.count, 10) : 20;
        try {
          const result = await getFileLines(repoPath, revision, filePath, {
            start,
            count: metaOnly ? undefined : Math.min(count, 500),
            worktreePath
          });
          return sendJson(res, 200, { ok: true, filePath, revision, ...result });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 9. API: Worktree Prune
      if (pathname === '/api/prune-worktrees' && req.method === 'POST') {
        const { repoPath } = await readJson();
        if (!repoPath) throw new Error('Missing repoPath');
        const out = await pruneWorktrees(repoPath);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, output: out }));
      }

      // 12. API: 主工作区 Pull（契约 §19）。仅快进拉取（--ff-only）；git 层失败
      // （非快进/无上游/超时等）不抛错，按 200 + ok:false 返回原始输出与中文修复提示；
      // 缺参/非仓库路径由 pullWorktree 抛带 statusCode 的 400 中文错误。Host/Origin/
      // 会话凭据/请求体限制由入口统一执行（§4），此处无特例。
      if (pathname === '/api/worktree-pull' && req.method === 'POST') {
        const { worktree } = await readJson();
        if (typeof worktree !== 'string' || worktree.trim() === '') {
          return sendJson(res, 400, { ok: false, error: 'worktree 必须为非空字符串' });
        }
        try {
          const result = await pullWorktree(worktree);
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13. API: 分支管理域（契约外新增功能，校验链收敛在 remote-branch-service 内）。
      // 列表：远端分支 + 相对主干的领先/落后 + 本地同名分支同步状态
      if (pathname === '/api/remote-branches' && req.method === 'GET') {
        try {
          const result = await listRemoteBranches(parsed.query.path);
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.1 刷新远端（fetch --prune --all）。git 层失败（网络/凭据/超时）不抛错，
      // 按既有 pull 口径返回 200 + ok:false 与原始输出
      if (pathname === '/api/fetch-remotes' && req.method === 'POST') {
        const { repoPath } = await readJson();
        try {
          const result = await fetchRemotes(repoPath);
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.1.2 批量刷新已打开标签页对应仓库的远端（全局自动刷新用）。只处理
      // 扫描配置内的仓库（交集过滤，清单外路径忽略）；单仓库失败不抛错
      // （口径同 13.1，只计入 failedCount）；minIntervalMs 毫秒内重复调用直接
      // 跳过，多标签页共享服务端节流窗口，避免并发对同一仓库 fetch 锁冲突
      if (pathname === '/api/fetch-remotes-batch' && req.method === 'POST') {
        const { repos, minIntervalMs } = await readJson();
        try {
          const result = await fetchRepoRemotesBatch({ repos, minIntervalMs: Number(minIntervalMs) || 0 });
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.2 基于现有远端分支创建新远端分支（纯远端操作，不落地本地分支）
      if (pathname === '/api/create-remote-branch' && req.method === 'POST') {
        const { repoPath, sourceRef, newBranchName } = await readJson();
        try {
          const result = await createRemoteBranch({ repoPath, sourceRef, newBranchName });
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.3 工作区分支切换 / 检出远端分支（可指定新本地分支名）
      if (pathname === '/api/checkout-branch' && req.method === 'POST') {
        const { repoPath, worktree, refType, ref, localName } = await readJson();
        try {
          const result = await checkoutBranch({ repoPath, worktreePath: worktree, refType, ref, localName });
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.4 合并远端/本地分支到目标工作区。干净合并直接完成（status: merged），
      // 冲突时保持 merge 现场并返回冲突清单（status: conflict），由 13.5-13.8 处理
      if (pathname === '/api/merge-ref' && req.method === 'POST') {
        const { repoPath, worktree, ref, refType } = await readJson();
        try {
          const result = await mergeRef({ repoPath, worktreePath: worktree, ref, refType });
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.5 读取工作区合并进行状态（冲突文件清单 + 双方分支标签），供 UI 恢复冲突面板
      if (pathname === '/api/merge-state' && req.method === 'GET') {
        try {
          const result = await getMergeState(parsed.query.worktree);
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.6 读取单个冲突文件的三方内容（工作区当前 / ours / theirs / base）
      if (pathname === '/api/merge-conflict-file' && req.method === 'GET') {
        try {
          const result = await getConflictFile({
            worktreePath: parsed.query.worktree,
            filePath: parsed.query.filePath
          });
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.7 处理单个冲突文件：采用当前分支 / 采用合并来源 / 写入自定义编辑内容，处理后 git add
      if (pathname === '/api/merge-resolve' && req.method === 'POST') {
        const { worktree, filePath, resolution, content } = await readJson();
        try {
          const result = await resolveConflictFile({ worktreePath: worktree, filePath, resolution, content });
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.8 完成合并（冲突全部处理后生成 merge commit）
      if (pathname === '/api/merge-commit' && req.method === 'POST') {
        const { worktree } = await readJson();
        try {
          const result = await commitMerge(worktree);
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.9 放弃合并（git merge --abort 恢复现场）
      if (pathname === '/api/merge-abort' && req.method === 'POST') {
        const { worktree } = await readJson();
        try {
          const result = await abortMerge(worktree);
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.10 本地分支清单（检出绑定 + 相对主干合入状态），供分支管理 Tab 左栏使用
      if (pathname === '/api/local-branches' && req.method === 'GET') {
        try {
          const result = await listLocalBranches(parsed.query.path);
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.11 删除远端分支（保护分支即远端默认分支不可删）
      if (pathname === '/api/delete-remote-branch' && req.method === 'POST') {
        const { repoPath, ref } = await readJson();
        try {
          const result = await deleteRemoteBranch({ repoPath, ref });
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 13.12 删除本地分支（主分支/被检出/未合入三重保护；force 为强删二次确认）
      if (pathname === '/api/delete-local-branch' && req.method === 'POST') {
        const { repoPath, branch, force, expected } = await readJson();
        try {
          const result = await deleteLocalBranch({ repoPath, branch, force: force === true, expected });
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 14.1 创建 Worktree：指定目录 + 分支（检出已有分支，或以起点引用新建分支），可同时登记别名
      if (pathname === '/api/create-worktree' && req.method === 'POST') {
        const { repoPath, worktreePath, branchMode, branchName, startPoint, name } = await readJson();
        let alias = '';
        try {
          alias = normalizeWorktreeName(name);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        }
        try {
          const result = await createWorktree({ repoPath, worktreePath, branchMode, branchName, startPoint });
          if (alias) {
            // 别名登记失败不影响创建结果，但要把失败原因带回给用户
            try {
              await setWorktreeName(result.path, alias);
              result.name = alias;
            } catch (metaErr) {
              result.nameError = `工作区已创建，但别名保存失败：${metaErr.message}`;
            }
          }
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 14.2 Worktree 上锁 / 解锁（git worktree lock / unlock）
      if (pathname === '/api/worktree-lock' && req.method === 'POST') {
        const { repoPath, worktreePath, lock, reason } = await readJson();
        try {
          const result = await setWorktreeLock({ repoPath, worktreePath, lock, reason });
          return sendJson(res, 200, result);
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 14.3 Worktree 别名读取（仅返回属于该仓库各 worktree 的条目）与设置（空名清除）
      if (pathname === '/api/worktree-meta' && req.method === 'GET') {
        const repoPath = parsed.query.path;
        if (!repoPath || !(await isGitRepo(repoPath))) {
          return sendJson(res, 400, { ok: false, error: '仓库路径无效' });
        }
        const allMeta = await readWorktreeMeta();
        const worktrees = await readWorktreeList(repoPath);
        const meta = {};
        await Promise.all(worktrees.map(async (wt) => {
          const real = await fs.realpath(wt.path).catch(() => path.resolve(wt.path));
          if (allMeta[real]) meta[real] = allMeta[real];
        }));
        return sendJson(res, 200, { ok: true, meta });
      }

      if (pathname === '/api/worktree-meta' && req.method === 'POST') {
        const { repoPath, worktreePath, name } = await readJson();
        if (!repoPath || !(await isGitRepo(repoPath))) {
          return sendJson(res, 400, { ok: false, error: '仓库路径无效' });
        }
        // 缺少路径时 realpath/path.resolve 会抛 TypeError 变成 500，先按参数错误拦截
        if (typeof worktreePath !== 'string' || worktreePath.trim() === '') {
          return sendJson(res, 400, { ok: false, error: 'worktreePath 必须为非空字符串' });
        }
        // 目标必须是本仓库的在册 worktree，防止借元数据接口给任意路径写文件。
        // realpath 归一后比对（/tmp 与 /private/tmp 这类符号链接别名视为同一路径）
        const worktrees = await readWorktreeList(repoPath);
        const targetReal = await fs.realpath(worktreePath).catch(() => path.resolve(worktreePath));
        const registered = await Promise.all(
          worktrees.map(async (wt) => fs.realpath(wt.path).catch(() => path.resolve(wt.path)))
        ).then(realPaths => realPaths.includes(targetReal));
        if (!registered) {
          return sendJson(res, 404, { ok: false, error: '指定的工作区不属于当前仓库或已失联' });
        }
        let alias = '';
        try {
          alias = normalizeWorktreeName(name);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        }
        try {
          await setWorktreeName(worktreePath, alias);
          return sendJson(res, 200, { ok: true, worktreePath, name: alias });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 14.4 以别名同步重命名 Worktree 根目录（git worktree move）并迁移别名元数据。
      // 主工作区目录承载共享 .git，仅支持改别名、不重命名目录（服务返回 moved:false 语义由 409 明示）
      if (pathname === '/api/worktree-rename' && req.method === 'POST') {
        const { repoPath, worktreePath, name } = await readJson();
        if (!repoPath || !(await isGitRepo(repoPath))) {
          return sendJson(res, 400, { ok: false, error: '仓库路径无效' });
        }
        // 缺少路径时 realpath/path.resolve 会抛 TypeError 变成 500，先按参数错误拦截
        if (typeof worktreePath !== 'string' || worktreePath.trim() === '') {
          return sendJson(res, 400, { ok: false, error: 'worktreePath 必须为非空字符串' });
        }
        let alias = '';
        try {
          alias = normalizeWorktreeName(name);
          if (!alias) throw httpError('名称不能为空', 400);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        }
        // 别名元数据以 realpath 为键，迁移前先取旧键
        const worktreesBefore = await readWorktreeList(repoPath);
        const oldReal = await fs.realpath(worktreePath).catch(() => path.resolve(worktreePath));
        const isRegistered = await Promise.all(
          worktreesBefore.map(async (wt) => fs.realpath(wt.path).catch(() => path.resolve(wt.path)))
        ).then(realPaths => realPaths.includes(oldReal));
        if (!isRegistered) {
          return sendJson(res, 404, { ok: false, error: '指定的工作区不属于当前仓库或已失联' });
        }
        try {
          const result = await renameWorktreeDirectory({ repoPath, worktreePath: oldReal, newName: alias });
          // 别名随目录迁移：旧键清除、新键写入
          const meta = await readWorktreeMeta();
          if (meta[oldReal]) {
            delete meta[oldReal];
            await writeWorktreeMeta(meta);
          }
          const newReal = await fs.realpath(result.to).catch(() => result.to);
          await setWorktreeName(newReal, alias);
          return sendJson(res, 200, { ok: true, worktreePath: newReal, name: alias, moved: result.moved, from: result.from });
        } catch (err) {
          const status = err.statusCode || 500;
          return sendJson(res, status, { ok: false, error: err.message });
        }
      }

      // 静态资源白名单（UI 已将内联脚本/样式外置）：仅 pathname 精确相等命中，
      // /app.js/、/app.js%00、/app.js/../ 等一切变形都不匹配白名单自然落入 404；
      // 文件缺失同样 404。凭据策略与静态页一致（desktop 模式不校验 token）。
      if (req.method === 'GET' && STATIC_FILE_WHITELIST[pathname]) {
        const entry = STATIC_FILE_WHITELIST[pathname];
        try {
          const content = await fs.readFile(path.join(config.staticRoot, entry.file));
          res.writeHead(200, {
            'Content-Type': entry.contentType,
            'Cache-Control': 'no-cache'
          });
          return res.end(content);
        } catch {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          return res.end('Not Found');
        }
      }

      // 静态首页 HTML
      if (pathname === '/' || pathname === '/index.html') {
        const html = await fs.readFile(path.join(config.staticRoot, 'index.html'), 'utf-8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        return res.end(html);
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    } catch (err) {
      // 业务错误可能携带 statusCode（413/409 等）；无标记时按内部错误处理
      const status = err && err.statusCode ? err.statusCode : 500;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendJson(res, status, { ok: false, error: err.message });
    }
  }

  return { server, ready, close };
}
