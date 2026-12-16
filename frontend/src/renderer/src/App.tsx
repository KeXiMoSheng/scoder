import { useCallback, useEffect, useRef, useState } from 'react'
import { attachmentKey } from '@shared/ai/attachments'
import type { AiAttachment } from '@shared/ai/types'
import type { BrowserTabState } from '@shared/browser/types'
import type { GitFileStatus } from '@shared/git/types'
import type { EditorTabsSnapshot, RecentProject } from '@shared/workspace/types'
import AiDiffView from './components/AiDiffView'
import AiSidebar from './components/AiSidebar'
import BrowserPanel from './components/BrowserPanel'
import CodeEditor from './components/CodeEditor'
import type {
  CodeEditorHandle,
  EditorEncodingState,
  EditorRevealRequest
} from './components/CodeEditor/types'
import { useConfirm } from './components/ConfirmDialog/context'
import EditorTabs from './components/EditorTabs'
import FilePreview from './components/FilePreview'
import FileTree from './components/FileTree'
import ResizeHandle from './components/ResizeHandle'
import SearchPalette from './components/SearchPalette'
import type { SearchPaletteMode } from './components/SearchPalette'
import SettingsPage from './components/SettingsPage'
import type { SettingsSectionId } from './components/SettingsSidebar/types'
import StatusBar from './components/StatusBar'
import TerminalPanel from './components/TerminalPanel'
import type { TerminalPanelHandle } from './components/TerminalPanel/types'
import TitleBar from './components/TitleBar'
import { useAiSessions } from './hooks/useAiSessions'
import { useOpenedFiles } from './hooks/useOpenedFiles'
import { useTheme } from './hooks/useTheme'
import type { TextEncodingId } from '@shared/files/encoding'
import { extractErrorMessage } from './lib/errorMessage'
import {
  basename,
  isAbsolutePath,
  isAtOrUnder,
  joinPath,
  normalizePath,
  relativePathNative
} from './lib/filePath'
import { previewKindOf } from './lib/filePreview'
import { cn } from './lib/utils'

/** 左侧文件树面板宽度（px） */
const SIDEBAR_DEFAULT_WIDTH = 280
const SIDEBAR_MIN_WIDTH = 160
/** 文件树收起阈值：拖到最小宽度的一半以下时自动隐藏（与命令行面板收起策略一致） */
const SIDEBAR_HIDE_WIDTH = SIDEBAR_MIN_WIDTH / 2
/** 右侧 AI 边栏宽度（px） */
const AI_PANEL_DEFAULT_WIDTH = 500
const AI_PANEL_MIN_WIDTH = 300
/** AI 边栏收起阈值：拖到最小宽度的一半以下时自动隐藏 */
const AI_PANEL_HIDE_WIDTH = AI_PANEL_MIN_WIDTH / 2
/** 编辑器最小保留宽度：拖拽任一侧面板都不会把编辑器挤到更窄 */
const EDITOR_MIN_WIDTH = 240
/** 拖拽分隔条宽度（px），与 .resize-handle 的 CSS 宽度保持一致 */
const RESIZE_HANDLE_WIDTH = 4
/** 命令行面板默认/最小高度：编辑器区高度的 1/4（首次展开与拖拽下限都用它） */
const TERMINAL_HEIGHT_RATIO = 1 / 4
/** 命令行面板收起阈值：拖拽到小于编辑器区高度的 1/8 时收起 */
const TERMINAL_HIDE_RATIO = 1 / 8
/** 编辑器区最小保留高度（px）：把命令行面板拖大时不会把编辑器挤没 */
const EDITOR_MIN_HEIGHT = 120

/** 没有 Git 状态时的共享空表：保持引用稳定，避免页签无谓重渲染 */
const EMPTY_GIT_STATUSES: ReadonlyMap<string, GitFileStatus> = new Map()

/** 正在审查的 AI 改动：会话 + 轮次 + 文件（相对工作区根） */
interface ReviewTarget {
  sessionId: string
  turn: number
  path: string
  absolutePath: string
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/** 未保存关闭确认框的详情：逐条列出文件，过多时只展示前几条 */
function describeDirtyFiles(files: string[]): string {
  const LIMIT = 10
  const lines = files.slice(0, LIMIT)
  if (files.length > LIMIT) {
    lines.push(`…等 ${files.length} 个文件`)
  }
  return lines.join('\n')
}

function App(): React.JSX.Element {
  const [projectPath, setProjectPath] = useState<string | null>(null)
  // 手动打开项目的递增信号：重复打开同一路径时也让文件树重挂载并重新读取目录
  const [projectEpoch, setProjectEpoch] = useState(0)
  // 最近打开的项目（MRU，最多 5 个），供「文件」菜单展示
  const [recentProjects, setRecentProjects] = useState<RecentProject[]>([])
  // 多标签文件状态（打开/激活/关闭/路径同步）
  const { files, activePath, activeFile, open, activate, close, remap, closeUnder, restore } =
    useOpenedFiles()
  // 浏览器页签：状态由主进程推送（页面本体是挂主窗口的 WebContentsView），
  // AI 工具与标题栏「打开浏览器」都走同一条页签事件
  const [browserTabs, setBrowserTabs] = useState<BrowserTabState[]>([])
  const [activeBrowserSession, setActiveBrowserSession] = useState<string | null>(null)
  // AI 会话状态（新建/切换/重命名/关闭）：放在 App 里，侧边栏隐藏再打开时不丢会话
  const aiSessions = useAiSessions(projectPath)
  // 单独取出稳定回调：避免快捷键监听依赖整个会话对象而反复重建
  const ensureAiSession = aiSessions.ensureSession
  const applyServerTitle = aiSessions.applyServerTitle
  const [dirtyPaths, setDirtyPaths] = useState<ReadonlySet<string>>(new Set())
  const [sidebarVisible, setSidebarVisible] = useState(true)
  const [aiPanelVisible, setAiPanelVisible] = useState(false)
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT_WIDTH)
  const [aiPanelWidth, setAiPanelWidth] = useState(AI_PANEL_DEFAULT_WIDTH)
  // 命令行面板：可见时的高度（px）；null 表示尚未展开过，首次展开按 1/4 初始化
  const [terminalVisible, setTerminalVisible] = useState(false)
  const [terminalHeight, setTerminalHeight] = useState<number | null>(null)
  // 系统配置页：以覆盖层形式显示在工作区之上，工作区保持挂载（编辑/终端状态不丢失）
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [searchPalette, setSearchPalette] = useState<SearchPaletteMode | null>(null)
  const [replaceMode, setReplaceMode] = useState(false)
  // 设置页打开时定位的分区（编辑器超限提示跳转「文件与编辑器」用）
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>('models')
  // 关闭设置页后递增：通知编辑器重新判定当前文件是否超限
  const [settingsVersion, setSettingsVersion] = useState(0)
  // 编辑器标签请求在文件树中定位的目标（路径 + 递增信号）：递增 nonce 保证同一路径重复请求也能触发
  const [revealRequest, setRevealRequest] = useState<{ path: string; nonce: number } | null>(null)
  // Markdown 正文路径跳转：打开文件后定位到目标行（nonce 保证同一路径同一行重复点击也能生效）
  const [editorRevealRequest, setEditorRevealRequest] = useState<EditorRevealRequest | null>(null)
  // 正在审查的 AI 改动：diff 以遮罩形式盖在该文件自己的编辑器页签上，
  // 不额外建页签；关闭遮罩或切换页签即回到文件本身的编辑状态
  const [review, setReview] = useState<ReviewTarget | null>(null)
  // 审查进度变更信号：diff 视图采纳/拒绝后递增，底部变更文件面板据此重新读取状态
  const [reviewsVersion, setReviewsVersion] = useState(0)
  // 等待随下一条消息发送给 AI 的上下文（路径 + 类型，选中行含内容）：面板收起再打开时保持
  const [aiAttachments, setAiAttachments] = useState<AiAttachment[]>([])
  // 应用级主题（UI 配色 + 编辑器主题同步切换）
  const { themeId, setThemeId } = useTheme()
  // 应用内确认框：关闭未保存文件、关闭失败提示等校验统一走它，不再用系统弹窗
  const confirm = useConfirm()
  // 文件树把 Git 快照上报到这里，供编辑器页签共用；root 不匹配时视为空（切换项目后旧快照不生效）
  const [gitSnapshot, setGitSnapshot] = useState<{
    root: string
    statuses: ReadonlyMap<string, GitFileStatus>
  } | null>(null)
  const gitStatuses =
    gitSnapshot !== null && gitSnapshot.root === projectPath
      ? gitSnapshot.statuses
      : EMPTY_GIT_STATUSES
  // 当前激活文件如果是二进制类型（图片/音视频等）则走预览页签而不是文本编辑器
  const previewKind = activeFile !== null ? previewKindOf(activeFile.name) : null
  // diff 遮罩只在它所属的文件页签处于激活状态时展示：页签被关掉或切走就不显示
  const activeReview = review !== null && activePath === review.absolutePath ? review : null
  // 浏览器页签激活时接管编辑器内容区；状态与页签列表不一致（关闭竞态）时视为未激活
  const activeBrowserTab =
    activeBrowserSession === null
      ? null
      : (browserTabs.find((tab) => tab.sessionId === activeBrowserSession) ?? null)
  // 编辑器上报的当前文本文件编码（底部状态栏展示与切换）
  const [encodingState, setEncodingState] = useState<EditorEncodingState | null>(null)
  // 只信任与当前激活文件、当前预览类型都匹配的上报结果
  const activeEncodingState =
    encodingState !== null &&
    activeFile !== null &&
    encodingState.path === activeFile.path &&
    previewKind === null
      ? encodingState
      : null

  const workspaceRef = useRef<HTMLDivElement | null>(null)
  // 编辑器区（含标签栏、编辑器与命令行面板）：面板高度比例都以它为准
  const editorAreaRef = useRef<HTMLElement | null>(null)
  // 编辑器命令式接口（保存脏缓冲区、丢弃路径变更后的模型缓存）
  const editorRef = useRef<CodeEditorHandle | null>(null)
  // 命令行面板命令式接口（全局快捷键新建终端会话）
  const terminalPanelRef = useRef<TerminalPanelHandle | null>(null)
  // 拖拽开始时的面板尺寸（宽度或高度，任一时刻只会有一个分隔条处于拖拽中）
  const dragStartSizeRef = useRef(0)
  // 已完成页签装载（恢复或手动打开）的项目路径：只有它等于当前项目时才允许回写页签快照，
  // 避免启动恢复完成前用空标签列表把上次快照覆盖掉
  const tabsHydratedProjectRef = useRef<string | null>(null)

  /** 工作区可用宽度（拖拽与窗口变化时用于约束面板上限） */
  const getWorkspaceWidth = useCallback((): number => {
    return workspaceRef.current?.clientWidth ?? window.innerWidth
  }, [])

  /** 左侧面板允许的最大宽度：为右侧边栏与编辑器保留最小空间（两条分隔条始终占位） */
  const sidebarMaxWidth = useCallback((): number => {
    const reserved = (aiPanelVisible ? aiPanelWidth : 0) + 2 * RESIZE_HANDLE_WIDTH
    return Math.max(SIDEBAR_MIN_WIDTH, getWorkspaceWidth() - reserved - EDITOR_MIN_WIDTH)
  }, [aiPanelVisible, aiPanelWidth, getWorkspaceWidth])

  /** 右侧面板允许的最大宽度：为左侧面板与编辑器保留最小空间（收起的面板不占宽度） */
  const aiPanelMaxWidth = useCallback((): number => {
    const reserved = (sidebarVisible ? sidebarWidth : 0) + 2 * RESIZE_HANDLE_WIDTH
    return Math.max(AI_PANEL_MIN_WIDTH, getWorkspaceWidth() - reserved - EDITOR_MIN_WIDTH)
  }, [sidebarVisible, sidebarWidth, getWorkspaceWidth])

  /** 编辑器区实时高度（命令行面板占比与上下限都以它为基准） */
  const getEditorAreaHeight = useCallback((): number => {
    return editorAreaRef.current?.clientHeight ?? window.innerHeight
  }, [])

  /** 命令行面板的默认高度 = 最小高度：编辑器区的 1/4 */
  const terminalMinHeight = useCallback((): number => {
    return Math.round(getEditorAreaHeight() * TERMINAL_HEIGHT_RATIO)
  }, [getEditorAreaHeight])

  /** 命令行面板的最大高度：为编辑器保留最小高度 */
  const terminalMaxHeight = useCallback((): number => {
    const areaHeight = getEditorAreaHeight()
    return Math.max(areaHeight * TERMINAL_HEIGHT_RATIO, areaHeight - EDITOR_MIN_HEIGHT)
  }, [getEditorAreaHeight])

  // 窗口缩小后收紧两个面板与命令行高度，避免把编辑器挤出可视区域
  useEffect(() => {
    const handleWindowResize = (): void => {
      setSidebarWidth((prev) => clamp(prev, SIDEBAR_MIN_WIDTH, sidebarMaxWidth()))
      setAiPanelWidth((prev) => clamp(prev, AI_PANEL_MIN_WIDTH, aiPanelMaxWidth()))
      setTerminalHeight((prev) =>
        prev === null ? prev : clamp(prev, terminalMinHeight(), terminalMaxHeight())
      )
    }
    window.addEventListener('resize', handleWindowResize)
    return () => window.removeEventListener('resize', handleWindowResize)
  }, [sidebarMaxWidth, aiPanelMaxWidth, terminalMinHeight, terminalMaxHeight])

  /** 重新拉取最近项目列表（打开/关闭后调用，让菜单与磁盘状态一致） */
  const refreshRecent = useCallback((): void => {
    void window.api.listRecentProjects().then(setRecentProjects)
  }, [])

  /** 关闭全部浏览器页签：销毁页面并清空页签状态（切换/关闭项目时调用） */
  const closeAllBrowserTabs = useCallback((): void => {
    for (const tab of browserTabs) {
      void window.api.browser.close(tab.sessionId).catch(() => undefined)
    }
    setBrowserTabs([])
    setActiveBrowserSession(null)
  }, [browserTabs])

  /**
   * 关闭一组文件标签：其中存在未保存修改时先弹应用内确认框（不保存 / 取消 / 保存），
   * 用户做出选择后再执行真正的关闭。确认框是应用模态的，期间不会再产生新的编辑。
   */
  const requestClose = useCallback(
    (closePaths: string[], options?: { closeBrowser?: boolean; after?: () => void }): void => {
      const dirtyFiles = files.filter(
        (file) => closePaths.includes(file.path) && dirtyPaths.has(file.path)
      )
      /** 真正执行关闭：移除标签、按需关掉浏览器页签、跑后续动作 */
      const perform = (): void => {
        for (const path of closePaths) {
          close(path)
        }
        // 遮罩绑定的文件被关掉后一并收起；取消关闭时不会走到这里
        setReview((current) =>
          current !== null && closePaths.includes(current.absolutePath) ? null : current
        )
        if (options?.closeBrowser) {
          closeAllBrowserTabs()
        }
        options?.after?.()
      }
      if (dirtyFiles.length === 0) {
        perform()
        return
      }
      void (async (): Promise<void> => {
        const choice = await confirm({
          title: '未保存的修改',
          message:
            dirtyFiles.length === 1
              ? '以下文件有未保存的修改，关闭前是否保存？'
              : `以下 ${dirtyFiles.length} 个文件有未保存的修改，关闭前是否保存？`,
          // 项目内文件展示相对路径，项目外的文件原样给出绝对路径
          detail: describeDirtyFiles(
            dirtyFiles.map((file) => relativePathNative(file.path, projectPath ?? file.path))
          ),
          actions: [
            { label: '不保存', value: 'discard' },
            { label: '取消', value: 'cancel' },
            { label: '保存', value: 'save', primary: true }
          ]
        })
        if (choice === null || choice === 'cancel') {
          return
        }
        if (choice === 'discard') {
          // 不保存：丢弃内存里的改动（重新打开时从磁盘读取）
          for (const file of dirtyFiles) {
            editorRef.current?.dropCachedUnder(file.path)
          }
          // dropCachedUnder 只清理编辑器内部状态：全应用共享的未保存集合要在这里一并剔除，
          // 否则文件树等位置会继续为已经丢弃改动的文件显示脏点
          const discarded = new Set(dirtyFiles.map((file) => file.path))
          setDirtyPaths((prev) => {
            let changed = false
            const next = new Set<string>()
            for (const path of prev) {
              if (discarded.has(path)) {
                changed = true
              } else {
                next.add(path)
              }
            }
            return changed ? next : prev
          })
          perform()
          return
        }
        // 保存：全部成功后才关闭；任一失败则取消本次关闭并提示原因
        try {
          for (const file of dirtyFiles) {
            await editorRef.current?.saveDirtyUnder(file.path)
          }
        } catch (reason) {
          void confirm({
            title: '关闭文件失败',
            message: `保存失败，已取消关闭：${extractErrorMessage(reason)}`,
            tone: 'error',
            actions: [{ label: '知道了', value: 'ok', primary: true }]
          })
          return
        }
        perform()
      })()
    },
    [close, closeAllBrowserTabs, confirm, dirtyPaths, files, projectPath]
  )

  /** 关闭全部页签：文件与 AI 浏览器一起收掉（有未保存修改时先确认） */
  const closeAllTabs = useCallback((): void => {
    requestClose(
      files.map((file) => file.path),
      { closeBrowser: true }
    )
  }, [files, requestClose])

  /** 关闭单个页签：有未保存修改时先确认（标签栏 × 与右键「关闭」共用） */
  const handleCloseTab = useCallback(
    (path: string): void => {
      requestClose([path])
    },
    [requestClose]
  )

  /** 关闭其它页签：保留指定文件，其余文件与浏览器页签一起关闭（有未保存修改时先确认） */
  const handleCloseOtherTabs = useCallback(
    (path: string): void => {
      requestClose(
        files.filter((file) => file.path !== path).map((file) => file.path),
        { closeBrowser: true }
      )
    },
    [files, requestClose]
  )

  /** 关闭指定文件右侧的页签（含浏览器页签；有未保存修改时先确认） */
  const handleCloseTabsToRight = useCallback(
    (path: string): void => {
      const index = files.findIndex((file) => file.path === path)
      if (index === -1) {
        return
      }
      requestClose(
        files.slice(index + 1).map((file) => file.path),
        { closeBrowser: true }
      )
    },
    [files, requestClose]
  )
  /** 关闭一个浏览器页签（同时销毁页面与登录状态） */
  const closeBrowserTab = useCallback((sessionId: string): void => {
    setBrowserTabs((prev) => prev.filter((tab) => tab.sessionId !== sessionId))
    setActiveBrowserSession((prev) => (prev === sessionId ? null : prev))
    void window.api.browser.close(sessionId).catch(() => undefined)
  }, [])

  /** 激活浏览器页签：收起 diff 遮罩，让原生页面回到编辑器内容区 */
  const activateBrowserTab = useCallback((sessionId: string): void => {
    setActiveBrowserSession(sessionId)
    setReview(null)
  }, [])

  // 浏览器页签事件：AI 每打开一个页面就新增（或更新）页签并激活；
  // 之后跟随主进程推送的地址、标题与加载状态更新标签文案。
  useEffect(() => {
    return window.api.browser.onEvent((event) => {
      if (event.type === 'closed') {
        setBrowserTabs((prev) => prev.filter((tab) => tab.sessionId !== event.sessionId))
        setActiveBrowserSession((prev) => (prev === event.sessionId ? null : prev))
        return
      }
      const { tab } = event
      setBrowserTabs((prev) => {
        const index = prev.findIndex((item) => item.sessionId === tab.sessionId)
        if (index === -1) {
          return [...prev, tab]
        }
        const next = [...prev]
        next[index] = tab
        return next
      })
      if (event.type === 'open') {
        setActiveBrowserSession(tab.sessionId)
        setReview(null)
      }
    })
  }, [])

  // 渲染进程重载（开发态 HMR）后主进程里的页面仍在：按主进程清单恢复页签。
  // 已有页签时不覆盖，避免清单请求返回前刚打开的页签被旧快照冲掉。
  useEffect(() => {
    let cancelled = false
    void window.api.browser
      .list()
      .then((tabs) => {
        if (!cancelled) {
          setBrowserTabs((prev) => (prev.length > 0 ? prev : tabs))
        }
      })
      .catch(() => undefined)
    return (): void => {
      cancelled = true
    }
  }, [])

  /** 打开一个具体目录：同步工作区状态、清空上一个项目的标签与脏标记，并写入最近项目 */
  const openProjectPath = useCallback(
    (dirPath: string): void => {
      // 切换项目会关掉全部页签：有未保存修改时先让用户决定，确认后再切换
      requestClose(
        files.map((file) => file.path),
        {
          closeBrowser: true,
          after: () => {
            setProjectPath(dirPath)
            // 同一路径重新打开（例如目录被删后重建）也要让文件树重挂载、重新读盘
            setProjectEpoch((epoch) => epoch + 1)
            setSearchPalette(null)
            setDirtyPaths(new Set())
            // 附件属于上一个项目，切换项目后不再继续待发送
            setAiAttachments([])
            // diff 遮罩绑定上一个项目的会话与路径，切换后收起
            setReview(null)
            // 打开新目录时确保文件树可见（之前可能被拖拽收起）
            setSidebarVisible(true)
            // 手动打开视为全新开始：立即标记已装载，随后的空标签列表会清掉该项目旧快照，
            // 后续新开的标签再回写（重启时才走自动恢复）
            tabsHydratedProjectRef.current = dirPath
            void window.api.recordProjectOpened(dirPath).then(refreshRecent)
          }
        }
      )
    },
    [files, refreshRecent, requestClose]
  )

  const handleOpenProject = useCallback(async (): Promise<void> => {
    const dirPath = await window.api.openProjectDirectory()
    if (dirPath) {
      openProjectPath(dirPath)
    }
  }, [openProjectPath])

  /** 关闭当前文件夹：清空项目路径、标签页与脏标记，回到未打开状态；同时取消下次启动的自动打开 */
  const handleCloseProject = useCallback((): void => {
    // 关闭文件夹会关掉全部页签：有未保存修改时先让用户决定，确认后再关闭
    requestClose(
      files.map((file) => file.path),
      {
        closeBrowser: true,
        after: () => {
          // 手动关闭：清除该项目下次启动的恢复项与页签快照（MRU 历史保留）
          if (projectPath !== null) {
            void window.api.clearRestoreProject(projectPath)
            tabsHydratedProjectRef.current = null
          }
          setProjectPath(null)
          setSearchPalette(null)
          setDirtyPaths(new Set())
          setAiAttachments([])
          setReview(null)
        }
      }
    )
  }, [files, projectPath, requestClose])

  // 应用启动：读取上次未手动关闭的目录并自动打开，恢复其未关闭的编辑器页签，同时加载最近项目列表
  useEffect(() => {
    let cancelled = false
    void (async (): Promise<void> => {
      const last = await window.api.getLastProject()
      if (cancelled || last === null) {
        return
      }
      setProjectPath(last)
      const snapshot = await window.api.getOpenTabs(last)
      if (cancelled) {
        return
      }
      if (snapshot && snapshot.files.length > 0) {
        restore(snapshot.files, snapshot.activePath)
      }
      // 恢复到位后再放行回写，避免用空标签列表覆盖刚读到的快照
      tabsHydratedProjectRef.current = last
    })()
    refreshRecent()
    return (): void => {
      cancelled = true
    }
  }, [refreshRecent, restore])

  // 标签或激活项变化后防抖回写当前项目的页签快照，供下次启动恢复未手动关闭的标签
  useEffect(() => {
    if (projectPath === null || tabsHydratedProjectRef.current !== projectPath) {
      return
    }
    const snapshot: EditorTabsSnapshot = { files, activePath }
    const timer = setTimeout((): void => {
      void window.api.saveOpenTabs(projectPath, snapshot)
    }, 400)
    return (): void => {
      clearTimeout(timer)
    }
  }, [files, activePath, projectPath])

  /**
   * 把工作区相对路径补全为绝对路径；相对路径没有项目根时返回 null。
   * 文件树、Markdown 正文、AI 附件与 diff 视图共用同一套路径解析。
   */
  const resolveWorkspacePath = useCallback(
    (path: string): string | null => {
      if (isAbsolutePath(path)) {
        return normalizePath(path)
      }
      if (projectPath === null) {
        return null
      }
      const separator = projectPath.includes('\\') ? '\\' : '/'
      return normalizePath(joinPath(projectPath, path.split('/').join(separator)))
    },
    [projectPath]
  )

  /**
   * 打开一份 AI 改动审查：先把文件本身打开成普通页签（已打开则只激活），
   * 再把 diff 作为整块遮罩盖在这个页签的编辑器上，不额外建页签。
   */
  const openReview = useCallback(
    (target: ReviewTarget): void => {
      // 原生浏览器页面会盖在 DOM 之上：先让出内容区
      setActiveBrowserSession(null)
      open({ path: target.absolutePath, name: basename(target.absolutePath) })
      setReview(target)
    },
    [open]
  )

  /** 关闭 diff 遮罩：编辑器回到该文件本身的编辑状态 */
  const closeReview = useCallback((): void => {
    setReview(null)
  }, [])

  /** 文件被删除或移动后遮罩绑定的基线路径已失效：直接收掉 */
  const dropReviewUnder = useCallback((path: string): void => {
    setReview((current) =>
      current !== null && isAtOrUnder(current.absolutePath, path) ? null : current
    )
  }, [])

  /**
   * 打开文件页签的统一入口：文件树、AI 附件与 Markdown 正文路径共用。
   * 附件历史里是相对工作区根的路径，这里统一补全为绝对路径；已打开时只激活。
   * line 存在时通知编辑器在打开完成后定位到该行；endLine 存在时选中行范围。
   */
  const openFileByPath = useCallback(
    (path: string, line?: number, endLine?: number): void => {
      const absolute = resolveWorkspacePath(path)
      if (absolute === null) {
        return
      }
      // 打开普通文件时收起 diff 遮罩与浏览器页面，回到正常编辑
      setReview(null)
      setActiveBrowserSession(null)
      open({ path: absolute, name: basename(absolute) })
      if (line !== undefined) {
        setEditorRevealRequest((prev) => ({
          path: absolute,
          line,
          endLine: endLine !== undefined && endLine > line ? endLine : undefined,
          nonce: (prev?.nonce ?? 0) + 1
        }))
      }
    },
    [open, resolveWorkspacePath]
  )

  /**
   * 点击 AI 改动过的文件：在编辑器区打开该文件本轮的行内 diff。
   * path 是相对工作区根的卡片路径；轮次来自消息条目（旧日志没有轮次时该入口不可用）。
   */
  const handleOpenChange = useCallback(
    (path: string, turn: number, sourceSessionId?: string): void => {
      const absolute = resolveWorkspacePath(path)
      // 子智能体的改动按来源子会话取基线；父会话自己的改动用当前激活会话
      const sessionId = sourceSessionId ?? aiSessions.activeId
      if (absolute === null || sessionId === null) {
        return
      }
      openReview({ sessionId, turn, path, absolutePath: absolute })
    },
    [aiSessions.activeId, openReview, resolveWorkspacePath]
  )

  /** 点击编辑器标签：切换到别的文件时收起 diff 遮罩，再激活目标文件 */
  const handleActivateTab = useCallback(
    (path: string): void => {
      // 点回遮罩下面那个文件页签不算切换，遮罩保留
      setReview((current) => (current !== null && current.absolutePath === path ? current : null))
      setActiveBrowserSession(null)
      activate(path)
    },
    [activate]
  )

  /** 把一个上下文加入待发送附件：去重，并确保右侧边栏与会话已就绪 */
  const attachToAi = useCallback(
    (attachment: AiAttachment): void => {
      const target = attachmentKey(attachment)
      setAiAttachments((prev) => {
        const index = prev.findIndex((item) => attachmentKey(item) === target)
        if (index === -1) {
          return [...prev, attachment]
        }
        // 同范围再次添加时用最新选中内容覆盖旧值（文件可能已被编辑）
        const next = [...prev]
        next[index] = attachment
        return next
      })
      setAiPanelVisible(true)
      ensureAiSession()
    },
    [ensureAiSession]
  )

  /** 文件树：文件/目录都只带路径与类型，目录不读取内容 */
  const handleAttachPathToAi = useCallback(
    (path: string, isDirectory: boolean): void => {
      attachToAi({ path, kind: isDirectory ? 'directory' : 'file' })
    },
    [attachToAi]
  )

  /** 编辑器标签：始终是文件 */
  const handleAttachTabToAi = useCallback(
    (path: string): void => {
      attachToAi({ path, kind: 'file' })
    },
    [attachToAi]
  )

  const handleRemoveAiAttachment = useCallback((attachment: AiAttachment): void => {
    const target = attachmentKey(attachment)
    setAiAttachments((prev) =>
      prev.some((item) => attachmentKey(item) === target)
        ? prev.filter((item) => attachmentKey(item) !== target)
        : prev
    )
  }, [])

  const clearAiAttachments = useCallback((): void => {
    setAiAttachments([])
  }, [])

  /** 编辑器脏状态变化：维护全应用共享的未保存文件集合（文件树圆点等依赖它） */
  const handleDirtyChange = useCallback((path: string, dirty: boolean): void => {
    setDirtyPaths((prev) => {
      if (prev.has(path) === dirty) {
        return prev
      }
      const next = new Set(prev)
      if (dirty) {
        next.add(path)
      } else {
        next.delete(path)
      }
      return next
    })
  }, [])

  /** 文件树收到 Git 推送：保存快照供编辑器页签着色；root 用于丢弃切换项目后迟到的结果 */
  const handleGitStatusesChange = useCallback(
    (root: string, statuses: ReadonlyMap<string, GitFileStatus>): void => {
      setGitSnapshot({ root, statuses })
    },
    []
  )

  // 模型润色完标题后同步标签。变更审查只由对话底部的变更文件面板触发，
  // 不在 AI 写入后自动打开。
  useEffect(() => {
    if (projectPath === null) {
      return
    }
    return window.api.ai.onEvent(({ sessionId, event }) => {
      if (event.type === 'session-title') {
        applyServerTitle(sessionId, event.title)
      }
    })
  }, [applyServerTitle, projectPath])

  /** 条目重命名/移动前：先保存受影响的脏缓冲区，失败时中止本次操作 */
  const handleBeforeEntryMove = useCallback(async (path: string): Promise<void> => {
    await editorRef.current?.saveDirtyUnder(path)
  }, [])

  /** 条目重命名/移动后：丢弃旧路径的模型缓存，同步受影响标签与待发送附件 */
  const handleEntryMoved = useCallback(
    (oldPath: string, newPath: string): void => {
      editorRef.current?.dropCachedUnder(oldPath)
      remap(oldPath, newPath)
      // 改动基线按旧路径取回：移动后收掉遮罩，避免留在「基线不可用」的状态
      dropReviewUnder(oldPath)
      setAiAttachments((prev) => {
        let changed = false
        const next = prev.map((attachment) => {
          if (attachment.path === oldPath) {
            changed = true
            return { ...attachment, path: newPath }
          }
          if (isAtOrUnder(attachment.path, oldPath)) {
            changed = true
            return { ...attachment, path: newPath + attachment.path.slice(oldPath.length) }
          }
          return attachment
        })
        return changed ? next : prev
      })
    },
    [dropReviewUnder, remap]
  )

  /** 条目删除后：丢弃编辑器模型缓存，关闭其子树下所有标签，清除其子树下的脏标记与待发送附件 */
  const handleEntryDeleted = useCallback(
    (path: string): void => {
      editorRef.current?.dropCachedUnder(path)
      closeUnder(path)
      // 遮罩绑定的基线路径已失效：一并收掉
      dropReviewUnder(path)
      setAiAttachments((prev) =>
        prev.some((attachment) => isAtOrUnder(attachment.path, path))
          ? prev.filter((attachment) => !isAtOrUnder(attachment.path, path))
          : prev
      )
      setDirtyPaths((prev) => {
        let removed = false
        const next = new Set<string>()
        for (const dirtyPath of prev) {
          if (isAtOrUnder(dirtyPath, path)) {
            removed = true
          } else {
            next.add(dirtyPath)
          }
        }
        return removed ? next : prev
      })
    },
    [closeUnder, dropReviewUnder]
  )

  /** 底部状态栏切换编码：编辑器按新编码重新读盘，后续保存按同一编码写回 */
  const handleEncodingChange = useCallback((encoding: TextEncodingId): void => {
    editorRef.current?.reopenWithEncoding(encoding)
  }, [])

  /** 编辑器标签：在资源管理器视图中显示 —— 确保文件树可见、激活对应标签并下发定位请求 */
  const handleRevealInTree = useCallback(
    (path: string): void => {
      setSidebarVisible(true)
      // 文件树的选中态受控于当前激活文件：先激活对应标签，展开定位时目标行才会高亮选中
      setActiveBrowserSession(null)
      setReview(null)
      activate(path)
      setRevealRequest((prev) => ({ path, nonce: (prev?.nonce ?? 0) + 1 }))
    },
    [activate]
  )

  const handleSidebarResizeStart = useCallback((): void => {
    // 收起状态下从 0 开始计算，向右拖拽即重新展开
    dragStartSizeRef.current = sidebarVisible ? sidebarWidth : 0
  }, [sidebarVisible, sidebarWidth])

  const handleSidebarResize = useCallback(
    (offsetX: number): void => {
      const target = dragStartSizeRef.current + offsetX
      if (target < SIDEBAR_HIDE_WIDTH) {
        // 拖到最小宽度的一半以下：立即收起（继续右拖可再拽出来）
        setSidebarVisible(false)
        return
      }
      setSidebarVisible(true)
      setSidebarWidth(clamp(target, SIDEBAR_MIN_WIDTH, sidebarMaxWidth()))
    },
    [sidebarMaxWidth]
  )

  const handleAiPanelResizeStart = useCallback((): void => {
    // 收起状态下从 0 开始计算，向左拖拽即重新展开
    dragStartSizeRef.current = aiPanelVisible ? aiPanelWidth : 0
  }, [aiPanelVisible, aiPanelWidth])

  const handleAiPanelResize = useCallback(
    (offsetX: number): void => {
      // 分隔条向右拖动（offsetX > 0）时右侧边栏变窄
      const target = dragStartSizeRef.current - offsetX
      if (target < AI_PANEL_HIDE_WIDTH) {
        // 拖到最小宽度的一半以下：立即收起（继续左拖可再拽出来）
        setAiPanelVisible(false)
        return
      }
      if (!aiPanelVisible) {
        // 从收起状态拖出面板与标题栏打开等价：没有会话时自动建一个
        ensureAiSession()
      }
      setAiPanelVisible(true)
      setAiPanelWidth(clamp(target, AI_PANEL_MIN_WIDTH, aiPanelMaxWidth()))
    },
    [aiPanelVisible, aiPanelMaxWidth, ensureAiSession]
  )

  /** 展开命令行面板：首次展开按编辑器区 1/4 初始化高度，之后沿用上次的高度 */
  const openTerminal = useCallback((): void => {
    setTerminalHeight((prev) => prev ?? terminalMinHeight())
    setTerminalVisible(true)
  }, [terminalMinHeight])

  const closeTerminal = useCallback((): void => {
    setTerminalVisible(false)
  }, [])

  // AI 工具打开常驻终端时自动展开命令行面板：用户能看见它正在操作的 shell，
  // 也能随时接管；焦点留在原处（面板内部会抑制这次展开的抢焦点行为）
  useEffect(() => {
    return window.api.onTerminalOpened(() => {
      openTerminal()
    })
  }, [openTerminal])

  /** 切换 AI 侧边栏显隐（标题栏按钮与全局快捷键共用）；打开时若无会话则自动新建一个 */
  const toggleAiPanel = useCallback((): void => {
    const nextVisible = !aiPanelVisible
    setAiPanelVisible(nextVisible)
    if (nextVisible) {
      ensureAiSession()
    }
  }, [aiPanelVisible, ensureAiSession])

  const toggleTerminal = useCallback((): void => {
    if (terminalVisible) {
      closeTerminal()
    } else {
      openTerminal()
    }
  }, [terminalVisible, closeTerminal, openTerminal])

  /** 切换系统配置页（标题栏设置按钮与设置页返回按钮共用） */
  const toggleSettings = useCallback((): void => {
    if (settingsOpen) {
      setSettingsOpen(false)
      setSettingsVersion((version) => version + 1)
    } else {
      setSettingsOpen(true)
    }
  }, [settingsOpen])

  const closeSettings = useCallback((): void => {
    setSettingsOpen(false)
    setSettingsVersion((version) => version + 1)
  }, [])

  /** 打开系统配置并定位到指定分区（编辑器超限提示里的「调整大小上限」） */
  const openEditorSettings = useCallback((): void => {
    setSettingsSection('files')
    setSettingsOpen(true)
  }, [])

  /** 打开系统配置的主题分区（标题栏主题菜单里的「导入主题…」） */
  const openThemeSettings = useCallback((): void => {
    setSettingsSection('themes')
    setSettingsOpen(true)
  }, [])

  /** 标题栏终端按钮：确保命令行面板展开，并新建一个终端会话 */
  const handleNewTerminal = useCallback((): void => {
    openTerminal()
    terminalPanelRef.current?.createSession()
  }, [openTerminal])

  /** 文件树右键「在终端中打开」：展开命令行面板，并在目标目录新建一个终端会话 */
  const handleOpenInTerminal = useCallback(
    (directory: string): void => {
      openTerminal()
      terminalPanelRef.current?.createSession(directory)
    },
    [openTerminal]
  )

  /**
   * 标题栏「打开浏览器」：打开或切回应用内浏览器页签（地址栏留空，由用户自己输入）。
   * 页签的新增/激活由主进程推送的 open 事件完成，这里只发起请求；
   * 系统配置页以覆盖层形式盖住工作区，打开浏览器前先收起它，否则新页签看不见。
   */
  const handleOpenBrowser = useCallback((): void => {
    if (settingsOpen) {
      closeSettings()
    }
    void window.api.browser.openTab().catch(() => undefined)
  }, [closeSettings, settingsOpen])

  const handleTerminalResizeStart = useCallback((): void => {
    // 收起状态下从底部拖出时，以 0 为起点向上生长
    dragStartSizeRef.current = terminalVisible ? (terminalHeight ?? 0) : 0
  }, [terminalVisible, terminalHeight])

  const handleTerminalResize = useCallback(
    (offsetY: number): void => {
      const areaHeight = getEditorAreaHeight()
      // 分隔条向上拖动（offsetY < 0）面板变高：目标高度 = 按下时高度 - 纵向偏移
      const target = dragStartSizeRef.current - offsetY
      if (target < areaHeight * TERMINAL_HIDE_RATIO) {
        // 拖到 1/8 以下：立即收起（继续上拖可再拽出来）
        setTerminalVisible(false)
        return
      }
      setTerminalVisible(true)
      setTerminalHeight(clamp(target, areaHeight * TERMINAL_HEIGHT_RATIO, terminalMaxHeight()))
    },
    [getEditorAreaHeight, terminalMaxHeight]
  )

  // Ctrl+`（或 Ctrl+J）切换命令行面板、Ctrl+Shift+` 新建终端、Ctrl+Alt+B 切换 AI 侧边栏：
  // 捕获阶段拦截（capture），避免被 Monaco / xterm 先行消费；
  // 系统配置页打开时让出键盘，避免误触工作区面板
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (settingsOpen) {
        return
      }
      if (event.repeat) {
        return
      }
      if (!event.ctrlKey && !event.metaKey) {
        return
      }
      if (
        !event.altKey &&
        event.shiftKey &&
        (event.code === 'KeyF' || event.code === 'KeyR') &&
        projectPath !== null
      ) {
        event.preventDefault()
        event.stopPropagation()
        setReplaceMode(event.code === 'KeyR')
        setSearchPalette('content')
        return
      }
      // Ctrl+Alt+B：切换 AI 侧边栏
      if (event.altKey && !event.shiftKey && event.code === 'KeyB') {
        event.preventDefault()
        event.stopPropagation()
        toggleAiPanel()
        return
      }
      if (event.altKey) {
        return
      }
      // Ctrl+Shift+`：确保面板展开，并追加一个新的终端会话
      if (event.code === 'Backquote' && event.shiftKey) {
        event.preventDefault()
        event.stopPropagation()
        handleNewTerminal()
        return
      }
      if (event.shiftKey) {
        return
      }
      if (event.code !== 'Backquote' && event.code !== 'KeyJ') {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      toggleTerminal()
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [toggleTerminal, handleNewTerminal, toggleAiPanel, settingsOpen, projectPath])

  // 独立 Shift 连按只打开快速查找，不阻止默认行为或传播，系统输入法切换照常接收按键。
  useEffect(() => {
    if (settingsOpen || searchPalette !== null || projectPath === null) return
    let lastPress = 0
    let otherKeyDown = false
    const resetOnBlur = (): void => {
      lastPress = 0
      otherKeyDown = false
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.code !== 'ShiftLeft' && event.code !== 'ShiftRight') {
        if (!event.shiftKey || event.key !== 'Shift') otherKeyDown = true
        return
      }
      if (
        event.repeat ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        otherKeyDown ||
        event.isComposing
      ) {
        otherKeyDown = true
        lastPress = 0
        return
      }
      const now = performance.now()
      if (now - lastPress <= 350) {
        lastPress = 0
        setReplaceMode(false)
        setSearchPalette('files')
      } else {
        lastPress = now
      }
    }
    const handleKeyUp = (event: KeyboardEvent): void => {
      if (event.code === 'ShiftLeft' || event.code === 'ShiftRight') otherKeyDown = false
    }
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', resetOnBlur)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', resetOnBlur)
    }
  }, [projectPath, searchPalette, settingsOpen])

  return (
    <div className="flex h-full flex-col">
      <TitleBar
        projectPath={projectPath}
        recentProjects={recentProjects}
        themeId={themeId}
        terminalVisible={terminalVisible}
        aiPanelVisible={aiPanelVisible}
        settingsOpen={settingsOpen}
        onOpenFolder={handleOpenProject}
        onCloseFolder={handleCloseProject}
        onOpenRecent={(path) => openProjectPath(path)}
        onThemeChange={setThemeId}
        onOpenThemeSettings={openThemeSettings}
        onNewTerminal={handleNewTerminal}
        onToggleAiPanel={toggleAiPanel}
        onOpenBrowser={handleOpenBrowser}
        onToggleSettings={toggleSettings}
      />
      <div className="relative flex min-h-0 min-w-0 flex-1">
        {/* min-w-0 不可省略：编辑器标签栏内容较宽时，flex 子项的 min-width:auto
            会取内容的 min-content 宽度，把整行撑出窗口、挤掉右侧 AI 边栏 */}
        <div
          ref={workspaceRef}
          className={cn('flex min-h-0 min-w-0 flex-1', settingsOpen && 'invisible')}
          aria-hidden={settingsOpen}
        >
          {/* 文件树保持挂载：拖拽收起后其展开状态与已加载节点不丢 */}
          <aside
            className={cn(
              'shrink-0 flex-col border-r border-line bg-elevated',
              sidebarVisible ? 'flex' : 'hidden'
            )}
            style={{ width: sidebarWidth }}
          >
            {projectPath ? (
              <FileTree
                key={`${projectPath}:${projectEpoch}`}
                rootPath={projectPath}
                selectedPath={activeBrowserTab === null ? activePath : null}
                dirtyPaths={dirtyPaths}
                revealRequest={revealRequest}
                onSelectFile={openFileByPath}
                onBeforeEntryMove={handleBeforeEntryMove}
                onEntryMoved={handleEntryMoved}
                onEntryDeleted={handleEntryDeleted}
                onSendToAi={handleAttachPathToAi}
                onOpenInTerminal={handleOpenInTerminal}
                onGitStatusesChange={handleGitStatusesChange}
                onReopenProject={() => void handleOpenProject()}
              />
            ) : (
              <p className="mx-3 my-4 leading-[1.6] text-dim">
                通过菜单栏「文件 → 打开文件夹」选择代码目录
              </p>
            )}
          </aside>
          {/* 分隔条常驻：文件树收起后仍可向右拖出 */}
          <ResizeHandle
            label={sidebarVisible ? '调整文件树宽度' : '向右拖拽展开文件树'}
            collapsed={!sidebarVisible}
            onResizeStart={handleSidebarResizeStart}
            onResize={handleSidebarResize}
          />
          <main ref={editorAreaRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              {files.length > 0 || browserTabs.length > 0 ? (
                <EditorTabs
                  files={files}
                  activePath={activeBrowserTab === null ? activePath : null}
                  browserTabs={browserTabs}
                  activeBrowserSession={activeBrowserTab?.sessionId ?? null}
                  dirtyPaths={dirtyPaths}
                  gitStatuses={gitStatuses}
                  onActivate={handleActivateTab}
                  onClose={handleCloseTab}
                  onCloseOthers={handleCloseOtherTabs}
                  onCloseToRight={handleCloseTabsToRight}
                  onCloseAll={closeAllTabs}
                  onActivateBrowser={activateBrowserTab}
                  onCloseBrowser={closeBrowserTab}
                  projectPath={projectPath}
                  onReveal={handleRevealInTree}
                  onSendToAi={handleAttachTabToAi}
                />
              ) : null}
              <div className="relative flex min-h-0 min-w-0 flex-1">
                {/* 二进制预览/浏览器页签激活时编辑器保持挂载（模型缓存与实例不丢），只是隐藏起来让位 */}
                <div
                  className={
                    previewKind !== null || activeBrowserTab !== null
                      ? 'hidden'
                      : 'flex min-h-0 min-w-0 flex-1'
                  }
                >
                  <CodeEditor
                    ref={editorRef}
                    file={previewKind === null && activeBrowserTab === null ? activeFile : null}
                    onDirtyChange={handleDirtyChange}
                    onSendSelectionToAi={attachToAi}
                    onDeletedFromDisk={handleEntryDeleted}
                    onOpenEditorSettings={openEditorSettings}
                    recheckToken={settingsVersion}
                    onEncodingChange={setEncodingState}
                    workspaceRoot={projectPath}
                    onOpenFile={openFileByPath}
                    revealRequest={editorRevealRequest}
                  />
                </div>
                {activeBrowserTab === null && previewKind !== null && activeFile !== null ? (
                  <FilePreview key={activeFile.path} file={activeFile} />
                ) : null}
                {activeBrowserTab !== null ? (
                  <BrowserPanel
                    key={activeBrowserTab.sessionId}
                    tab={activeBrowserTab}
                    visible={!settingsOpen && searchPalette === null && activeReview === null}
                  />
                ) : null}
                {/* diff 遮罩：盖在当前文件页签的编辑器上，不额外建页签；
                    采纳/拒绝条浮在遮罩内容上方，关闭后回到文件本身的编辑状态 */}
                {activeReview !== null ? (
                  <div className="absolute inset-0 z-30 flex min-h-0 min-w-0 bg-base">
                    <AiDiffView
                      key={`${activeReview.sessionId}:${activeReview.turn}:${activeReview.path}`}
                      sessionId={activeReview.sessionId}
                      turn={activeReview.turn}
                      path={activeReview.path}
                      absolutePath={activeReview.absolutePath}
                      cwd={projectPath}
                      dirty={dirtyPaths.has(activeReview.absolutePath)}
                      onClose={closeReview}
                      onOpenFile={openFileByPath}
                      onReviewChange={() => setReviewsVersion((version) => version + 1)}
                    />
                  </div>
                ) : null}
              </div>
            </div>
            <ResizeHandle
              label={terminalVisible ? '调整命令行面板高度' : '向上拖拽展开命令行面板'}
              orientation="horizontal"
              collapsed={!terminalVisible}
              onResizeStart={handleTerminalResizeStart}
              onResize={handleTerminalResize}
            />
            <TerminalPanel
              ref={terminalPanelRef}
              visible={terminalVisible}
              height={terminalHeight ?? 0}
              cwd={projectPath}
              themeId={themeId}
              onRequestHide={closeTerminal}
            />
          </main>
          {/* 分隔条常驻：AI 边栏收起后仍可向左拖出 */}
          <ResizeHandle
            label={aiPanelVisible ? '调整 AI 助手宽度' : '向左拖拽展开 AI 助手'}
            collapsed={!aiPanelVisible}
            onResizeStart={handleAiPanelResizeStart}
            onResize={handleAiPanelResize}
          />
          {aiPanelVisible ? (
            <AiSidebar
              width={aiPanelWidth}
              sessions={aiSessions}
              cwd={projectPath}
              attachments={aiAttachments}
              onRemoveAttachment={handleRemoveAiAttachment}
              onAttachAttachment={attachToAi}
              onAttachmentsSent={clearAiAttachments}
              onOpenFile={openFileByPath}
              onOpenChange={handleOpenChange}
              reviewsVersion={reviewsVersion}
            />
          ) : null}
        </div>
        {/* 系统配置页是覆盖整个工作区的替代视图：层级要高于工作区里的浮层
            （AI 会话历史下拉也是 z-40，但设置页在 DOM 中更靠后）；
            工作区的 invisible 挡不住 Monaco：行内 diff 会给它的编辑器内联写上
            visibility: visible，那层显式值会盖过父级继承的 visibility: hidden */}
        {settingsOpen ? (
          <div className="absolute inset-0 z-40 flex bg-base">
            <SettingsPage
              onClose={closeSettings}
              initialSection={settingsSection}
              projectPath={projectPath}
            />
          </div>
        ) : null}
      </div>
      {/* 整个窗口的最底部：右侧显示当前文件编码（设置页/浏览器页签激活时不展示） */}
      <StatusBar
        encoding={
          settingsOpen || activeBrowserTab !== null ? null : (activeEncodingState?.encoding ?? null)
        }
        candidates={activeBrowserTab !== null ? [] : (activeEncodingState?.candidates ?? [])}
        onChange={handleEncodingChange}
      />
      {searchPalette !== null && projectPath !== null ? (
        <SearchPalette
          rootPath={projectPath}
          mode={searchPalette}
          initialReplaceMode={replaceMode}
          onClose={() => setSearchPalette(null)}
          onOpenFile={openFileByPath}
        />
      ) : null}
    </div>
  )
}

export default App
