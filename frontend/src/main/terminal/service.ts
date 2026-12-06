/**
 * 常驻终端服务：pty 会话的创建、输出缓存、命令执行与退出回收。
 *
 * 与旧实现（直接写在 main/index.ts 里）的区别：
 * - 会话由主进程集中管理，AI 工具和渲染进程共用同一张表，面板里的终端就是 AI 操作的那个；
 * - 每个会话保留一段输出缓冲，AI 用 terminal_read 读取“上次读取之后”的新输出；
 * - AI 终端的 shell 在提示符前输出不可见的完成标记，命令结束即可感知，
 *   终端里不会出现任何标记文本，等待本身也不设超时。
 *
 * 本文件不直接依赖 Electron：窗口事件通过注入的 notify 回调发出，
 * shell 选择与版本探测由 main 侧配置，方便在纯 Node 环境里做冒烟测试。
 */

import { homedir } from 'os'
import { sep } from 'path'
import * as pty from 'node-pty'
import type {
  TerminalCreateResult,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalOpenedEvent,
  TerminalOwner,
  TerminalShellInfo
} from '../../shared/terminal/types'
import { TERMINAL_CHANNELS } from '../../shared/terminal/events'
import {
  appendCapped,
  cleanCommandOutput,
  cleanTerminalText,
  findPromptMarker,
  tailText
} from './output'

/** 单个会话保留的输出上限（字符）：只给 AI 读最近一段，面板本身走实时事件 */
const MAX_BUFFER_CHARS = 500_000
/** 单条命令保留的原始输出上限：避免死循环命令把内存吃光 */
const MAX_RUN_CHARS = 1_000_000
/** 回灌给模型的单次输出上限：与 bash 工具一致，只保留末尾 */
const MAX_RESULT_CHARS = 20_000
/** 后台命令返回前先观察一小段输出，能尽早暴露启动失败；不是命令超时 */
const BACKGROUND_PEEK_MS = 400
/** Ctrl+C 之后给 shell 一点时间执行完成标记，再主动结算 */
const INTERRUPT_SETTLE_MS = 1_500
/** 等待 shell 回到提示符的上限：只用于终端启动与中断兜底，不是命令运行超时 */
const READY_TIMEOUT_MS = 10_000
/** 等待提示符的轮询间隔 */
const READY_POLL_MS = 25
/** 完成标记可能被 pty 拆开，只保留末尾一小段用于匹配 */
const MARKER_TAIL_CHARS = 1_024
/** 换行符：Windows 的 pty 用 CR 模拟回车，POSIX 用 LF */
const EOL = process.platform === 'win32' ? '\r' : '\n'

/** 启动终端的可执行文件与参数 */
export interface ShellLaunch {
  file: string
  args: string[]
  /** 只覆盖需要的环境变量；其余继承主进程 */
  env?: NodeJS.ProcessEnv
}

/** 主进程侧向渲染进程推送终端事件的出口 */
export type TerminalNotifier = (windowId: number, channel: string, payload: unknown) => void

/** 终端服务的外部依赖：main 在启动时注入；测试里可以换成假实现 */
export interface TerminalServiceConfig {
  /** 按终端归属选择 shell（AI 终端需要注入完成标记） */
  spawnShell: (owner: TerminalOwner) => ShellLaunch
  /** 探测 shell 名称与版本（只影响页签文案） */
  describeShell: (file: string) => Promise<TerminalShellInfo>
  /** 把事件发给指定窗口；窗口已销毁时由实现方忽略 */
  notify: TerminalNotifier
}

/** 打开终端的参数 */
export interface OpenTerminalOptions {
  cwd: string
  cols?: number
  rows?: number
  owner: TerminalOwner
  /** 用户终端由发起调用的窗口提供；AI 终端缺省用 bindWindow 绑定的窗口 */
  windowId?: number
  /** AI 终端所属的对话：同一对话缺省复用自己的终端，互不抢输出 */
  chatId?: string
}

/** 会话对外的只读信息 */
export interface TerminalSessionInfo {
  id: number
  owner: TerminalOwner
  cwd: string
  shell: TerminalShellInfo
  /** AI 终端所属的对话；用户终端为 null */
  chatId: string | null
  /** 是否还有命令在跑（AI 用 terminal_run 启动且尚未结束） */
  running: boolean
  /** shell 是否已回到提示符（可以安全执行下一条命令） */
  ready: boolean
  /** 最近一条命令的退出码；尚未执行过为 null */
  exitCode: number | null
  /** 进程是否已退出 */
  exited: boolean
  createdAt: number
  lastUsedAt: number
}

/** 一次命令执行的结果 */
export interface TerminalRunResult {
  /** 清洗后的输出（去掉 ANSI、回显与完成标记） */
  output: string
  /** 退出码；命令仍在运行时为 null */
  exitCode: number | null
  /** 命令是否仍在运行（后台启动的服务为 true） */
  running: boolean
  /** 输出被截断过（只保留末尾） */
  truncated: boolean
}

/** 读取输出的结果 */
export interface TerminalReadResult {
  output: string
  running: boolean
  /** 终端是否已回到提示符；false 表示上一条命令可能仍占着终端 */
  ready: boolean
  exitCode: number | null
  truncated: boolean
}

/** 一次命令的等待状态 */
interface RunState {
  /** 命令原文（已归一化，用于去掉回显） */
  command: string
  /** 后台命令：先返回控制权，结束标记到达时再自动结算 */
  background: boolean
  /** 是否继续把新输出收进 raw（后台命令观察完启动输出后就不必再攒） */
  capture: boolean
  raw: string
  truncated: boolean
  settled: boolean
  resolve: (result: TerminalRunResult) => void
  reject: (error: unknown) => void
  /** Ctrl+C 后等待完成标记的计时器 */
  interruptTimer?: ReturnType<typeof setTimeout>
}

/** 终端会话的内部状态 */
interface TerminalSession {
  id: number
  process: pty.IPty
  windowId: number
  cwd: string
  shell: TerminalShellInfo
  owner: TerminalOwner
  chatId: string | null
  createdAt: number
  lastUsedAt: number
  /** 输出环形缓冲：只保留末尾 MAX_BUFFER_CHARS 个字符 */
  output: string
  /** 缓冲区里第一个字符的绝对偏移：字符被丢弃后递增 */
  outputBase: number
  /** AI 下一次 terminal_read 的绝对读取位置 */
  cursor: number
  /** shell 是否已经回到提示符（可以安全写入下一条命令） */
  ready: boolean
  /** 最近一段原始输出：用于匹配可能被拆开的提示符标记 */
  markerTail: string
  /** 是否已经用一次空回车尝试唤醒提示符（只用于兜底） */
  readyNudged: boolean
  run: RunState | null
  exitCode: number | null
  exited: boolean
}

/**
 * 常驻终端管理器（单例）。
 * 所有方法都按会话 id 操作，不做工作区校验——路径边界由 AI 工具的 fs.resolve 保证。
 */
export class TerminalService {
  private readonly sessions = new Map<number, TerminalSession>()
  private readonly waiters = new Set<() => void>()
  private nextId = 1
  private config: TerminalServiceConfig | null = null
  /** AI 终端默认挂到的窗口：main 在创建窗口时绑定 */
  private defaultWindowId: number | null = null

  /** 注入依赖；main 与冒烟测试都在使用前调用一次 */
  configure(config: TerminalServiceConfig): void {
    this.config = config
  }

  /** 绑定 AI 终端默认归属的窗口（主窗口） */
  bindWindow(windowId: number): void {
    this.defaultWindowId = windowId
  }

  /**
   * 创建一个终端会话。
   * 用户终端由渲染进程发起，AI 终端由工具发起；
   * AI 终端会在 shell 版本探测完成后向窗口推送 opened 事件，面板据此挂页签。
   */
  async create(options: OpenTerminalOptions): Promise<TerminalCreateResult> {
    const config = this.requireConfig()
    const windowId = options.windowId ?? this.defaultWindowId
    if (windowId === null) {
      throw new Error('终端服务尚未绑定窗口')
    }
    const launch = config.spawnShell(options.owner)
    const { file, args } = launch
    const proc = pty.spawn(file, args, {
      name: 'xterm-256color',
      cols: Math.max(1, Math.floor(options.cols ?? 80)),
      rows: Math.max(1, Math.floor(options.rows ?? 24)),
      cwd: options.cwd || homedir(),
      env: { ...process.env, ...(launch.env ?? {}) }
    })
    const now = Date.now()
    const session: TerminalSession = {
      id: this.nextId,
      process: proc,
      windowId,
      cwd: options.cwd || homedir(),
      shell: { name: file.split(/[\\/]/).pop() ?? file, version: null },
      owner: options.owner,
      chatId: options.chatId ?? null,
      createdAt: now,
      lastUsedAt: now,
      output: '',
      outputBase: 0,
      cursor: 0,
      // 用户终端没有 agent 提示符标记，不参与“等待就绪”的判断
      ready: options.owner !== 'ai',
      markerTail: '',
      readyNudged: false,
      run: null,
      exitCode: null,
      exited: false
    }
    this.nextId += 1
    this.sessions.set(session.id, session)
    proc.onData((data) => this.handleData(session, data))
    proc.onExit(({ exitCode }) => this.handleExit(session, exitCode))
    // 版本探测放在 spawn 之后：终端先起来，页签文字随后补上
    session.shell = await config.describeShell(file)
    if (session.owner === 'ai') {
      const payload: TerminalOpenedEvent = {
        id: session.id,
        cwd: session.cwd,
        shell: session.shell,
        owner: session.owner
      }
      this.notify(windowId, TERMINAL_CHANNELS.opened, payload)
    }
    return { id: session.id, shell: session.shell }
  }

  /** 写入用户输入（渲染进程的键盘事件）；会话不存在时静默忽略 */
  write(id: number, data: string): void {
    const session = this.sessions.get(id)
    if (!session) {
      return
    }
    // 用户在面板里按 Ctrl+C 与 AI 调 terminal_interrupt 等价：
    // 交互式 bash 被中断后会丢弃输入缓冲里剩余的完成标记，必须在这里主动结算
    if (data.includes('\u0003')) {
      this.scheduleInterruptSettle(session)
    }
    // 用户在 AI 终端里提交了一条命令：在下一个提示符到达前不要写入别的命令
    if (
      session.owner === 'ai' &&
      (data.includes('\r') || data.includes('\n')) &&
      session.run === null
    ) {
      session.ready = false
    }
    if (!session.exited) {
      session.process.write(data)
    }
  }

  /** 调整 pty 尺寸（面板布局变化） */
  resize(id: number, cols: number, rows: number): void {
    const session = this.sessions.get(id)
    if (!session || session.exited || cols < 1 || rows < 1) {
      return
    }
    session.process.resize(Math.floor(cols), Math.floor(rows))
  }

  /** 关闭会话：结束 shell，并让仍在等待的命令立刻失败 */
  dispose(id: number): void {
    const session = this.sessions.get(id)
    if (!session) {
      return
    }
    const wasExited = session.exited
    this.sessions.delete(id)
    // 先标记已退出并自己发 closed 事件：pty 的 onExit 随后到达时不再重复通知
    session.exited = true
    this.failRun(session, new Error(`终端 #${id} 已关闭`))
    this.notify(session.windowId, TERMINAL_CHANNELS.exit, {
      id: session.id,
      exitCode: session.exitCode ?? 0,
      closed: true
    } satisfies TerminalExitEvent)
    if (!wasExited) {
      session.process.kill()
    }
  }

  /** 回收某个窗口创建的全部会话（窗口销毁或应用退出） */
  disposeWindow(windowId: number): void {
    for (const [id, session] of this.sessions) {
      if (session.windowId === windowId) {
        this.dispose(id)
      }
    }
  }

  /** 关闭全部会话（应用退出） */
  disposeAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.dispose(id)
    }
  }

  /** 会话信息；不存在时为 null */
  info(id: number): TerminalSessionInfo | null {
    const session = this.sessions.get(id)
    return session ? toInfo(session) : null
  }

  /** 全部会话（按创建顺序） */
  list(): TerminalSessionInfo[] {
    return [...this.sessions.values()].map(toInfo)
  }

  /** 某个窗口仍然存活的会话（界面重载后据此恢复页签） */
  listForWindow(windowId: number): TerminalOpenedEvent[] {
    return [...this.sessions.values()]
      .filter((session) => session.windowId === windowId && !session.exited)
      .map((session) => ({
        id: session.id,
        cwd: session.cwd,
        shell: session.shell,
        owner: session.owner
      }))
  }

  /**
   * 取最近使用的 AI 终端（限定在当前工作区与当前对话），供 AI 工具缺省复用。
   * 两个对话各用自己的终端，避免一边读走另一边正在等的输出。
   */
  latestAiTerminal(cwd: string, chatId?: string): TerminalSessionInfo | null {
    const root = cwd.endsWith(sep) ? cwd : `${cwd}${sep}`
    const candidates = [...this.sessions.values()].filter(
      (session) =>
        session.owner === 'ai' &&
        !session.exited &&
        (chatId === undefined || session.chatId === chatId) &&
        (session.cwd === cwd || session.cwd.startsWith(root))
    )
    if (candidates.length === 0) {
      return null
    }
    candidates.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    return toInfo(candidates[0])
  }

  /**
   * 在终端里执行一条命令。
   *
   * 命令按用户输入的样子回显；完成信号来自 shell 提示符前注入的不可见标记，
   * 标记出现即命令结束，等待本身没有超时。background 为 true 时只观察一小段输出就返回，
   * 标记稍后到达时会自动把会话改成已结束，terminal_read 能看到最终退出码。
   * 用户中止本次工具调用时，命令会收到 Ctrl+C 并立刻返回中止。
   * @param id 终端会话 id
   * @param command 命令原文（交互式 shell 语法）
   * @param options background 与中止信号
   */
  async runCommand(
    id: number,
    command: string,
    options: { background: boolean; signal: AbortSignal }
  ): Promise<TerminalRunResult> {
    const session = this.requireSession(id)
    if (session.owner !== 'ai') {
      throw new Error(`终端 #${id} 是用户打开的，AI 只能在自己的终端里执行命令`)
    }
    if (session.exited) {
      throw new Error(`终端 #${id} 的进程已经退出`)
    }
    if (session.run) {
      throw new Error(
        `终端 #${id} 正在执行上一条命令，先 terminal_read 读取结果，或 terminal_interrupt 停止它`
      )
    }
    // 终端刚起来、或上一条被中断的命令还没回到提示符时，不能往里写命令
    await this.waitUntilReady(session, options.signal)
    if (options.signal.aborted) {
      throw abortReason(options.signal)
    }
    const normalized = command.replace(/\r\n/g, '\n').replace(/\n+$/, '')
    // Windows 的 PowerShell 控制台用 CR 表示回车；命令正文里的 LF 必须换掉
    const body = process.platform === 'win32' ? normalized.replace(/\n/g, EOL) : normalized
    // 多行命令包进复合命令：交互式 shell 每执行完一行就会打印一次提示符，
    // 逐行发送会得到多个完成标记，无法判断整段命令何时结束。包起来后只有末尾一个标记。
    // 单行命令（绝大多数）保持原样，终端里不会多出任何包装噪音。
    const wire =
      normalized.includes('\n') && process.platform === 'win32'
        ? `& {${EOL}${body}${EOL}}`
        : normalized.includes('\n')
          ? `{${EOL}${body}${EOL}}`
          : body
    let run!: RunState
    const completion = new Promise<TerminalRunResult>((resolve, reject) => {
      run = {
        command: normalized,
        background: options.background,
        capture: true,
        raw: '',
        truncated: false,
        settled: false,
        resolve,
        reject
      }
    })
    session.run = run
    session.ready = false
    // 清掉空闲时留下的提示符标记，避免它被误认为本次命令的结束信号
    session.markerTail = ''
    session.lastUsedAt = Date.now()
    this.writeRaw(session, `${wire}${EOL}`)

    if (options.background) {
      // 先观察一小段输出（能尽早暴露启动失败），然后交还控制权；
      // 结束标记稍后到达时会自动结算，terminal_read 能看到退出码
      const outcome = await this.peek(completion, options.signal)
      if (outcome.kind === 'aborted') {
        throw abortReason(options.signal)
      }
      if (outcome.kind === 'done') {
        session.cursor = this.outputEnd(session)
        return outcome.result
      }
      if (run.settled) {
        const result = await completion
        session.cursor = this.outputEnd(session)
        return result
      }
      const cleaned = cleanCommandOutput(run.raw, normalized)
      const capped = tailText(cleaned, MAX_RESULT_CHARS)
      // 启动输出已经交给模型：后面走 terminal_read，不再复制每一块日志
      run.capture = false
      session.cursor = this.outputEnd(session)
      return {
        output: capped.text,
        exitCode: null,
        running: true,
        truncated: run.truncated || capped.truncated
      }
    }

    const onAbort = (): void => {
      if (run.settled) {
        return
      }
      // 与 bash 工具一致：用户按下停止时命令不能继续占用终端
      this.writeRaw(session, '\u0003')
      this.failRun(session, abortReason(options.signal))
    }
    options.signal.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await completion
      session.cursor = this.outputEnd(session)
      return result
    } finally {
      options.signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * 读取“上次读取之后”的新输出。
   * waitMs 大于 0 时最多等这么久，让 AI 能等 dev server 的启动日志；
   * 没有新输出时返回空串而不是旧内容，避免重复回灌。
   */
  async readOutput(
    id: number,
    options: { waitMs: number; signal: AbortSignal }
  ): Promise<TerminalReadResult> {
    const session = this.requireSession(id)
    if (options.waitMs > 0 && !this.hasUnread(session) && !session.exited) {
      await this.waitForActivity(options.waitMs, options.signal)
    }
    const from = Math.max(session.cursor, session.outputBase)
    const raw = session.output.slice(from - session.outputBase)
    session.cursor = this.outputEnd(session)
    const cleaned = cleanTerminalText(raw)
    const capped = tailText(cleaned, MAX_RESULT_CHARS)
    return {
      output: capped.text,
      running: session.run !== null,
      ready: session.ready,
      exitCode: session.exitCode,
      truncated: capped.truncated
    }
  }

  /** 向终端发送输入（交互式程序、REPL）；submit 为 true 时补一个回车 */
  sendInput(id: number, input: string, submit: boolean): void {
    const session = this.requireSession(id)
    if (session.owner !== 'ai') {
      throw new Error(`终端 #${id} 是用户打开的，AI 不能往里输入`)
    }
    session.lastUsedAt = Date.now()
    // 用输入模拟 Ctrl+C 时与 terminal_interrupt 同样结算，避免对话一直以为命令在跑
    if (input.includes('\u0003')) {
      this.scheduleInterruptSettle(session)
    }
    this.writeRaw(session, submit ? `${input}\r` : input)
  }

  /**
   * 发送 Ctrl+C（停止当前命令或交互式程序）。
   * 先等完成标记或一小段兜底时间，返回时结果为“仍在运行”即表示程序没有退出。
   */
  async interrupt(id: number): Promise<{ running: boolean; ready: boolean; background: boolean }> {
    const session = this.requireSession(id)
    if (session.owner !== 'ai') {
      throw new Error(`终端 #${id} 是用户打开的，AI 不能中断它`)
    }
    session.lastUsedAt = Date.now()
    this.writeRaw(session, '\u0003')
    this.scheduleInterruptSettle(session)
    const run = session.run
    if (!run) {
      return { running: false, ready: session.ready, background: false }
    }
    // 提示符标记到了就按真实退出码结算；REPL 不回到提示符则等兜底
    const deadline = Date.now() + INTERRUPT_SETTLE_MS + 200
    while (session.run !== null && !run.settled && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return { running: session.run !== null, ready: session.ready, background: run.background }
  }

  private handleData(session: TerminalSession, data: string): void {
    const appended = appendCapped(session.output, data, MAX_BUFFER_CHARS)
    if (appended.truncated) {
      session.outputBase += session.output.length + data.length - appended.text.length
    }
    session.output = appended.text
    // 完成标记可能被 pty 拆成两块：只保留尾巴，拼起来再找
    session.markerTail = (session.markerTail + data).slice(-MARKER_TAIL_CHARS)
    const marker = findPromptMarker(session.markerTail)
    const run = session.run
    if (run) {
      if (run.capture) {
        const runAppended = appendCapped(run.raw, data, MAX_RUN_CHARS)
        run.raw = runAppended.text
        run.truncated = run.truncated || runAppended.truncated
      }
      if (marker !== null) {
        this.settleRun(session, run, marker.exitCode)
      }
    } else if (marker !== null) {
      // shell 已回到提示符：可以安全写入下一条命令
      session.ready = true
    }
    this.notify(session.windowId, TERMINAL_CHANNELS.data, {
      id: session.id,
      data
    } satisfies TerminalDataEvent)
    this.wakeWaiters()
  }

  /** 提示符标记到达：结算这次命令 */
  private settleRun(session: TerminalSession, run: RunState, exitCode: number): void {
    if (run.settled) {
      return
    }
    clearRunTimers(run)
    run.settled = true
    session.run = null
    session.exitCode = exitCode
    session.ready = true
    session.lastUsedAt = Date.now()
    const output = run.capture ? cleanCommandOutput(run.raw, run.command) : ''
    const capped = tailText(output, MAX_RESULT_CHARS)
    run.resolve({
      output: capped.text,
      exitCode,
      running: false,
      truncated: run.truncated || capped.truncated
    })
    this.wakeWaiters()
  }

  /** shell 进程退出：会话留在表里供读取最终输出，等待中的命令得到结论 */
  private handleExit(session: TerminalSession, exitCode: number): void {
    if (session.exited) {
      return
    }
    session.exited = true
    session.exitCode = exitCode
    session.ready = false
    const run = session.run
    session.run = null
    if (run && !run.settled) {
      clearRunTimers(run)
      run.settled = true
      const output = run.capture ? cleanCommandOutput(run.raw, run.command) : ''
      const capped = tailText(output, MAX_RESULT_CHARS)
      run.resolve({
        output: capped.text,
        exitCode,
        running: false,
        truncated: run.truncated || capped.truncated
      })
    }
    this.notify(session.windowId, TERMINAL_CHANNELS.exit, {
      id: session.id,
      exitCode
    } satisfies TerminalExitEvent)
    this.wakeWaiters()
  }

  /** 让一次等待中的命令立即失败（用户中止、关闭终端） */
  private failRun(session: TerminalSession, error: unknown): void {
    const run = session.run
    if (!run || run.settled) {
      return
    }
    clearRunTimers(run)
    run.settled = true
    session.run = null
    // 命令被 Ctrl+C 打断后 shell 还没回到提示符：下一条命令必须等标记
    session.ready = false
    run.reject(error)
    this.wakeWaiters()
  }

  /**
   * Ctrl+C 之后先给 shell 一点时间：正常命令会打印提示符标记，由 settleRun 用真实退出码
   * 结算；REPL / TUI 这类忽略 SIGINT 或把 ^C 当作按键的程序不会打印标记，
   * 等不到时再按中断处理（130），避免误报“已经停止”后把下一条命令打进还在运行的程序。
   */
  private scheduleInterruptSettle(session: TerminalSession): void {
    const run = session.run
    if (!run || run.settled || run.interruptTimer !== undefined) {
      return
    }
    run.interruptTimer = setTimeout(() => {
      run.interruptTimer = undefined
      if (!run.settled) {
        this.settleInterrupted(session)
      }
    }, INTERRUPT_SETTLE_MS)
  }

  /**
   * Ctrl+C 之后主动结算当前命令。
   * 程序没有回到提示符（REPL、TUI 或忽略中断）时，下次写入必须继续等提示符标记；
   * 这里只把运行状态标成已中断，不把 ready 置真。
   * 退出码按 shell 惯例记为 130（SIGINT）。
   */
  private settleInterrupted(session: TerminalSession): void {
    const run = session.run
    if (!run || run.settled) {
      return
    }
    clearRunTimers(run)
    run.settled = true
    session.run = null
    session.exitCode = 130
    const output = run.capture ? cleanCommandOutput(run.raw, run.command) : ''
    const cleaned = output
    const capped = tailText(cleaned, MAX_RESULT_CHARS)
    run.resolve({
      output: capped.text,
      exitCode: 130,
      running: false,
      truncated: run.truncated || capped.truncated
    })
    this.wakeWaiters()
  }

  /** 原始写入：pty 已退出时忽略 */
  private writeRaw(session: TerminalSession, data: string): void {
    if (session.exited) {
      return
    }
    session.process.write(data)
  }

  private hasUnread(session: TerminalSession): boolean {
    return this.outputEnd(session) > Math.max(session.cursor, session.outputBase)
  }

  private outputEnd(session: TerminalSession): number {
    return session.outputBase + session.output.length
  }

  /** 后台命令探针：先等到结束、超时或中止三者之一 */
  private async peek(
    completion: Promise<TerminalRunResult>,
    signal: AbortSignal
  ): Promise<
    { kind: 'done'; result: TerminalRunResult } | { kind: 'pending' } | { kind: 'aborted' }
  > {
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
      const done = completion.then((result) => ({ kind: 'done' as const, result }))
      const pending = new Promise<{ kind: 'pending' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'pending' }), BACKGROUND_PEEK_MS)
      })
      const aborted = new Promise<{ kind: 'aborted' }>((resolve) => {
        onAbort = () => resolve({ kind: 'aborted' })
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      })
      return await Promise.race([done, pending, aborted])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * 等 shell 回到提示符。
   * 新终端启动（提示符标记尚未到达）或被中断的命令没有退出时，先不要写入新命令。
   * 这里只约束“终端是否就绪”，不是命令运行超时。
   */
  private async waitUntilReady(session: TerminalSession, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS
    const nudgeAt = Date.now() + 1_000
    while (!session.ready) {
      // 极少数情况下终端的首个提示符标记在监听器挂上之前就发出去了：
      // 敲一次空回车，让 shell 重新打印提示符与标记。
      if (!session.readyNudged && Date.now() >= nudgeAt && session.run === null) {
        session.readyNudged = true
        this.writeRaw(session, EOL)
      }
      if (signal.aborted) {
        throw abortReason(signal)
      }
      if (session.exited) {
        throw new Error(`终端 #${session.id} 的进程已经退出`)
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `终端 #${session.id} 还没有回到提示符（上一条命令可能仍在运行）；稍后再试，或用 terminal_interrupt / terminal_close 处理`
        )
      }
      await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS))
    }
  }

  /** 等下一块输出、超时或中止 */
  private waitForActivity(waitMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(abortReason(signal))
    }
    return new Promise<void>((resolve, reject) => {
      let done = false
      const finish = (settle: () => void): void => {
        if (done) {
          return
        }
        done = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        this.waiters.delete(waiter)
        settle()
      }
      const timer = setTimeout(() => finish(resolve), waitMs)
      const onAbort = (): void => finish(() => reject(abortReason(signal)))
      const waiter = (): void => finish(resolve)
      this.waiters.add(waiter)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private wakeWaiters(): void {
    for (const waiter of [...this.waiters]) {
      waiter()
    }
  }

  private notify(windowId: number, channel: string, payload: unknown): void {
    try {
      this.config?.notify(windowId, channel, payload)
    } catch {
      // 窗口在发送瞬间被销毁：终端继续跑，事件丢掉即可
    }
  }

  private requireConfig(): TerminalServiceConfig {
    if (!this.config) {
      throw new Error('终端服务未初始化')
    }
    return this.config
  }

  private requireSession(id: number): TerminalSession {
    const session = this.sessions.get(id)
    if (!session) {
      throw new Error(`终端 #${id} 不存在或已关闭`)
    }
    return session
  }
}

/** 会话状态快照 */
function toInfo(session: TerminalSession): TerminalSessionInfo {
  return {
    id: session.id,
    owner: session.owner,
    cwd: session.cwd,
    shell: session.shell,
    chatId: session.chatId,
    running: session.run !== null,
    ready: session.ready,
    exitCode: session.exitCode,
    exited: session.exited,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt
  }
}

/** 中止原因：优先复用 signal 自带的原因 */
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('用户中止了这一轮对话')
}

/** 清掉一次命令的兜底计时器：任何结算路径都要调用，避免计时器泄漏 */
function clearRunTimers(run: RunState): void {
  if (run.interruptTimer !== undefined) {
    clearTimeout(run.interruptTimer)
    run.interruptTimer = undefined
  }
}

/** 全局单例：IPC 处理器与 AI 工具共用 */
export const terminalService = new TerminalService()
