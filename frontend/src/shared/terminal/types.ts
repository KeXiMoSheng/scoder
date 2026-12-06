/** 终端域：主进程推送给渲染进程的 PTY 事件 */

/** 终端会话输出事件：pty 产生增量文本时由主进程推送给渲染进程 */
export interface TerminalDataEvent {
  /** 会话 id（createTerminal 的返回值） */
  id: number
  /** 增量输出（可能包含 ANSI 转义序列） */
  data: string
}

/** 终端会话退出事件：shell 进程结束时推送 */
export interface TerminalExitEvent {
  /** 会话 id */
  id: number
  /** 进程退出码 */
  exitCode: number
  /**
   * 会话是被主动关闭的（AI 的 terminal_close 或面板里的关闭按钮），
   * 渲染进程据此直接移除页签，而不是保留一个显示退出码的死页签。
   */
  closed?: boolean
}

/** 终端会话实际启动的 shell：页签据此显示名称与版本 */
export interface TerminalShellInfo {
  /** 可执行文件名（pwsh / powershell / bash） */
  name: string
  /** 版本号（如 7.4.6）；没探测到时为 null，页签只显示名称 */
  version: string | null
}

/** createTerminal 的回执：会话 id 与实际启动的 shell */
export interface TerminalCreateResult {
  id: number
  shell: TerminalShellInfo
}

/** 终端会话的归属：用户自己新建的，还是 AI 工具打开的 */
export type TerminalOwner = 'user' | 'ai'

/**
 * 主进程主动打开的终端会话（AI 常驻终端）。
 * 渲染进程收到后把它挂到命令行面板里，让用户能看到并接管 AI 正在操作的那个 shell。
 */
export interface TerminalOpenedEvent {
  /** 会话 id（与 createTerminal 的返回值同一套编号） */
  id: number
  /** 启动目录（绝对路径） */
  cwd: string
  /** 实际启动的 shell */
  shell: TerminalShellInfo
  /** 打开者：AI 工具打开的会话会带 'ai'，页签据此标注 */
  owner: TerminalOwner
}
