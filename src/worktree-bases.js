/**
 * 只有可读取的具名分支能提供稳定的比较基准，未提交过的仓库也不能作为基准。
 * @param {object} wt - Git 登记信息及目录状态
 * @returns {boolean} 是否有资格参与基准选择
 */
export function canUseAsBase(wt) {
  return Boolean((wt.isMain || wt.isLocked) && wt.branch && wt.existsOnDisk
    && !wt.bare && !wt.isPrunable && wt.head && !/^0+$/.test(wt.head));
}

/**
 * 一次仓库快照内的基准解析器。主工作区仍然唯一，锁只让有本地分支且在盘的
 * 附加工作区参与比较，不改变 Git 对主目录、移动和解锁的约束。
 * @param {object} options - 当前仓库快照
 * @param {Array<object>} options.worktrees - Git 登记的工作区和磁盘状态
 * @param {string} options.mainBranch - 仓库默认分支
 * @param {Map<string,string>} options.overrides - 用户为本地分支指定的基准
 * @param {string|null} [options.defaultHead] - 主工作区游离时默认分支的提交
 * @param {(args: string[]) => Promise<string>} options.git - 在该仓库中执行 Git
 * @returns {{bases: Array<object>, resolve: Function}} 可用基准及按分支或游离提交查询的函数
 */
export function createBaseResolver({ worktrees, mainBranch, overrides, defaultHead, git }) {
  const bases = worktrees.filter(wt => canUseAsBase(wt) && !wt.baseDisabled);
  const byBranch = new Map(bases.map(wt => [wt.branch, wt]));
  const fallback = byBranch.get(mainBranch) || { branch: mainBranch, path: null, head: defaultHead };
  const missing = worktrees.filter(wt => wt.isLocked && wt.branch && !wt.baseDisabled && !canUseAsBase(wt));
  const unavailable = new Set(missing.map(wt => wt.branch));
  // 主区切到游离 HEAD 时，保留可解析的默认分支参与比较，但不能把游离目录作为它的路径。
  const references = fallback.head && !fallback.path ? [...bases, fallback] : [...bases];
  // 失联版本只能用来排除误配。独立版本仍可正常识别，不因其它目录失联而全部失效。
  references.push(...missing.filter(wt => wt.head && !/^0+$/.test(wt.head)));
  let origins;
  const distances = new Map();
  const decisions = new Map();

  function result(base, source, override = null) {
    return {
      isBase: source === 'self',
      baseBranch: base.branch,
      baseHead: base.head || null,
      baseWorktreePath: base.path,
      baseSource: source,
      baseOverride: override,
      baseUncertain: source === 'ambiguous' || source === 'missing'
    };
  }

  // 同一轮只读取一次本地分支和所有工作区的 HEAD 日志。显式来源不会因随后合入其它版本而改变。
  async function readOrigins() {
    const log = await git([
      'reflog', 'show', '--exclude=refs/remotes/*', '--exclude=refs/tags/*', '--all',
      '--date=raw', '--format=%H%x00%gD%x00%gs',
      '--grep-reflog=^branch: Created from ', '--grep-reflog=^checkout: moving from ', '--'
    ]);
    const created = new Map();
    const checkouts = new Map();
    for (const line of log.split('\n')) {
      const [head, selector, message] = line.split('\0');
      const match = selector?.match(/^(.+)@\{(\d+) [+-]\d+\}$/);
      if (!match || !message) continue;
      const [, ref, time] = match;
      if (ref.startsWith('refs/heads/') && message.startsWith('branch: Created from ')) {
        const branch = ref.slice('refs/heads/'.length);
        const from = message.slice('branch: Created from '.length).replace(/^refs\/heads\//, '');
        if (!created.has(branch)) created.set(branch, { head, from, time });
      } else if (ref === 'HEAD' || ref.endsWith('/HEAD')) {
        const move = message.match(/^checkout: moving from (\S+) to (\S+)$/);
        if (!move) continue;
        const key = `${move[2]}\0${head}\0${time}`;
        if (!checkouts.has(key)) checkouts.set(key, new Set());
        checkouts.get(key).add(move[1]);
      }
    }
    // switch -c 常只记“从 HEAD 创建”。仅当分支、提交、时间均吻合且来源唯一时采用切换记录。
    for (const [branch, origin] of created) {
      if (origin.from !== 'HEAD') continue;
      const sources = checkouts.get(`${branch}\0${origin.head}\0${origin.time}`);
      if (sources?.size === 1) origin.from = [...sources][0];
    }
    return created;
  }

  // 只统计起点一侧的独有提交。基准分叉后可能已向前演进很远，把它的提交数
  // 加进距离反而会偏向更新较慢的版本。多条分支共用起点时只遍历一次提交图。
  function nearestBase(point) {
    if (!distances.has(point)) {
      distances.set(point, Promise.all(references.map(async base => {
        const count = Number(await git(['rev-list', '--count', `${base.head}..${point}`, '--']));
        return { base, count };
      })).then(ranked => {
        ranked.sort((a, b) => a.count - b.count);
        if (!Number.isFinite(ranked[0]?.count) || ranked[0].count === ranked[1]?.count) return null;
        return ranked[0].base;
      }).catch(() => null));
    }
    return distances.get(point);
  }

  async function infer(branch, head) {
    if (byBranch.has(branch)) return result(byBranch.get(branch), 'self');
    const override = overrides.get(branch);
    if (override) {
      return byBranch.has(override)
        ? result(byBranch.get(override), 'manual', override)
        : result(fallback, 'missing', override);
    }
    if (references.length === 1 && !unavailable.size && references[0] === fallback) return result(fallback, 'main');
    // 未启用 reflog 或历史已过期时，仍可按提交图判断。
    origins ||= readOrigins().catch(() => new Map());
    const created = await origins;

    // 功能分支也可能从协调分支继续派生。只跟随本地创建链，防止重命名、
    // 删除后重建等情况造成循环。HEAD 和裸 SHA 不包含工作区身份。
    const seen = new Set();
    let parent = branch;
    let point = null;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const origin = created.get(parent);
      if (!origin) break;
      point ||= origin.head;
      parent = origin.from;
      if (byBranch.has(parent)) return result(byBranch.get(parent), 'fork');
      if (unavailable.has(parent)) return result(fallback, 'missing');
      if (parent === 'HEAD' || /^[0-9a-f]{7,64}$/i.test(parent)) break;
      const inherited = overrides.get(parent);
      if (inherited) {
        return byBranch.has(inherited) ? result(byBranch.get(inherited), 'inherited') : result(fallback, 'missing');
      }
    }
    if (!references.length) return result(fallback, 'missing');
    if (references.length === 1 && !fallback.head) return result(references[0], 'ambiguous');
    const base = await nearestBase(point || head || `refs/heads/${branch}`);
    if (base && unavailable.has(base.branch)) return result(fallback, 'missing');
    if (base) return result(base, point ? 'fork-point' : 'history');
    // 并列时主区仅用于临时查看 Diff，不能以该推测给出安全清理结论。
    return result(fallback, 'ambiguous');
  }

  function resolve(branch, head) {
    const key = branch || `:${head}`;
    if (!decisions.has(key)) decisions.set(key, infer(branch, head));
    return decisions.get(key);
  }

  return { bases, resolve };
}
