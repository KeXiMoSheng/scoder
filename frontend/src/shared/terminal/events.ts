/** 终端通道：create/write/resize/dispose 由渲染进程发起，data/exit 由主进程推送 */
export const TERMINAL_CHANNELS = {
  create: 'terminal:create',
  write: 'terminal:write',
  resize: 'terminal:resize',
  dispose: 'terminal:dispose',
  /** 主进程 → 渲染进程：PTY 增量输出 */
  data: 'terminal:data',
  /** 主进程 → 渲染进程：PTY 进程退出 */
  exit: 'terminal:exit',
  /** 渲染进程启动时拉取本窗口仍然存活的终端（界面重载后重新挂页签） */
  list: 'terminal:list',
  /**
   * 主进程 → 渲染进程：AI 工具打开了一个常驻终端。
   * 渲染进程据此在命令行面板里挂一个页签，用户可随时查看与接管。
   */
  opened: 'terminal:opened'
} as const
