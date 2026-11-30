/**
 * Git Lens 桌面版 preload 脚本。
 *
 * 运行环境：sandbox: true + contextIsolation: true（契约 §6）。
 * 沙箱化 preload 只能使用 CommonJS 且仅能 require 限定的 Electron 内置模块；
 * 因仓库 package.json 为 "type": "module"，这里使用 .cjs 扩展名强制按 CommonJS 解释。
 *
 * 只暴露契约 §6 冻结的 `window.gitLens`，不新增任何通道；
 * 所有入参在进入 IPC 前完成类型校验，主进程仍会二次校验。
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/**
 * 校验回调参数为函数，失败时抛出中文类型错误。
 * @param {unknown} value - 待校验的值
 * @param {string} name - 参数名（用于错误提示）
 */
function assertFunction(value, name) {
  if (typeof value !== 'function') {
    throw new TypeError(`gitLens.${name} 的参数必须是函数`);
  }
}

/**
 * 校验外部链接为 http/https 字符串。
 * @param {unknown} value - 待校验的值
 */
function assertHttpUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) {
    throw new TypeError('gitLens.openExternal 仅支持 http/https 链接');
  }
}

const gitLens = {
  /** 页面据此判定桌面模式；浏览器模式下 window.gitLens 不存在 */
  isDesktop: true,

  /**
   * 读取运行时信息。
   * @returns {Promise<{appVersion: string, electronVersion: string, platform: string, arch: string, configDir: string, git: object}>}
   */
  getRuntimeInfo() {
    return ipcRenderer.invoke('git-lens:get-runtime-info');
  },

  /**
   * 读取已打开标签页当前访问的仓库路径列表（去重，保持标签顺序）。
   * 供全局自动刷新批量同步远端使用；URL 尚无 repo 参数的标签不计入。
   * @returns {Promise<string[]>} 仓库绝对路径列表
   */
  getOpenTabRepos() {
    return ipcRenderer.invoke('git-lens:get-open-tab-repos');
  },

  /**
   * 打开原生目录选择对话框。
   * @returns {Promise<string|null>} 选择的目录绝对路径；取消返回 null
   */
  chooseDirectory() {
    return ipcRenderer.invoke('git-lens:choose-directory');
  },

  /**
   * 订阅本地服务状态变化。
   * @param {(state: 'ready'|'restarting'|'crashed'|'stopped') => void} callback - 状态回调
   * @returns {() => void} 取消订阅函数
   */
  onServiceState(callback) {
    assertFunction(callback, 'onServiceState');
    // 先挂监听再请求订阅，保证不漏掉主进程立即回发的当前状态
    const listener = (_event, state) => {
      try {
        callback(state);
      } catch {
        // 页面回调异常不应影响 IPC 链路，也不暴露到主进程
      }
    };
    ipcRenderer.on('git-lens:service-state', listener);
    ipcRenderer.send('git-lens:subscribe-service-state');
    return () => {
      ipcRenderer.removeListener('git-lens:service-state', listener);
    };
  },

  /**
   * 经主进程校验后用系统浏览器打开外部链接。
   * @param {string} url - 仅允许 http/https
   * @returns {Promise<void>}
   */
  openExternal(url) {
    assertHttpUrl(url);
    return ipcRenderer.invoke('git-lens:open-external', url);
  },

  /**
   * 同步当前主题给原生标签条（feat/theme-switcher：标签条红绿灯底色随应用主题换肤）。
   * @param {{theme: string, mode?: 'dark'|'light', accent?: string}} theme - 主题载荷；
   *   theme 为预设 id 或 'custom'，custom 时附加明暗模式与 #rrggbb 强调色
   * @returns {void} 经 IPC 通知主进程缓存并转发给标签条
   */
  setTheme(theme) {
    if (!theme || typeof theme !== 'object' || typeof theme.theme !== 'string') {
      throw new TypeError('gitLens.setTheme 的参数必须是含 theme 字符串字段的对象');
    }
    ipcRenderer.send('git-lens-app:theme-changed', {
      theme: theme.theme,
      mode: theme.mode === 'light' ? 'light' : 'dark',
      accent: typeof theme.accent === 'string' ? theme.accent : null,
    });
  },

  /**
   * 广播全局自动刷新档位变更给其他标签页（档位是所有标签页共用的配置）。
   * @param {string} value - 档位 id（'off' 或频率档位）
   * @returns {void} 经主进程转发，不回发给发送方
   */
  broadcastAutoRefreshSetting(value) {
    if (typeof value !== 'string') {
      throw new TypeError('gitLens.broadcastAutoRefreshSetting 的参数必须是字符串');
    }
    ipcRenderer.send('git-lens-app:auto-refresh-setting-changed', value);
  },

  /**
   * 订阅其他标签页发来的全局自动刷新档位变更。
   * @param {(value: string) => void} callback - 档位回调
   * @returns {() => void} 取消订阅函数
   */
  onAutoRefreshSettingChanged(callback) {
    assertFunction(callback, 'onAutoRefreshSettingChanged');
    const listener = (_event, value) => {
      try {
        callback(value);
      } catch {
        // 页面回调异常不应影响 IPC 链路，也不暴露到主进程
      }
    };
    ipcRenderer.on('git-lens:auto-refresh-setting-changed', listener);
    return () => {
      ipcRenderer.removeListener('git-lens:auto-refresh-setting-changed', listener);
    };
  },

  /**
   * 订阅菜单 ⌘R 触发的软刷新（页面内静默全局刷新，非整页重载）。
   * @param {() => void} callback - 触发回调
   * @returns {() => void} 取消订阅函数
   */
  onTriggerSoftRefresh(callback) {
    assertFunction(callback, 'onTriggerSoftRefresh');
    const listener = () => {
      try {
        callback();
      } catch {
        // 页面回调异常不应影响 IPC 链路，也不暴露到主进程
      }
    };
    ipcRenderer.on('git-lens:trigger-soft-refresh', listener);
    return () => {
      ipcRenderer.removeListener('git-lens:trigger-soft-refresh', listener);
    };
  },
};

contextBridge.exposeInMainWorld('gitLens', Object.freeze(gitLens));
