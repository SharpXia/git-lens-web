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
 * 一次仓库快照内的基准解析器。基准由本地分支标识，路径只反映当前检出位置。
 * @param {object} options - 当前仓库快照
 * @param {Array<object>} options.bases - 可用的基准分支及其最新提交
 * @param {Array<object>} options.missing - 暂不可用的基准
 * @param {string} options.mainBranch - 仓库默认分支
 * @param {Map<string,string>} options.overrides - 用户为本地分支指定的基准
 * @param {string|null} [options.defaultHead] - 主工作区游离时默认分支的提交
 * @param {(args: string[]) => Promise<string>} options.git - 在该仓库中执行 Git
 * @returns {{bases: Array<object>, resolve: Function}} 可用基准及按分支或游离提交查询的函数
 */
export function createBaseResolver({ bases, missing = [], mainBranch, overrides, defaultHead, git }) {
  const byBranch = new Map(bases.map(wt => [wt.branch, wt]));
  const fallback = byBranch.get(mainBranch) || { branch: mainBranch, path: null, head: defaultHead };
  const unavailable = new Set(missing.map(wt => wt.branch));
  const references = fallback.head && !byBranch.has(mainBranch) ? [...bases, fallback] : [...bases];
  // 失联版本只能用来排除误配。独立版本仍可正常识别，不因其它目录失联而全部失效。
  references.push(...missing.filter(wt => wt.head && !/^0+$/.test(wt.head)));
  let origins;
  let timelines;
  const distances = new Map();
  const decisions = new Map();

  function result(base, source, override = null) {
    return {
      isBase: source === 'self',
      baseOrder: source === 'self' ? bases.indexOf(base) : undefined,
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
        if (!created.has(branch)) created.set(branch, { head, from, time: Number(time) });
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

  // 一次性取各基准实际移动的时间。提交时间不等于切换、合并或快进的时间，
  // 用 ref@{日期} 还会在日志不够早时静默返回最早的一条，不能据此还原当时的版本。
  async function readTimelines() {
    const log = await git([
      'reflog', 'show', '--date=raw', '--format=%H%x00%gD',
      ...references.map(base => `refs/heads/${base.branch}`), '--'
    ]);
    const history = new Map();
    for (const line of log.split('\n')) {
      const [head, selector] = line.split('\0');
      const match = selector?.match(/^refs\/heads\/(.+)@\{(\d+) [+-]\d+\}$/);
      if (!match) continue;
      const [, branch, time] = match;
      if (!history.has(branch)) history.set(branch, []);
      history.get(branch).push({ head, time: Number(time) });
    }
    return history;
  }

  async function snapshotAt(time, created) {
    timelines ||= readTimelines().catch(() => new Map());
    const history = await timelines;
    const snapshot = [];
    for (const base of references) {
      // 后来才创建的版本不是当时的候选。缺失早期日志则不能把缺席当作排除证据。
      if (created.get(base.branch)?.time > time) continue;
      const heads = new Set();
      for (const entry of history.get(base.branch) || []) {
        if (entry.time > time) continue;
        heads.add(entry.head);
        // reflog 只有秒精度。同秒内可能连续切换多次，要连同该秒前的最后一个位置一起考虑。
        if (entry.time < time) break;
      }
      // 某一条基准的日志过期不能使其它版本退回到合并后的状态。缺日志时仅将其
      // 现有提交作为竞争证据，不能靠它覆盖其它基准在创建时刻的实际位置。
      snapshot.push({ base, heads: heads.size ? [...heads] : [base.head], uncertain: !heads.size });
    }
    if (snapshot.length === references.length && snapshot.every(item => item.uncertain)) return null;
    return snapshot;
  }

  // 只沿创建点的第一父链计算距离。集成分支可能已合并其它版本，大量侧线提交
  // 不能盖过它原来的开发线。多个分支共用同一对提交时只遍历一次提交图。
  function distance(head, point) {
    if (head === point) return 0;
    const key = `${head}\0${point}`;
    if (!distances.has(key)) {
      distances.set(key, git(['rev-list', '--first-parent', '--count', `${head}..${point}`, '--']).then(Number));
    }
    return distances.get(key);
  }

  async function nearestBase(point, snapshot) {
    const ranked = await Promise.all(snapshot.map(async ({ base, heads, uncertain }) => ({
      base, uncertain,
      count: heads.includes(point) ? 0 : Math.min(...await Promise.all(heads.map(head => distance(head, point))))
    })));
    ranked.sort((a, b) => a.count - b.count);
    if (!Number.isFinite(ranked[0]?.count) || ranked[0].uncertain || ranked[0].count === ranked[1]?.count) return null;
    // 只有一个更早的基准且不含起点时，不能把孤立历史直接判成它的派生分支。
    if (ranked.length === 1 && references.length > 1 && ranked[0].count > 0) return null;
    return ranked[0].base;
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
    let fork = null;
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const origin = created.get(parent);
      if (!origin) break;
      fork = origin;
      parent = origin.from;
      // 后来删除再重建的同名分支不再是原父分支，不能继承它的新来源或手选关系。
      if (created.get(parent)?.time > origin.time) break;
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
    const snapshot = fork && await snapshotAt(fork.time, created);
    const candidates = snapshot || references.map(base => ({ base, heads: [base.head] }));
    // 历史只决定分支身份。所有下游对比和清理复核都使用该分支本轮的最新提交。
    const base = await nearestBase(fork?.head || head || `refs/heads/${branch}`, candidates).catch(() => null);
    if (base && unavailable.has(base.branch)) return result(fallback, 'missing');
    if (base) return result(base, snapshot ? 'fork-time' : fork ? 'fork-point' : 'history');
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
