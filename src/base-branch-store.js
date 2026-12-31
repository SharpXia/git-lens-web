import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// HTTP 请求内的总览、提交、分支管理和清理都要使用同一份登记，不同 App 实例互不污染。
const scope = new AsyncLocalStorage();
const memory = { entries: new Map(), pending: Promise.resolve() };

/**
 * 每个服务实例独立保存首次发现的基准分支，避免查看仓库时改写用户的 Git 配置。
 * @param {string} configDir - 当前实例的私有配置目录
 * @returns {Function} 在本实例的基准登记范围内执行回调
 */
export function createBaseBranchScope(configDir) {
  const store = { file: path.join(configDir, 'base-branches.json'), pending: Promise.resolve() };
  return callback => scope.run(store, callback);
}

async function loadEntries(file) {
  try {
    const rows = JSON.parse(await fs.readFile(file, 'utf8'));
    return new Map(rows.map(row => [row.repo, row]));
  } catch (err) {
    if (err.code === 'ENOENT') return new Map();
    // 文件损坏时不能以碰巧检出的分支重置所有基准，更不能据此继续推荐清理。
    throw new Error(`读取基准分支登记失败：${err.message}`);
  }
}

async function saveEntries(file, entries) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify([...entries.values()], null, 2), { mode: 0o600 });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

/**
 * 主目录和锁只在首次发现时提供分支名。切换分支时保留原身份，解锁时撤销该锁的自动登记。
 * @param {Array<object>} worktrees - 当前 Git 工作区登记，首项为主目录
 * @param {object} [options] - 本次登记的主基准选项
 * @param {string} [options.primary] - 用户明确选择的新主基准
 * @param {string|null} [options.defaultBranch] - 首次打开时主目录游离，仍可确认的本地默认分支
 * @param {{path:string, branch:string|null}} [options.movedLock] - 目录改名后随锁迁移的旧登记
 * @returns {Promise<object>} 主基准与各锁最初登记的分支名，绝不缓存提交或派生判定
 */
export function rememberBaseBranches(worktrees, { primary, defaultBranch, movedLock } = {}) {
  const store = scope.getStore() || memory;
  // 同一窗口内也会并发请求总览、分支和提交，登记必须串行合并再原子落盘。
  const update = store.pending.then(async () => {
    const main = worktrees[0];
    const repo = main.path;
    const entries = store.entries || await loadEntries(store.file);
    const previous = entries.get(repo);
    const locks = new Map(previous?.locks?.map(lock => [lock.path, lock.branch]));
    if (movedLock) locks.set(movedLock.path, movedLock.branch);
    const next = {
      repo,
      primary: primary || previous?.primary || main.branch || defaultBranch || null,
      locks: worktrees.filter(wt => !wt.isMain && wt.isLocked).map(wt => ({
        path: wt.path,
        branch: locks.has(wt.path) ? locks.get(wt.path) : wt.branch || null
      }))
    };
    if (JSON.stringify(previous) !== JSON.stringify(next)) {
      const changed = new Map(entries).set(repo, next);
      if (store.file) await saveEntries(store.file, changed);
      store.entries = changed;
    } else {
      store.entries = entries;
    }
    return next;
  });
  store.pending = update.catch(() => {});
  return update;
}
