import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { X } from 'lucide-react'
import '@xterm/xterm/css/xterm.css'
import type { TerminalOpenedEvent, TerminalShellInfo } from '@shared/terminal/types'
import { extractErrorMessage } from '../../lib/errorMessage'
import type { TerminalPanelHandle, TerminalPanelProps } from './types'

/** 用应用主题的 CSS 变量构造 xterm 配色，与面板背景/前景保持一致 */
function buildTerminalTheme(): ITheme {
  const styles = getComputedStyle(document.documentElement)
  const cssVar = (name: string): string => styles.getPropertyValue(name).trim()
  return {
    background: cssVar('--bg'),
    foreground: cssVar('--text'),
    cursor: cssVar('--text'),
    selectionBackground: cssVar('--selection')
  }
}

/** ESC 控制符：用字符码构造，避免正则字面量里的控制字符触发 no-control-regex */
const ESC = String.fromCharCode(27)

/**
 * 匹配 CSI 的 SGR 序列（颜色与字体样式，如 ESC[31m、ESC[1;32m）
 * 终端面板不展示彩色输出，统一剥离后再交给 xterm
 */
const SGR_SEQUENCE = new RegExp(`${ESC}\\[[0-9;]*m`, 'g')
/** 匹配结尾被截断的 CSI 序列：pty 输出可能把一条转义序列拆到多个数据块 */
const TRUNCATED_CSI = new RegExp(`${ESC}(?:\\[[0-9;?]*)?$`)

/**
 * 创建无色输出过滤器：去掉 SGR 着色序列，仅保留光标移动、清屏等控制序列。
 * 末尾不完整的序列先缓冲，与下一个数据块拼接后再处理，避免出现乱码
 */
function createColorStripper(): (chunk: string) => string {
  let pending = ''
  return (chunk) => {
    let data = pending + chunk
    pending = ''
    const truncated = TRUNCATED_CSI.exec(data)
    if (truncated) {
      pending = truncated[0]
      data = data.slice(0, truncated.index)
    }
    return data.replace(SGR_SEQUENCE, '')
  }
}

/** 按运行平台返回终端标签名：Windows 用 powershell，其余（Linux/macOS）用 bash */
function resolveTerminalTitle(): string {
  return window.electron.process.platform === 'win32' ? 'powershell' : 'bash'
}

/**
 * 回执后的页签标题：PowerShell 显示成 ps + 版本号（如 ps7.4.6），其它 shell 用名称。
 * PowerShell 5.1 的版本号很长（5.1.19041.4291），只取前三段。
 */
function terminalTitle(shell: TerminalShellInfo): string {
  if (shell.version === null || (shell.name !== 'pwsh' && shell.name !== 'powershell')) {
    return shell.name
  }
  return `ps${shell.version.split('.').slice(0, 3).join('.')}`
}

/** 单个终端会话：一个 xterm 实例 + 其 pty 进程（pty id 在创建回执后就位） */
interface TerminalSessionView {
  /** 前端本地 id（React 标签 key，与 pty id 无关） */
  uid: number
  /** xterm 实例及其容器（隐藏时 display:none，会话保持存活） */
  term: Terminal
  fitAddon: FitAddon
  container: HTMLDivElement
  /** pty 会话 id；创建回执前为 null，进程退出后保留（用于识别 AI 的关闭事件） */
  ptyId: number | null
  /** 进程是否已经退出：退出后保留 ptyId 以便识别 AI 的关闭事件，但不再写入/缩放 */
  dead: boolean
  /** 剥离 SGR 着色的输出过滤器（跨数据块的截断序列在其中缓冲） */
  stripColors: (chunk: string) => string
}

/** 标签栏渲染所需的轻量元数据（xterm 实例无法放入 state，保存在 ref 中） */
interface TerminalTab {
  uid: number
  title: string
}

/** 右键菜单：坐标、目标会话与打开时捕获的选中文本 */
interface TerminalMenu {
  x: number
  y: number
  uid: number
  selection: string
}

/** 仅显示激活会话的容器（其余会话隐藏但保持挂载，进程继续运行） */
function showActiveContainer(sessions: TerminalSessionView[], activeUid: number): void {
  for (const session of sessions) {
    session.container.style.display = session.uid === activeUid ? '' : 'none'
  }
}

/** 同步全部会话的 xterm 配色 */
function applyTerminalTheme(sessions: TerminalSessionView[], theme: ITheme): void {
  for (const session of sessions) {
    session.term.options.theme = theme
  }
}

/**
 * 底部命令行面板：支持多个终端会话（VS Code 风格标签页）。
 * 每个标签对应一个独立的 xterm + pty 会话，切换标签只切换显示；
 * 首次展开惰性创建首个会话，关闭最后一个标签时收起面板（下次展开再创建）
 */
const TerminalPanel = forwardRef<TerminalPanelHandle, TerminalPanelProps>(function TerminalPanel(
  { visible, height, cwd, themeId, onRequestHide },
  ref
): React.JSX.Element {
  const bodyRef = useRef<HTMLDivElement | null>(null)
  // 全部会话（含各自 xterm 实例），事件分发与命令式操作都读它
  const sessionsRef = useRef<TerminalSessionView[]>([])
  const [tabs, setTabs] = useState<TerminalTab[]>([])
  // 激活会话的 uid；渲染态与 ref 双份：事件回调和命令式逻辑需要即时读最新值
  const [activeUid, setActiveUid] = useState<number | null>(null)
  const [menu, setMenu] = useState<TerminalMenu | null>(null)
  const activeUidRef = useRef<number | null>(null)
  const nextUidRef = useRef(1)
  // 会话创建是异步的：pty id 回执前收到的输出/退出先按 pty id 缓存，待认领后回放
  const pendingDataByPtyIdRef = useRef(new Map<number, string[]>())
  const pendingExitByPtyIdRef = useRef(new Map<number, { exitCode: number; closed: boolean }>())
  // 已经关闭的 pty id：关闭后迟到的输出直接丢弃，不再进 pending 缓存
  const closedPtyIdsRef = useRef(new Set<number>())
  // 合并同一帧内的多次适配请求（拖拽面板时 ResizeObserver 会高频触发）
  const fitFrameRef = useRef<number | null>(null)
  // 新建会话时用 ref 取最新的启动目录，避免回调闭包读到旧值
  const cwdRef = useRef(cwd)
  // 面板可见状态与“不要抢焦点”标记：
  // AI 打开终端时会自动展开面板，但用户可能正在输入框里打字，不能把焦点抢到终端里
  const visibleRef = useRef(visible)
  const suppressFocusRef = useRef(false)

  useEffect(() => {
    cwdRef.current = cwd
  }, [cwd])

  useEffect(() => {
    visibleRef.current = visible
    if (!visible) {
      // 面板收起时不要留下浮在外面的右键菜单
      setMenu(null)
    }
  }, [visible])

  /** 按容器当前尺寸适配指定会话，尺寸有变化时同步其 pty 的列数/行数 */
  const fitSession = useCallback((session: TerminalSessionView): void => {
    // 容器未布局（面板收起为 display:none 时尺寸为 0）时跳过：
    // 此时 FitAddon 会因内部 Math.max(2/1, …) 提出 2×1 的极小尺寸，
    // 触发 pty 收缩 → bash 重绘提示符，反复收起/展开会累积多余提示行。
    // 保持 pty 上一次的真实尺寸，展开时由 ResizeObserver 再重新适配
    if (session.container.clientWidth === 0 || session.container.clientHeight === 0) {
      return
    }
    const previousCols = session.term.cols
    const previousRows = session.term.rows
    session.fitAddon.fit()
    if (
      (session.term.cols !== previousCols || session.term.rows !== previousRows) &&
      session.ptyId !== null &&
      !session.dead
    ) {
      window.api.resizeTerminal(session.ptyId, session.term.cols, session.term.rows)
    }
  }, [])

  const fitActiveSession = useCallback((): void => {
    const session = sessionsRef.current.find((item) => item.uid === activeUidRef.current)
    if (session) {
      fitSession(session)
    }
  }, [fitSession])

  const scheduleFit = useCallback((): void => {
    if (fitFrameRef.current !== null) {
      return
    }
    fitFrameRef.current = requestAnimationFrame(() => {
      fitFrameRef.current = null
      fitActiveSession()
    })
  }, [fitActiveSession])

  /** 激活会话：仅切换显示层（其余会话保持存活），并重新适配尺寸；focus 控制是否抢键盘焦点 */
  const activateSession = useCallback(
    (uid: number, focus = true): void => {
      activeUidRef.current = uid
      showActiveContainer(sessionsRef.current, uid)
      setActiveUid(uid)
      const session = sessionsRef.current.find((item) => item.uid === uid)
      if (session) {
        // 从 display:none 切回可见后必须重新适配（隐藏期间容器无尺寸，fit 不生效）
        fitSession(session)
        if (focus) {
          session.term.focus()
        }
      }
    },
    [fitSession]
  )

  /** 移除一个终端视图（不负责结束 pty）：释放 xterm、移除容器与页签，并切换激活会话 */
  const dropSessionView = useCallback(
    (session: TerminalSessionView, focusNext = true): void => {
      const index = sessionsRef.current.indexOf(session)
      if (index < 0) {
        return
      }
      sessionsRef.current.splice(index, 1)
      session.term.dispose()
      session.container.remove()
      setTabs((prev) => prev.filter((tab) => tab.uid !== session.uid))
      if (sessionsRef.current.length === 0) {
        // 没有终端可显示：收起面板（底部拖拽条保留，展开时会自动创建新会话）
        activeUidRef.current = null
        setActiveUid(null)
        onRequestHide()
        return
      }
      if (activeUidRef.current === session.uid) {
        // 激活被关闭标签的相邻会话（优先右侧，越界时取左侧）
        const next = sessionsRef.current[Math.min(index, sessionsRef.current.length - 1)]
        if (next) {
          activateSession(next.uid, focusNext)
        }
      }
    },
    [activateSession, onRequestHide]
  )

  /**
   * pty 进程退出：主动关闭时直接移除页签；
   * 进程自己退出时保留页签并写出退出码，供用户回看最终输出。
   */
  const handlePtyExit = useCallback(
    (session: TerminalSessionView, exitCode: number, closed = false): void => {
      if (closed) {
        session.dead = true
        // AI 主动关闭终端时不要顺带把焦点切到别的终端
        dropSessionView(session, false)
        return
      }
      session.dead = true
      session.term.write(`\r\n[进程已退出（退出码 ${exitCode}）]\r\n`)
    },
    [dropSessionView]
  )

  /** 打开某个终端的右键菜单（复制 / 选择全部 / 粘贴 / 清除 / 终止终端） */
  const openMenu = useCallback((uid: number, x: number, y: number): void => {
    const session = sessionsRef.current.find((item) => item.uid === uid)
    if (!session) {
      return
    }
    setMenu({ x, y, uid, selection: session.term.getSelection() })
  }, [])

  /**
   * 挂载一个终端视图（容器 + xterm + 键盘/复制粘贴处理），pty 由调用方认领。
   * 用户新建与 AI 打开共用这一段：两者只是 pty 的来源不同。
   */
  const mountSession = useCallback((): TerminalSessionView | null => {
    const body = bodyRef.current
    if (!body) {
      return null
    }
    const container = document.createElement('div')
    container.className = 'h-full w-full'
    body.appendChild(container)

    const term = new Terminal({
      fontFamily: 'Menlo, Monaco, Consolas, "Courier New", monospace',
      fontSize: 12,
      cursorBlink: true,
      theme: buildTerminalTheme()
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(container)

    const session: TerminalSessionView = {
      uid: nextUidRef.current,
      term,
      fitAddon,
      container,
      ptyId: null,
      dead: false,
      stripColors: createColorStripper()
    }
    nextUidRef.current += 1

    // 用户键入 → pty（进程已退出时静默忽略）
    term.onData((data) => {
      if (session.ptyId !== null && !session.dead) {
        window.api.writeTerminal(session.ptyId, data)
      }
    })

    // 复制/粘贴统一用 Ctrl+Shift+C / Ctrl+Shift+V（macOS 为 Cmd+Shift+C / Cmd+Shift+V）：
    // 单独的 Ctrl+C 交给 xterm 发送 SIGINT，Ctrl+V 交给 xterm 发送 \x16（转义下一个字符）。
    // 自定义分支必须 preventDefault：返回 false 只让 xterm 跳过键盘处理，并不会阻止
    // 浏览器默认动作 —— Ctrl+Shift+C 可能触发 DevTools 检查，Ctrl+Shift+V 的原生粘贴
    // 会经 xterm 内部 paste 监听再写入一次，造成同一次粘贴被发送两遍。
    // 粘贴交给 term.paste()，由 xterm 统一做换行归一化与 bracketed paste 包裹，
    // 再经 onData 写入 pty
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown' || (!event.ctrlKey && !event.metaKey)) {
        return true
      }
      // 只接管 Ctrl/Cmd+Shift 组合，其余按键（含 Ctrl+C / Ctrl+V）保持 xterm 默认行为
      if (!event.shiftKey || event.altKey) {
        return true
      }
      if (event.code === 'KeyC') {
        event.preventDefault()
        const selection = term.getSelection()
        if (selection) {
          void navigator.clipboard.writeText(selection)
        }
        return false
      }
      if (event.code === 'KeyV') {
        event.preventDefault()
        void navigator.clipboard.readText().then((text) => {
          if (text) {
            term.paste(text)
          }
        })
        return false
      }
      return true
    })

    // 终端里右键：不弹系统菜单，改为 scoder 自己的操作菜单
    container.addEventListener('contextmenu', (event) => {
      event.preventDefault()
      openMenu(session.uid, event.clientX, event.clientY)
    })

    return session
  }, [openMenu])

  /** 新建终端会话（标签）并激活；容器与 xterm 均为命令式创建，React 只渲染标签栏 */
  const createSession = useCallback((): void => {
    const session = mountSession()
    if (!session) {
      return
    }
    const title = resolveTerminalTitle()
    sessionsRef.current.push(session)
    setTabs((prev) => [...prev, { uid: session.uid, title }])
    activateSession(session.uid)

    window.api
      .createTerminal(cwdRef.current, session.term.cols, session.term.rows)
      .then(({ id, shell }) => {
        session.ptyId = id
        // 版本探测在主进程完成：页签先用占位名，拿到回执后换成 ps+版本号
        const title = terminalTitle(shell)
        setTabs((prev) => prev.map((tab) => (tab.uid === session.uid ? { ...tab, title } : tab)))
        // 回执期间容器可能已重新适配（如收起状态下新建、面板随即展开）：
        // 按当前行列补一次尺寸同步，避免 pty 停留在创建时的旧尺寸
        window.api.resizeTerminal(id, session.term.cols, session.term.rows)
        // 回执前已到达的输出按 pty id 缓存，认领后按序回放
        const buffered = pendingDataByPtyIdRef.current.get(id)
        if (buffered) {
          pendingDataByPtyIdRef.current.delete(id)
          session.term.write(session.stripColors(buffered.join('')))
        }
        // 启动即退出的极罕见场景：退出事件先于回执到达
        const exit = pendingExitByPtyIdRef.current.get(id)
        if (exit !== undefined) {
          pendingExitByPtyIdRef.current.delete(id)
          handlePtyExit(session, exit.exitCode, exit.closed)
        }
      })
      .catch((reason: unknown) => {
        session.term.write(`终端启动失败：${extractErrorMessage(reason)}\r\n`)
      })
  }, [activateSession, handlePtyExit, mountSession])

  /**
   * 认领主进程已创建好的终端会话（AI 打开的常驻终端）。
   * 输出/退出事件可能比这个事件先到，统一从 pending 缓存里回放。
   */
  const adoptSession = useCallback(
    (info: TerminalOpenedEvent): void => {
      if (closedPtyIdsRef.current.has(info.id)) {
        return
      }
      const existing = sessionsRef.current.find((item) => item.ptyId === info.id)
      if (existing) {
        activateSession(existing.uid, false)
        return
      }
      const session = mountSession()
      if (!session) {
        return
      }
      session.ptyId = info.id
      // AI 打开的终端固定叫 scoder agent：和提示符里的名字一致，用户一眼能认出来
      const title = info.owner === 'ai' ? 'scoder agent' : terminalTitle(info.shell)
      sessionsRef.current.push(session)
      setTabs((prev) => [...prev, { uid: session.uid, title }])
      if (!visibleRef.current) {
        // 面板还没展开时由 AI 事件触发展开：不要抢走输入框的焦点
        suppressFocusRef.current = true
        activateSession(session.uid, false)
      } else if (activeUidRef.current === null) {
        activateSession(session.uid, false)
      } else {
        // 面板已经开着：只加页签，不切走用户正在看的终端（切走会让 xterm 失去焦点）
        showActiveContainer(sessionsRef.current, activeUidRef.current)
      }
      // 主进程按 100×30 起的 shell：面板里的 xterm 先按自己的尺寸同步一次，
      // 面板展开后 ResizeObserver 还会再适配
      if (!session.dead) {
        window.api.resizeTerminal(info.id, session.term.cols, session.term.rows)
      }
      const buffered = pendingDataByPtyIdRef.current.get(info.id)
      if (buffered) {
        pendingDataByPtyIdRef.current.delete(info.id)
        session.term.write(session.stripColors(buffered.join('')))
      }
      const exit = pendingExitByPtyIdRef.current.get(info.id)
      if (exit !== undefined) {
        pendingExitByPtyIdRef.current.delete(info.id)
        handlePtyExit(session, exit.exitCode, exit.closed)
      }
    },
    [activateSession, handlePtyExit, mountSession]
  )

  /** 关闭指定终端会话：杀死 pty 并释放 xterm；关闭最后一个时收起面板 */
  const closeSession = useCallback(
    (uid: number): void => {
      const session = sessionsRef.current.find((item) => item.uid === uid)
      if (!session) {
        return
      }
      if (session.ptyId !== null) {
        pendingDataByPtyIdRef.current.delete(session.ptyId)
        pendingExitByPtyIdRef.current.delete(session.ptyId)
        void window.api.disposeTerminal(session.ptyId)
        session.ptyId = null
      }
      dropSessionView(session)
    },
    [dropSessionView]
  )

  // 供父级（全局快捷键 Ctrl+Shift+`）新建终端
  useImperativeHandle(ref, () => ({ createSession }), [createSession])

  // 面板级单次订阅：输出/退出事件按 pty id 分发给对应会话
  useEffect(() => {
    const unsubscribeData = window.api.onTerminalData(({ id, data }) => {
      if (closedPtyIdsRef.current.has(id)) {
        return
      }
      const session = sessionsRef.current.find((item) => item.ptyId === id)
      if (session) {
        session.term.write(session.stripColors(data))
        return
      }
      // 会话的 createTerminal 尚未返回：先按 pty id 缓存，认领后回放
      const queue = pendingDataByPtyIdRef.current.get(id)
      if (queue) {
        queue.push(data)
      } else {
        pendingDataByPtyIdRef.current.set(id, [data])
      }
    })
    const unsubscribeExit = window.api.onTerminalExit(({ id, exitCode, closed }) => {
      const session = sessionsRef.current.find((item) => item.ptyId === id)
      if (session) {
        handlePtyExit(session, exitCode, closed === true)
        return
      }
      // 主动关闭产生的退出事件没有页签可更新（面板里点关闭时视图已先移除）
      if (closed === true) {
        closedPtyIdsRef.current.add(id)
        pendingDataByPtyIdRef.current.delete(id)
        pendingExitByPtyIdRef.current.delete(id)
        return
      }
      pendingExitByPtyIdRef.current.set(id, { exitCode, closed: false })
    })
    // AI 工具打开的常驻终端：把它挂成一个页签，用户能看见并接管
    const unsubscribeOpened = window.api.onTerminalOpened(adoptSession)
    // 界面重载后主进程里的终端还活着：把本窗口的会话重新挂回页签
    void window.api
      .listTerminals()
      .then((sessions) => {
        for (const session of sessions) {
          adoptSession(session)
        }
      })
      .catch(() => undefined)
    return () => {
      unsubscribeData()
      unsubscribeExit()
      unsubscribeOpened()
    }
  }, [adoptSession, handlePtyExit])

  // 容器尺寸变化（拖拽面板高度/窗口缩放）→ 重新适配激活会话
  useEffect(() => {
    const body = bodyRef.current
    if (!body) {
      return
    }
    const observer = new ResizeObserver(scheduleFit)
    observer.observe(body)
    return () => observer.disconnect()
  }, [scheduleFit])

  // 展开时：无可用的会话（首次展开或全部关闭后）惰性创建；否则重新适配并聚焦
  useEffect(() => {
    if (!visible) {
      return
    }
    if (sessionsRef.current.length === 0) {
      createSession()
      return
    }
    fitActiveSession()
    // AI 打开终端导致的面板展开：保持在用户原来输入的位置
    if (suppressFocusRef.current) {
      suppressFocusRef.current = false
      return
    }
    const session = sessionsRef.current.find((item) => item.uid === activeUidRef.current)
    session?.term.focus()
  }, [visible, createSession, fitActiveSession])

  // 主题切换：同步所有终端配色
  useEffect(() => {
    applyTerminalTheme(sessionsRef.current, buildTerminalTheme())
  }, [themeId])

  // 右键菜单打开时按 Esc 关闭
  useEffect(() => {
    if (menu === null) {
      return
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setMenu(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [menu])

  // 组件卸载：释放全部会话（xterm、pty 进程与挂载容器）
  useEffect(() => {
    // 清空的是惰性创建的 Map 本体（不会被替换），先取引用以满足 lint 的清洁性检查
    const pendingData = pendingDataByPtyIdRef.current
    const pendingExit = pendingExitByPtyIdRef.current
    return () => {
      if (fitFrameRef.current !== null) {
        cancelAnimationFrame(fitFrameRef.current)
        fitFrameRef.current = null
      }
      for (const session of sessionsRef.current) {
        if (session.ptyId !== null) {
          void window.api.disposeTerminal(session.ptyId)
          session.ptyId = null
        }
        session.term.dispose()
        session.container.remove()
      }
      sessionsRef.current = []
      pendingData.clear()
      pendingExit.clear()
    }
  }, [])

  return (
    <section
      className="flex min-h-0 shrink-0 flex-col overflow-hidden border-t border-line bg-base"
      style={{ height, display: visible ? undefined : 'none' }}
      aria-hidden={!visible}
    >
      <header className="flex h-7 shrink-0 items-center gap-1.5 border-b border-line bg-elevated px-1.5 text-[12px] text-dim">
        <div
          className="scrollbar-none flex h-full min-w-0 flex-1 items-center gap-0.5 overflow-x-auto overflow-y-hidden"
          role="tablist"
          aria-label="终端会话"
        >
          {tabs.map((tab) => {
            const active = tab.uid === activeUid
            // 悬停提示：保留页签标题（长标题被截断时可查看全名），并附上终端的复制/粘贴快捷键
            return (
              <div
                key={tab.uid}
                role="tab"
                aria-selected={active}
                className={
                  active
                    ? 'group inline-flex h-[22px] max-w-[160px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[3px] bg-base pl-2.5 pr-1 text-fg select-none hover:bg-hover'
                    : 'group inline-flex h-[22px] max-w-[160px] shrink-0 cursor-pointer items-center gap-1.5 rounded-[3px] pl-2.5 pr-1 select-none hover:bg-hover'
                }
                title={`${tab.title}\n复制：Ctrl+Shift+C\n粘贴：Ctrl+Shift+V`}
                onClick={() => activateSession(tab.uid)}
                onContextMenu={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  openMenu(tab.uid, event.clientX, event.clientY)
                }}
              >
                <span className="truncate">{tab.title}</span>
                <button
                  type="button"
                  className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] border-none bg-transparent p-0 text-inherit transition-opacity hover:bg-[color-mix(in_srgb,var(--text)_14%,transparent)] hover:text-fg ${
                    active
                      ? 'pointer-events-auto opacity-100'
                      : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100'
                  }`}
                  aria-label={`关闭 ${tab.title}`}
                  title="关闭终端"
                  onClick={(event) => {
                    // 阻止冒泡，避免同时触发标签激活
                    event.stopPropagation()
                    closeSession(tab.uid)
                  }}
                >
                  <X className="size-2.5" />
                </button>
              </div>
            )
          })}
        </div>
        <div className="inline-flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            className="inline-flex h-[22px] w-[22px] cursor-pointer items-center justify-center rounded-[3px] border-none bg-transparent p-0 text-[14px] leading-none text-dim transition-colors hover:bg-hover hover:text-fg"
            onClick={createSession}
            title="新建终端（Ctrl+Shift+`）"
            aria-label="新建终端"
          >
            +
          </button>
          <button
            type="button"
            className="inline-flex h-[22px] w-[22px] cursor-pointer items-center justify-center rounded-[3px] border-none bg-transparent p-0 text-[14px] leading-none text-dim transition-colors hover:bg-hover hover:text-fg"
            onClick={onRequestHide}
            title="收起命令行面板（Ctrl+`）"
            aria-label="收起命令行面板"
          >
            ×
          </button>
        </div>
      </header>
      <div ref={bodyRef} className="min-h-0 flex-1 overflow-hidden" />
      {menu !== null
        ? createPortal(
            <div
              className="fixed inset-0 z-[70]"
              onMouseDown={() => setMenu(null)}
              onWheel={() => setMenu(null)}
            >
              <div
                className="fixed min-w-[156px] rounded-md border border-line bg-elevated py-1 text-[12px] text-fg shadow-[0_12px_40px_rgba(0,0,0,0.45)]"
                style={{
                  left: Math.min(menu.x, Math.max(8, window.innerWidth - 168)),
                  top: Math.min(menu.y, Math.max(8, window.innerHeight - 168))
                }}
                onMouseDown={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  disabled={menu.selection.length === 0}
                  className="flex h-7 w-full items-center rounded px-3 text-left transition-colors hover:bg-hover disabled:cursor-default disabled:text-dim disabled:hover:bg-transparent"
                  onClick={() => {
                    if (menu.selection.length > 0) {
                      void navigator.clipboard.writeText(menu.selection)
                    }
                    setMenu(null)
                  }}
                >
                  复制
                </button>
                <button
                  type="button"
                  className="flex h-7 w-full items-center rounded px-3 text-left transition-colors hover:bg-hover"
                  onClick={() => {
                    const session = sessionsRef.current.find((item) => item.uid === menu.uid)
                    if (session && !session.dead) {
                      session.term.selectAll()
                      session.term.focus()
                    }
                    setMenu(null)
                  }}
                >
                  选择全部
                </button>
                <button
                  type="button"
                  className="flex h-7 w-full items-center rounded px-3 text-left transition-colors hover:bg-hover"
                  onClick={() => {
                    const uid = menu.uid
                    setMenu(null)
                    void navigator.clipboard
                      .readText()
                      .then((text) => {
                        if (text.length === 0) {
                          return
                        }
                        const session = sessionsRef.current.find((item) => item.uid === uid)
                        if (session && !session.dead) {
                          session.term.paste(text)
                          session.term.focus()
                        }
                      })
                      .catch(() => undefined)
                  }}
                >
                  粘贴
                </button>
                <button
                  type="button"
                  className="flex h-7 w-full items-center rounded px-3 text-left transition-colors hover:bg-hover"
                  onClick={() => {
                    const session = sessionsRef.current.find((item) => item.uid === menu.uid)
                    session?.term.clear()
                    session?.term.focus()
                    setMenu(null)
                  }}
                >
                  清除
                </button>
                <button
                  type="button"
                  className="flex h-7 w-full items-center rounded px-3 text-left transition-colors hover:bg-hover"
                  onClick={() => {
                    closeSession(menu.uid)
                    setMenu(null)
                  }}
                >
                  终止终端
                </button>
              </div>
            </div>,
            document.body
          )
        : null}
    </section>
  )
})

export default TerminalPanel
