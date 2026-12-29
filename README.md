# Git Lens

**看清本地 Git 仓库的 Worktree、分支和代码差异。**

[![Release](https://img.shields.io/github/v/release/SharpXia/git-lens-web)](https://github.com/SharpXia/git-lens-web/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS-black?logo=apple&logoColor=white)](https://github.com/SharpXia/git-lens-web/releases)

Git Lens 是一个 Electron 桌面应用：扫描你指定的 Workspace，集中查看仓库状态、Worktree、分支、提交和 Diff，再决定是否清理或执行本地 Git 操作。项目早期以浏览器页面形态交付，自 v1.0.0 起以桌面应用为主要形态发布，仓库名 `git-lens-web` 沿用至今。

[下载安装](#下载安装) · [功能概览](#功能概览) · [界面预览](#界面预览) · [分支安全判定](#分支安全判定) · [架构](#架构) · [使用指南](#使用指南) · [Roadmap](#roadmap)

> [!NOTE]
> 文档中的截图与动图由当前版本在临时虚构仓库中实际运行生成。图片里的仓库名、路径、提交、分支和用户均为演示数据，不对应任何真实项目。

## 为什么使用它

这个工具最初要解决的问题来自 AI 并行开发：当多个 agent 同时开工、每个任务各自创建 Worktree 和分支时，本地很快会堆出十几个工作区、几十条分支——哪些有未提交改动、哪些早已被合并或吸收、哪些可以安全删除，单靠命令行很难看清。人在多分支并行时尚且如此，AI 并行开发更是把这个问题放大了一整个数量级：

- 不容易快速判断哪个 Worktree 还有未提交改动；
- 分支已经被合并、被 Cherry-pick 吸收或只剩无效引用时，单看提交数量容易误判；
- 对比两个分支前，常常需要先创建 Worktree；
- 清理 Worktree、分支或未提交修改时，需要在多个 Git 命令之间切换。

Git Lens 把这些信息放进一个本地桌面窗口，先展示事实和 Diff，再提供有确认步骤的清理、Stash、Cherry-pick、Revert 和本地 MR 操作。

## 下载安装

### 安装包

1. 前往 [Releases](https://github.com/SharpXia/git-lens-web/releases) 下载最新版本；
2. 按芯片选择安装包：
   - Apple Silicon：`git-lens-web-<版本>-mac-arm64.dmg`
   - Intel：`git-lens-web-<版本>-mac-x64.dmg`
3. 打开 dmg，将应用拖入「应用程序」。

安装包已完成 Developer ID 签名并通过 Apple 公证，可直接打开。

### 校验下载文件

每个 Release 附带 `SHA256SUMS.txt`。下载后与本机计算的哈希比对：

```bash
shasum -a 256 git-lens-web-1.1.4-mac-arm64.dmg
```

输出与 `SHA256SUMS.txt` 中对应行一致即可。

### 自动更新

应用内置更新检查：发布新版本后，应用内会收到提示并完成更新，无需重新下载安装包。

### 平台支持

当前提供 macOS 安装包（Apple Silicon / Intel）。Windows 与 Linux 打包在计划中，见 [Roadmap](#roadmap)。

### 从源码运行

环境要求：`git` 可以在终端直接调用；已安装 pnpm 11（推荐通过 `corepack enable` 启用）；Node.js 版本满足 `^20.19.0 || >=22.12.0`。

```bash
git clone https://github.com/SharpXia/git-lens-web
cd git-lens-web
pnpm install --frozen-lockfile
pnpm exec electron electron/main.js
```

仓库同时保留浏览器形态的本地服务入口：`pnpm start` 后访问 [http://127.0.0.1:9527](http://127.0.0.1:9527)，服务只监听本机回环地址。

## 功能概览

| 模块 | 当前能力 |
| --- | --- |
| 📁 扫描目录 | 添加多个 Workspace 并持久化；检查目录本身和直接子目录中的 Git 仓库；支持系统目录选择器和手动输入路径。 |
| 📊 仓库总览 | 展示 Worktree、分支、失联引用和可清理项；支持仓库搜索、收藏和星标筛选。 |
| 🧭 多版本基准 | 主工作区与已锁定的版本工作区可同时作为基准。支持自动识别来源、手动指定、按基准筛选和批量清理。 |
| 🌳 Worktree 管理 | 查看主工作区、锁定基准和派生工作区的目录状态、未提交文件、领先与落后及绑定分支。支持创建、移除、上锁、解锁、Prune 和批量清理。重命名附加工作区时会同步修改目录名，主工作区只改显示名。 |
| 🌿 分支管理 | 左右分栏管理本地与远端分支。支持检出到指定工作区、同步状态、手动或定时 fetch、远端分支创建和合并、冲突处理。未合入所属基准的本地分支需要二次确认才能强删，受保护的远端分支不可删。 |
| 🌿 分支透视 | 显示基准分支、工作区占用、合入与内容吸收状态和过期分支，支持普通删除与强制删除。 |
| ⚡ Branch Diff | Base 和 Target 可分别选择 Worktree 或本地分支，支持 Worktree ↔ Worktree、分支 ↔ 分支以及混合比较；支持 `⌘F` 源码查找（跨文件、折叠文件与长行定位）；变更文件按源码、文档、资源分类，再按后缀与 Added → Modified → Deleted → Untracked 排序。 |
| 🧹 未提交自审 | 选择同一个 Worktree 时进入自审模式，查看未提交和未跟踪文件；支持 Stash、Pop、Drop 和丢弃全部修改。 |
| 🔀 本地 MR | 对两个本地分支创建 Merge Request，经过通过、要求修改或拒绝后再执行 `git merge --no-ff`；冲突会自动中止并保留 MR。 |
| 📋 提交记录 | 查看分支相对所属基准的领先/落后，按作者、关键词和日期过滤，按日期分组浏览，并展开提交详情和单提交 Diff。 |
| 🍒 提交操作 | 对当前分支执行 Cherry-pick 或 Revert；冲突、空提交和不合法目标会返回中文错误，并自动恢复现场。 |
| 🗂 多标签工作区 | 每个仓库一个标签；标签支持拖拽排序与插入位置提示，`⌘1`–`⌘9` / `⌘0` 按位置切换，标签顺序在重启后保持。 |
| 🎨 多主题外观 | 12 套设计师风格主题各含亮 / 暗双态；支持自定义强调色与圆角、亮 / 暗 / 跟随系统三态切换；标签条与红绿灯区底色随主题联动。 |

## 界面预览

下面的动图来自一组虚构 fixture，依次展示仓库总览、Branch Diff、提交记录、未提交自审和本地 MR。它是当前版本桌面窗口的实际渲染结果，用来快速了解主要操作路径。

<p align="center">
  <img src="./docs/images/readme-workflow.gif" alt="Git Lens 桌面版从仓库总览到 Branch Diff、提交记录、未提交自审和本地 MR 的实际界面流程" width="760">
</p>

仓库总览左侧显示 Worktree 的未提交修改、领先与落后，右侧显示本地分支相对各自基准的合入状态和清理建议。

<p align="center">
  <img src="./docs/images/desktop-overview.png" alt="仓库总览：Worktree 管理与本地分支透视" width="760">
</p>

Branch Diff：基准与对比可分别选择 Worktree 或分支，变更文件分类展示，逐文件展开代码差异。

<p align="center">
  <img src="./docs/images/desktop-diff.png" alt="Branch Diff：主工作区与功能分支的全量对比" width="760">
</p>

本地 MR：审阅通过后才能合并，冲突会自动中止并保留 MR 记录。

<p align="center">
  <img src="./docs/images/desktop-mr.png" alt="本地 Merge Request 详情：审阅状态与领先提交" width="760">
</p>

### 多主题配色

v1.2.0 起内置 12 套设计师风格主题：每套提供亮 / 暗双态，支持自定义强调色与圆角，以及亮 / 暗 / 跟随系统三态切换；标签条与 macOS 红绿灯区底色随主题联动，窗口整体浑然一体。下面的动图依次展示 12 套主题的实际渲染效果（液态玻璃给出昼、夜两种形态）：

<p align="center">
  <img src="./docs/images/theme-gallery.gif" alt="12 套主题配色轮播：Linear、Raycast、液态玻璃（夜/昼）、Supabase、Discord、Stripe、Perplexity、暖陶、Notion、macOS、终端" width="760">
</p>

| 预设 | 视觉签名 |
| --- | --- |
| Linear（默认） | 紫蓝生产力工具，克制聚焦 |
| Raycast | 红橙渐变与玻璃高光的命令面板感 |
| 液态玻璃 | 半透明毛玻璃面板与环境渐变底 |
| Supabase | 翡翠绿与近黑面板 |
| Discord | 模糊紫与圆角容器 |
| Stripe | 雾紫点缀的浅色商务风 |
| Perplexity | 青瓷蓝与米白纸感 |
| 暖陶 | 陶土橙与奶油底 |
| Notion | 暖灰文档感与细分隔线 |
| macOS | 原生 vibrancy 与分段控件 |
| 终端 | 等宽字体与荧光绿的 TUI 复古 |

## 多版本工作区

一个 Git 仓库可以同时维护多个版本。Git Lens 默认将主工作区和已上锁、目录可用且检出了本地分支的附加工作区作为比较基准。下表展示一种三版本的目录安排。

| 工作区 | Git 状态 | 派生分支举例 | 默认比较对象 |
| --- | --- | --- | --- |
| `project` | 主工作区 | `feature/new` | `main` |
| `project-dev` | 已加锁 | `task/A08` | `release/dev` |
| `project-stable` | 已加锁 | `task/sdk` | `release/stable` |

- **指定版本基准**。在总览对附加工作区上锁即可。若只是临时防误删，点击「基准工作区」可保留 Git 锁和锁定理由，取消该分支的基准身份。点击「设为基准」可恢复。游离 HEAD、空仓库和失联目录不会成为基准。
- **查看派生关系**。选择顶部的「比较基准」，两侧列表、统计和批量清理预览都按该版本筛选。新建分支时会预选这个版本作为起点，仍可改选。使用「与基准对比」查看当前任务的实际改动。基准自身支持本地自审，提交记录默认显示完整历史。
- **识别派生来源**。Git Lens 先查本地手动选择，再沿分支的 reflog 创建记录查找具名来源。用 `git switch -c` 创建的分支可能只记录了 HEAD，应用会核对同时发生的工作区切换。只有 SHA 或无法确定来源名称时，应用会统计从各基准出发还缺多少个提交才能覆盖创建点的历史，优先选取数量最少的基准。缺少创建记录时，用当前提交推断。
- **确认不明确的归属**。多个版本同样接近或原手选基准失效时，界面会显示「待确认」。此时仍可查看临时 Diff，该条目不会参与批量清理。在工作区或本地分支行选择基准即可确认，两个入口同步生效。
- **临时跨版本审查**。在 Branch Diff 手选 Base、交换两侧或从 MR 进入时，以明确选择的两个端点为准。临时比较不会修改派生分支归属。基准上的未提交文件不会计入派生分支的提交差异。
- **新建本地 MR**。选择源分支会预填其所属基准。手动选定目标后，切换源分支会保留目标。归属待确认时请自行指定目标。

手动选择保存在当前仓库的 Git 本地配置中，所有工作区共享。分支的 `branch.<分支名>.gitLensBase` 记录指定的基准分支名，选择「恢复自动识别」会移除该项。`branch.<分支名>.gitLensUseAsBase=false` 表示该分支锁定时仅受保护。自动识别不写配置，这些选项不改变 upstream，也不会随提交推送。原基准改名或换分支后，失效的手选关系需要重新确认。

## 分支安全判定

判定的第一步是确定所属基准。即使功能已进入另一个版本，只要它还没有进入自己的基准，就不能据此推荐清理。Git Lens 在 `src/git-inspector.js` 中检查以下证据。

| 依据 | 判定条件 |
| --- | --- |
| 提交历史 | 目标提交是基准的祖先，或两者指向相同提交。 |
| 文件树 | 目标和基准的文件树完全相同。 |
| 补丁 | `git cherry` 确认目标的补丁全部等价合入，且没有待核实的合并提交。 |
| 三方合并 | `git merge-tree` 模拟合并没有冲突，结果树与基准相同。 |
| 历史整合 | 基准历史中的整合提交包含分支全部改动路径，且文件内容和模式都吻合，或整棵树与包含目标提交的协调分支相同。仅仅改过同名文件不算合入。 |
| 协调分支交付 | 已合入同一基准的分支包含该任务的全部提交。这类过时快照会标记交付分支。 |

已吸收的改动不会重复算作独有的领先提交。通过协调分支交付的旧快照仍可查看历史差异。原有判定思路见[分支安全判定的推导](https://xxdupup.top/posts/branch-safety-beyond-ahead-behind/)。

## 架构

```text
┌────────────────────────────────────────────────────┐
│ Electron 主进程                                     │
│   窗口与融合标题栏 · 标签条 · 更新检查                │
│   内置本地服务子进程（127.0.0.1 随机端口 + 会话凭据）  │
└──────────────────────┬─────────────────────────────┘
                       │ 每个仓库标签一个 WebContentsView
┌──────────────────────▼─────────────────────────────┐
│ 渲染层（原生 HTML / CSS / JavaScript）               │
│   仓库总览 · Branch Diff · 本地 MR · 提交记录         │
└──────────────────────┬─────────────────────────────┘
                       │ HTTP（仅环回 + 会话凭据）
┌──────────────────────▼─────────────────────────────┐
│ Git Lens 服务（Express）                             │
│   仓库发现 · 状态分析 · Diff · MR 状态机              │
│   经 git CLI 读取和修改本地仓库                       │
└────────────────────────────────────────────────────┘
```

本地服务由应用统一启动和退出，只监听 `127.0.0.1`，API 请求需携带主进程注入的会话凭据。仓库内容不经过任何远程服务，全部操作都发生在本机。

## 使用指南

### 1. 配置扫描目录

首次打开应用时，点击「扫描目录」，使用系统目录选择器或手动输入添加一个或多个 Workspace。

每个扫描目录按以下规则处理：

1. 如果目录本身是 Git 仓库，直接加入仓库列表；
2. 如果目录本身不是 Git 仓库，只检查它的直接子目录；
3. 不会递归扫描更深层级；
4. 不存在、不可读或不是目录的路径会被拒绝保存。

### 2. 选择仓库

顶部仓库选择器支持：

- 按仓库名或路径模糊搜索；
- 将常用仓库加入星标；
- 只看星标仓库；
- 使用方向键和 Enter 选择。

重新打开应用后，各标签会恢复上次的仓库与页面状态。

### 3. 查看仓库状态

在「仓库总览与管理」中重点关注：

- Worktree 是否存在于磁盘；
- Worktree 是否有未提交或未跟踪文件；
- 分支是否被 Worktree 占用；
- 分支是否已经合入、被内容吸收或长期未活动；
- 是否存在失联 Worktree 引用和可安全清理项。

多版本仓库可先[按基准筛选](#多版本工作区)。领先徽章会结合祖先关系、树一致、补丁等价和 `merge-tree` 判定，避免把已经通过 Cherry-pick、Revert 或 squash 吸收的内容继续当成独有改动。判定细节见[分支安全判定](#分支安全判定)。

### 4. 审查 Diff

可以从 Worktree 或分支行进入 Diff，也可以直接打开「Worktree 差异对比 (Branch Diff)」：

- **仅未提交 & 未跟踪**：只看工作区当前修改；
- **全量变更**：同时看提交内容和未提交修改；
- **仅已提交**：只比较引用中的已提交内容；
- **同一 Worktree**：自动进入未提交自审模式；
- **分支 ↔ 分支**：不读取任何 Worktree 的脏数据；
- **图片和二进制文件**：按文件类型展示，不把二进制内容当作普通文本 Diff；
- **源码查找**：`⌘F` 在差异中定位内容，支持跨文件、折叠文件与长行。

### 5. 使用本地 MR

创建本地 MR 后按以下流程操作：

1. 选择源分支和目标分支；
2. 填写标题和描述；
3. 审阅通过、要求修改或拒绝；
4. 只有审阅通过后才能合并；
5. 合并使用 `git merge --no-ff`，成功后记录合并提交；
6. 目标 Worktree 不干净或发生冲突时，服务会自动中止合并并保留 MR。

### 6. 管理提交和未提交修改

从 Worktree 或分支行打开「提交记录」：

- 按作者、关键词、开始日期和结束日期过滤；
- 按日期分组查看提交；
- 展开完整提交正文、父提交和文件统计；
- 查看单提交逐文件 Diff；
- 将提交 Cherry-pick 到指定目标 Worktree；
- Revert 当前分支上的提交；
- 对未提交修改执行 Stash、Pop、Drop 或丢弃全部修改。

所有会修改 Git 仓库的操作都有二次确认。操作失败时会返回明确错误；Cherry-pick、Revert 和 MR 合并会尽量自动中止，避免仓库残留冲突状态。

### 7. 清理 Worktree 和分支

批量操作先展示目标和对应基准。执行时重新读取仓库，逐项检查绑定、锁、目标提交和基准提交。确认期间状态改变的项目会被跳过。

- 「移除已同步 Worktree」只处理归属明确、已交付、无未提交或未跟踪文件的普通工作区。默认保留绑定分支。
- 「删除无效分支」只处理已交付、未被工作区占用且未受保护的本地分支。过期本身不代表可删除。
- 上述两项受「比较基准」筛选限制，文本搜索只影响列表显示。请以确认窗口中的完整清单为准。
- 「Prune 无效引用」调用 `git worktree prune`，范围是整个仓库，不受版本筛选限制。
- 单项移除会显示归属和风险。强制移除脏工作区会丢弃未提交的文件，勾选删除绑定分支前请先核对未合入的提交。

> [!CAUTION]
> 清理、Stash、丢弃修改、Cherry-pick、Revert 和本地 MR 合并都会修改本地 Git 仓库。执行前请核对目标路径、分支和需要保留的提交。未合并分支的删除可能使用强制删除。

## 配置与数据

默认配置文件：

```text
~/.config/git-lens-web/config.json
```

可以用环境变量覆盖配置目录：

```bash
GIT_LENS_CONFIG_DIR=/tmp/git-lens-web-dev-9528
```

配置文件只保存扫描目录列表。仓库状态、提交、分支和 Diff 都在请求时直接从本地 Git 仓库读取。

本地 MR 的记录也保存于配置目录下，按仓库路径归一化后分开存储。应用不会把仓库内容上传到远程服务。

## Roadmap

- Windows 安装包与自动更新适配；
- Linux 打包。

以上为方向性计划，暂无时间表。

## 项目结构

```text
electron/main.js        Electron 主进程：窗口、标签条、内置服务与更新检查
electron/…              标签条页面、窗口 chrome、服务配置与用户数据迁移等支撑模块
public/index.html       渲染层界面、样式与交互
src/server.js           服务入口（浏览器形态）
src/git-lens-server.js  本地 HTTP 服务、仓库发现与 API 路由
src/git-inspector.js    Git 状态分析、分支判定、Diff、提交和清理操作
src/worktree-bases.js   多版本基准资格与分支来源识别
src/merge-request-service.js
                        本地 MR 状态机和 Git 合并流程
src/merge-request-store.js
                        本地 MR 持久化
scripts/qa/             桌面与浏览器形态的隔离 E2E 测试
test/                   Git 状态、Diff、MR、Stash 和清理测试
docs/images/            README 界面截图与流程动图
```

渲染层使用原生 HTML、CSS 和 JavaScript，无需前端构建产物；服务通过 git CLI 读取和修改本地仓库。

## 验证

运行仓库测试：

```bash
# 多版本基准、清理安全与 Diff 的 Git 回归
node --test test/worktree-bases.test.mjs test/diff-refs.test.mjs test/delivered-via.test.mjs

# 多版本工作区的隔离 Electron 回归
node --test test/worktree-bases-desktop.test.mjs

# 桌面端隔离 E2E（qa-root、配置与用户数据全部独立）
pnpm run test:desktop:isolated
pnpm run test:desktop:full
```

桌面自动化默认以隐藏窗口在后台运行，不抢占焦点。系统全屏等会切换 macOS Space、占满屏幕的侵入式用例默认跳过，只在发版前等关键阶段显式开启（全屏往返需要真实前台窗口，需叠加 `GIT_LENS_E2E_FOREGROUND=1`）：

```bash
GIT_LENS_E2E_INTRUSIVE=1 GIT_LENS_E2E_FOREGROUND=1 node --test test/tab-reorder.test.mjs
GIT_LENS_E2E_INTRUSIVE=1 GIT_LENS_E2E_FOREGROUND=1 pnpm run test:desktop:full
```

集成验证脚本需要先启动隔离服务，并将测试配置目录指向同一份 `GIT_LENS_CONFIG_DIR`。具体命令和 fixture 构建方式见：

- [本地 MR 与 Branch Diff 验证说明](./docs/local-mr-branch-diff.md)
- [Worktree 提交记录入口方案](./docs/design-worktree-commit-history-entry.md)

## 许可证

本项目以 [Apache License 2.0](./LICENSE) 发布。
