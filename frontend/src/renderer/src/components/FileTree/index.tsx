import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Tree, type NodeApi, type NodeRendererProps, type TreeApi } from 'react-arborist'
import { ChevronRight, ChevronsDownUp, FilePlus, FolderPlus, RotateCw } from 'lucide-react'
import type { FileEntry } from '@shared/files/types'
import type { GitFileStatus } from '@shared/git/types'
import { useContainerSize } from '../../hooks/useContainerSize'
import { useGitStatus } from '../../hooks/useGitStatus'
import { extractErrorMessage } from '../../lib/errorMessage'
import { buildDirectoryGitStatuses, GIT_STATUS_TEXT_CLASS } from '../../lib/gitStatus'
import {
  basename,
  dirname,
  isAtOrUnder,
  joinPath,
  pathSeparator,
  relativePath,
  relativePathNative
} from '../../lib/filePath'
import { useConfirm } from '../ConfirmDialog/context'
import ContextMenu from '../ContextMenu'
import type { ContextMenuEntry } from '../ContextMenu/types'
import FileRow from '../FileRow'
import GitStatusBadge from '../GitStatusBadge'
import PromptDialog from '../PromptDialog'
import { Button } from '../ui/button'
import type {
  ContextMenuState,
  FileNode,
  FileTreeProps,
  MoveArgs,
  RenameArgs,
  SearchState,
  SelectedEntry
} from './types'
import {
  applyDeleted,
  buildDeletedIndex,
  injectChildren,
  mergeFileNodes,
  NO_DELETED,
  sortFileNodes
} from './treeData'

const ROW_HEIGHT = 24
const INDENT = 14
/** 搜索输入防抖间隔（ms） */
const SEARCH_DEBOUNCE = 200
/** 单次搜索展示的结果上限（主进程内部还有更宽的硬上限） */
const SEARCH_RESULT_LIMIT = 200
/** 操作失败等临时提示的展示时长（ms） */
const NOTICE_TIMEOUT = 4000

/** 新建弹窗状态：kind 决定新建文件还是文件夹，targetDir 在触发时一次性确定 */
interface PendingCreate {
  kind: 'file' | 'folder'
  targetDir: string
}

/** 根据选中的条目决定新建位置：选中的目录本身，或选中文件所在的同级目录 */
function resolveCreateTargetDir(entry: SelectedEntry): string {
  return entry.isDirectory ? entry.path : dirname(entry.path)
}

/** 通过 context 传递脏文件集合：保持 TreeNode 组件标识稳定，避免重挂载丢失编辑态 */
const DirtyPathsContext = createContext<ReadonlySet<string>>(new Set())

/** 通过 context 传递右键菜单入口：同样保持 TreeNode 组件标识稳定 */
const OpenContextMenuContext = createContext<(event: React.MouseEvent, data: FileNode) => void>(
  () => {}
)

/** 通过 context 传递 Git 状态：状态每次刷新都换新 Map，但要保持 TreeNode 组件标识稳定 */
const GitStatusContext = createContext<ReadonlyMap<string, GitFileStatus>>(new Map())

/** 由文件状态聚合出的目录状态：目录行按子孙的变化着色（新增 / 修改） */
const DirectoryGitStatusContext = createContext<ReadonlyMap<string, GitFileStatus>>(new Map())

/** 根目录行的工具栏：随根目录行一起滚动，悬停该行时展示 */
const RootToolbarContext = createContext<{ rootPath: string; toolbar: React.ReactNode } | null>(
  null
)

/** 由搜索结果构造仅含命中条目及其全部祖先目录的子树（搜索模式下的树数据） */
function buildSearchTree(rootPath: string, entries: FileEntry[]): FileNode[] {
  const rootChildren: FileNode[] = []
  const dirNodes = new Map<string, FileNode>()

  for (const entry of entries) {
    const relative = entry.path.slice(rootPath.length + pathSeparator(rootPath).length)
    const segments = relative.split(/[\\/]/)
    // 逐级创建（或复用）祖先目录节点
    let siblingList = rootChildren
    let currentPath = rootPath
    for (let index = 0; index < segments.length - 1; index++) {
      currentPath = joinPath(currentPath, segments[index])
      let dirNode = dirNodes.get(currentPath)
      if (!dirNode) {
        dirNode = { name: segments[index], path: currentPath, isDirectory: true, children: [] }
        dirNodes.set(currentPath, dirNode)
        siblingList.push(dirNode)
      }
      siblingList = dirNode.children ?? []
    }
    if (dirNodes.has(entry.path)) {
      continue // 该目录已作为祖先节点存在，无需重复插入
    }
    const node: FileNode = { ...entry, children: entry.isDirectory ? [] : undefined }
    if (entry.isDirectory) {
      dirNodes.set(entry.path, node)
    }
    siblingList.push(node)
  }

  sortFileNodes(rootChildren)
  return rootChildren
}

/**
 * 目标路径是否已存在于（全量）树数据中——沿祖先目录已懒加载完成。
 * 定位就绪判定必须用这个而不是 tree.get：tree.get 只索引可见节点，
 * 折叠目录下的子节点不在可见列表中会返回 null，导致折叠时永远无法展开定位。
 */
function hasNodeAtPath(nodes: FileNode[], path: string): boolean {
  for (const node of nodes) {
    if (node.path === path) {
      return true
    }
    if (node.children && node.children.length > 0 && hasNodeAtPath(node.children, path)) {
      return true
    }
  }
  return false
}

interface ToolbarButtonProps {
  /** 无障碍标签与悬停提示文案 */
  label: string
  onClick: () => void
  disabled?: boolean
  /** 禁用时在 title 中给出的原因（缺省用 label） */
  disabledReason?: string
  children: React.ReactNode
}

/** 工具栏图标按钮：统一尺寸与禁用态样式 */
function ToolbarButton({
  label,
  onClick,
  disabled,
  disabledReason,
  children
}: ToolbarButtonProps): React.JSX.Element {
  return (
    <button
      type="button"
      className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[3px] border-none bg-transparent p-0 text-dim transition-colors enabled:hover:bg-hover enabled:hover:text-fg disabled:cursor-default disabled:opacity-50"
      aria-label={label}
      title={disabled && disabledReason ? disabledReason : label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  )
}

/** 重命名输入框：回车或失焦提交，Esc 取消；聚焦时选中主文件名（不含扩展名） */
function RenameInput({ node }: { node: NodeApi<FileNode> }): React.JSX.Element {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const submittedRef = useRef(false)

  const submit = (): void => {
    if (submittedRef.current) {
      return
    }
    submittedRef.current = true
    node.submit(inputRef.current?.value ?? '')
  }

  return (
    <input
      ref={inputRef}
      className="min-w-0 flex-1 rounded-[2px] border border-accent-hover bg-base px-1 font-[inherit] text-[13px] text-fg outline-none"
      defaultValue={node.data.name}
      spellCheck={false}
      autoFocus
      onClick={(event) => event.stopPropagation()}
      onFocus={(event) => {
        const input = event.currentTarget
        const dotIndex = input.value.lastIndexOf('.')
        if (!node.data.isDirectory && dotIndex > 0) {
          input.setSelectionRange(0, dotIndex)
        } else {
          input.select()
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          submit()
        } else if (event.key === 'Escape') {
          node.reset()
        }
      }}
      onBlur={submit}
    />
  )
}

function TreeNode({ node, style, dragHandle }: NodeRendererProps<FileNode>): React.JSX.Element {
  const dirtyPaths = useContext(DirtyPathsContext)
  const openContextMenu = useContext(OpenContextMenuContext)
  const rootToolbar = useContext(RootToolbarContext)
  const gitStatuses = useContext(GitStatusContext)
  const directoryGitStatuses = useContext(DirectoryGitStatusContext)
  const isRoot = node.data.path === rootToolbar?.rootPath
  const isDirty = !node.data.isDirectory && dirtyPaths.has(node.data.path)
  // 目录本身没有 Git 条目时按子孙聚合（单一状态沿用、混合状态归为修改）；
  // 未跟踪目录会被 git 合并成一条目录记录，此时直接采用该记录的状态。
  // 文件直接取自己的状态，并在行尾展示 A/M/D。由 Git 状态补出的已删除文件
  // 没有额外状态记录时按「已删除」展示。
  const directGitStatus = gitStatuses.get(node.data.path)
  const gitStatus = node.data.isDirectory
    ? (directGitStatus ?? directoryGitStatuses.get(node.data.path))
    : (directGitStatus ?? (node.data.gitDeleted === true ? 'deleted' : undefined))
  // 目录聚合状态用圆点表示，文件仍用 A/M/D 字母
  const gitStatusVariant = node.data.isDirectory ? 'dot' : 'letter'
  // 行高由 react-arborist 的 24px 行容器决定，这里撑满整行才能让内容与状态标记垂直居中
  const rowClass = node.isSelected
    ? 'group flex h-full cursor-pointer items-center gap-1 whitespace-nowrap pr-2 select-none hover:bg-hover bg-selection'
    : 'group flex h-full cursor-pointer items-center gap-1 whitespace-nowrap pr-2 select-none hover:bg-hover'
  return (
    <div
      // 编辑中不挂拖拽源，避免拖动选中重命名文本时误触发节点拖拽
      ref={node.isEditing ? undefined : dragHandle}
      style={style}
      className={rowClass}
      onContextMenu={(event) => {
        // 拦截系统默认行为，改由文件树展示自定义菜单
        event.preventDefault()
        openContextMenu(event, node.data)
      }}
      onClick={() => {
        // 单击目录切换展开/折叠；文件的选择由行容器统一处理（onSelect 中打开）
        if (!node.isEditing && node.isInternal) {
          node.toggle()
        }
      }}
    >
      <span className="inline-flex w-4 shrink-0 items-center justify-center text-dim">
        {node.isInternal ? (
          <ChevronRight
            className={
              node.isOpen ? 'size-3 rotate-90 transition-transform duration-100' : 'size-3'
            }
          />
        ) : null}
      </span>
      <FileRow
        name={node.data.name}
        // 目录不展示图标，名称紧跟展开箭头，避免图标位置留下空白
        icon={node.data.isDirectory ? null : undefined}
        nameClassName={gitStatus !== undefined ? GIT_STATUS_TEXT_CLASS[gitStatus] : undefined}
        trailing={
          isDirty ? (
            <span
              className="ml-0.5 h-[7px] w-[7px] shrink-0 rounded-full bg-fg opacity-85"
              title="有未保存的更改"
            />
          ) : null
        }
        className="min-w-0 flex-1 gap-1"
      >
        {node.isEditing ? <RenameInput node={node} /> : undefined}
      </FileRow>
      {gitStatus !== undefined ? (
        <GitStatusBadge status={gitStatus} variant={gitStatusVariant} />
      ) : null}
      {isRoot ? (
        <div
          className="ml-auto flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.stopPropagation()}
        >
          {rootToolbar.toolbar}
        </div>
      ) : null}
    </div>
  )
}

export default function FileTree({
  rootPath,
  selectedPath,
  dirtyPaths,
  revealRequest,
  onSelectFile,
  onBeforeEntryMove,
  onEntryMoved,
  onEntryDeleted,
  onSendToAi,
  onOpenInTerminal,
  onGitStatusesChange,
  onReopenProject
}: FileTreeProps): React.JSX.Element {
  const listRef = useRef<HTMLDivElement | null>(null)
  const { width, height } = useContainerSize(listRef)
  const treeRef = useRef<TreeApi<FileNode> | null>(null)

  const [treeData, setTreeData] = useState<FileNode[]>([])
  // Git 状态由主进程自动检测：收到推送时把「已删除但仍在仓库里」的条目补进树，
  // 同时上报给 App，让编辑器页签等其它界面复用同一份快照
  const deletedRef = useRef(NO_DELETED)
  const git = useGitStatus(
    rootPath,
    useCallback(
      (statuses: ReadonlyMap<string, GitFileStatus>) => {
        const index = buildDeletedIndex(rootPath, statuses)
        deletedRef.current = index
        setTreeData((prev) => applyDeleted(prev, rootPath, index))
        onGitStatusesChange?.(rootPath, statuses)
      },
      [rootPath, onGitStatusesChange]
    )
  )
  // 目录行按子孙文件的状态聚合：只有一种状态时沿用，出现多种状态统一归为修改
  const directoryGitStatuses = useMemo(
    () => buildDirectoryGitStatuses(rootPath, git.statuses),
    [rootPath, git.statuses]
  )
  const [loadError, setLoadError] = useState<string | null>(null)
  // 根目录已被外部删除/重命名：树失效，展示提示并允许重试或重新打开文件夹
  const [rootMissing, setRootMissing] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const confirm = useConfirm()
  // 手动刷新进行中（防止重复触发）
  const [refreshing, setRefreshing] = useState(false)
  // 已发起过加载的目录集合（失败时移除，允许重试）
  const loadedDirsRef = useRef<Set<string>>(new Set())

  /** 把已加载目录同步给主进程：这是唯一会显示在树上的内容，只有它们需要磁盘监听 */
  const syncWatchedDirectories = useCallback((): void => {
    void window.api.setWatchedDirectories(Array.from(loadedDirsRef.current)).catch(() => undefined)
  }, [])

  // 新建弹窗：null 不显示；目标目录在打开弹窗时确定，避免弹窗期间选中态变化
  const [pendingCreate, setPendingCreate] = useState<PendingCreate | null>(null)
  // 树内选中态：与当前激活文件保持同步，但也可以选中目录（新建文件的目标目录）
  const [selectedEntry, setSelectedEntry] = useState<SelectedEntry | null>(() =>
    selectedPath ? { path: selectedPath, isDirectory: false } : null
  )
  // 上一次已同步的激活文件：外部激活文件变化时在渲染期间调整选中态
  // （React 推荐的「props 变化时调整 state」写法，避免 effect 内同步 setState 多渲染一轮）
  const [syncedSelectedPath, setSyncedSelectedPath] = useState(selectedPath)
  if (selectedPath !== syncedSelectedPath) {
    setSyncedSelectedPath(selectedPath)
    setSelectedEntry(selectedPath ? { path: selectedPath, isDirectory: false } : null)
  }
  // 树首次挂载时仅展开根目录（当前目录本身），子目录仍保持折叠按需懒加载
  const [initialOpenState] = useState<Record<string, boolean>>(() => ({ [rootPath]: true }))

  // 右键菜单：坐标 + 目标条目；target 为 null 表示文件树空白区域
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)

  /** 更新树内选中态：路径与类型都没变化时保留原引用，避免无谓重渲染 */
  const selectEntry = useCallback((next: SelectedEntry | null): void => {
    setSelectedEntry((prev) => {
      if (prev === next) {
        return prev
      }
      if (
        prev !== null &&
        next !== null &&
        prev.path === next.path &&
        prev.isDirectory === next.isDirectory
      ) {
        return prev
      }
      return next
    })
  }, [])

  // 待定位的目标路径：外部请求先加载其祖先目录，数据就绪后由 effect 展开并选中
  const [revealPending, setRevealPending] = useState<string | null>(null)

  // 名称搜索：查询词非空时，用主进程递归搜索的结果替换树数据，交由 react-arborist 过滤展示
  const [query, setQuery] = useState('')
  const [searchState, setSearchState] = useState<SearchState | null>(null)
  const searchSeqRef = useRef(0)
  const trimmedQuery = query.trim()
  const searchActive = trimmedQuery.length > 0
  // 当前查询词对应的结果；为空表示尚未产出（防抖或请求中，界面显示“搜索中”）
  const currentSearch = searchState && searchState.term === trimmedQuery ? searchState : null
  const searchPending = searchActive && currentSearch === null

  // 操作失败等临时提示自动消失
  useEffect(() => {
    if (!notice) {
      return
    }
    const timer = setTimeout(() => setNotice(null), NOTICE_TIMEOUT)
    return () => clearTimeout(timer)
  }, [notice])

  // 打开项目时读取根目录第一层，其余层级在展开时懒加载
  useEffect(() => {
    let cancelled = false
    window.api
      .readDirectory(rootPath)
      .then((entries) => {
        if (cancelled) {
          return
        }
        loadedDirsRef.current.add(rootPath)
        setTreeData((prev) => mergeFileNodes(prev, entries, deletedRef.current, rootPath))
        setLoadError(null)
        setRootMissing(false)
        syncWatchedDirectories()
      })
      .catch((reason: unknown) => {
        if (cancelled) {
          return
        }
        setTreeData([])
        setLoadError(extractErrorMessage(reason))
      })
    return () => {
      cancelled = true
    }
  }, [rootPath, syncWatchedDirectories])

  const loadChildren = useCallback(
    async (dirPath: string): Promise<void> => {
      // 防御内部根哨兵等非本项目路径的 id，避免误当目录去 scandir
      if (!isAtOrUnder(dirPath, rootPath)) {
        return
      }
      const loaded = loadedDirsRef.current
      if (loaded.has(dirPath)) {
        return
      }
      loaded.add(dirPath)
      try {
        const entries = await window.api.readDirectory(dirPath)
        setTreeData((prev) => injectChildren(prev, dirPath, entries, deletedRef.current))
        syncWatchedDirectories()
      } catch (reason) {
        loaded.delete(dirPath)
        setNotice(`读取目录失败：${extractErrorMessage(reason)}`)
      }
    },
    [rootPath, syncWatchedDirectories]
  )

  // 外部（编辑器标签）请求定位：自顶向下逐级加载目标的祖先目录，确保 react-arborist 数据里存在目标节点。
  // 依赖 revealRequest.nonce，同一路径重复点击也能重新触发。
  useEffect(() => {
    if (!revealRequest) {
      return
    }
    const target = revealRequest.path
    // 项目外或根目录本身无法在树中定位
    if (!isAtOrUnder(target, rootPath) || target === rootPath) {
      return
    }
    let cancelled = false
    void (async () => {
      const segments = relativePath(target, rootPath).split('/')
      let ancestor = rootPath
      // 只加载目录层（不含目标自身最后一段）；loadChildren 对已加载目录会短路
      for (let index = 0; index < segments.length - 1; index++) {
        if (cancelled) {
          return
        }
        ancestor = joinPath(ancestor, segments[index])
        await loadChildren(ancestor)
      }
      if (!cancelled) {
        setRevealPending(target)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [revealRequest, rootPath, loadChildren])

  // 树数据/尺寸就绪后：展开祖先、滚动并在目标可见后选中。就绪判定用全量 treeData（不能用 tree.get，见 hasNodeAtPath）。
  useEffect(() => {
    if (!revealPending || width <= 0 || height <= 0) {
      return
    }
    const tree = treeRef.current
    if (!tree || !hasNodeAtPath(treeData, revealPending)) {
      return
    }
    const target = revealPending
    // openParents 基于完整树逐级展开祖先目录（含折叠态）。
    tree.openParents(target)
    // 受控 selection 的 effect 只在 selection 属性变化时跑一次，那一刻折叠未展开、目标不可见→选中被丢弃。
    // scrollTo 内部会等待目标进入可见列表才 resolve，故在其后补一次 select，确保目标行处于选中态。
    void tree.scrollTo(target, 'center')?.then(() => {
      treeRef.current?.select(target, { focus: false, align: 'center' })
    })
    setRevealPending(null)
  }, [revealPending, treeData, width, height])

  // react-arborist 的 onToggle 在节点开合时都会触发，仅在首次展开时请求子项；
  // 搜索模式下子树已完整，无需懒加载
  const handleToggle = useCallback(
    (id: string): void => {
      // 折叠全部会对内部根哨兵（非真实路径）也触发 onToggle，需忽略：只加载 rootPath 及其子树下的目录
      if (searchActive || !isAtOrUnder(id, rootPath)) {
        return
      }
      void loadChildren(id)
    },
    [loadChildren, searchActive, rootPath]
  )

  /** 重新读取已加载目录的最新内容（重命名/移动/删除后刷新树；未加载目录在展开时会自然读到最新内容） */
  const refreshDirectory = useCallback(
    async (dirPath: string): Promise<void> => {
      if (!loadedDirsRef.current.has(dirPath)) {
        return
      }
      const entries = await window.api.readDirectory(dirPath)
      // 根目录不是树数据中的节点（树数据即根目录的子项），需直接合并到顶层
      if (dirPath === rootPath) {
        setTreeData((prev) => mergeFileNodes(prev, entries, deletedRef.current, rootPath))
      } else {
        setTreeData((prev) => injectChildren(prev, dirPath, entries, deletedRef.current))
      }
      syncWatchedDirectories()
    },
    [rootPath, syncWatchedDirectories]
  )

  /**
   * 批量重读已加载目录并合并到树上（手动刷新与磁盘变更推送共用）。
   * 读取失败的目录视为已被外部删除：移除其加载记录（节点由父目录的刷新结果剔除），再同步 watch 集合。
   */
  const refreshDirectories = useCallback(
    async (dirs: string[]): Promise<void> => {
      const targets = dirs.filter((dir) => loadedDirsRef.current.has(dir))
      if (targets.length === 0) {
        return
      }
      const results = await Promise.all(
        targets.map(async (dir) => {
          try {
            return { dir, entries: await window.api.readDirectory(dir) }
          } catch {
            return { dir, entries: null }
          }
        })
      )
      // 根目录被外部删除/重命名：清空树与全部懒加载记录，切换到失效提示
      const rootResult = results.find((result) => result.dir === rootPath)
      if (rootResult && rootResult.entries === null) {
        loadedDirsRef.current.clear()
        setTreeData([])
        setLoadError(null)
        setRootMissing(true)
        syncWatchedDirectories()
        return
      }
      for (const { dir, entries } of results) {
        if (entries === null) {
          loadedDirsRef.current.delete(dir)
        }
      }
      setTreeData((prev) => {
        let next = prev
        for (const { dir, entries } of results) {
          if (entries === null) {
            continue
          }
          next =
            dir === rootPath
              ? mergeFileNodes(next, entries, deletedRef.current, rootPath)
              : injectChildren(next, dir, entries, deletedRef.current)
        }
        return next
      })
      syncWatchedDirectories()
    },
    [rootPath, syncWatchedDirectories]
  )

  /** 手动刷新：重新读取根目录与所有已加载目录的最新内容（外部工具改动磁盘后同步树） */
  const handleRefresh = useCallback(async (): Promise<void> => {
    if (refreshing) {
      return
    }
    setRefreshing(true)
    try {
      // 根目录曾失效或读取失败：手动刷新时先重试根目录（目录可能已被重新创建）
      if (rootMissing || loadError !== null) {
        try {
          const entries = await window.api.readDirectory(rootPath)
          loadedDirsRef.current.add(rootPath)
          setTreeData((prev) => mergeFileNodes(prev, entries, deletedRef.current, rootPath))
          setRootMissing(false)
          setLoadError(null)
          syncWatchedDirectories()
        } catch (reason) {
          const message = extractErrorMessage(reason)
          if (loadError !== null) {
            setLoadError(message)
          } else {
            setNotice(`当前目录仍不可用：${message}`)
          }
        }
        return
      }
      await refreshDirectories(Array.from(loadedDirsRef.current))
      // Git 标记与磁盘内容一起刷新，不必等下一个自动检测周期
      void window.api.refreshGitStatus().catch(() => undefined)
    } finally {
      setRefreshing(false)
    }
  }, [refreshing, refreshDirectories, rootMissing, loadError, rootPath, syncWatchedDirectories])

  /** 磁盘变更的自动刷新指向最新的 refreshDirectories：避免订阅随依赖反复重建 */
  const autoRefreshRef = useRef(refreshDirectories)
  useEffect(() => {
    autoRefreshRef.current = refreshDirectories
  }, [refreshDirectories])

  // 磁盘变更（终端、其他编辑器等外部写入）：主进程只推送已加载目录，重读后即可反映条目增删。
  // 未展开目录不在监听集合内，展开时会自然读到最新内容。
  useEffect(() => {
    const unsubscribe = window.api.onDirectoriesChanged(({ dirs }) => {
      const targets = dirs.filter((dir) => isAtOrUnder(dir, rootPath))
      if (targets.length > 0) {
        void autoRefreshRef.current(targets)
        // 外部写入（终端、其他编辑器）同样会改变 Git 状态，立即重新检测一次
        void window.api.refreshGitStatus().catch(() => undefined)
      }
    })
    return () => {
      unsubscribe()
      // 切换或关闭项目时清掉本窗口的 watcher，避免继续为旧项目推送变更
      void window.api.clearWatchedDirectories().catch(() => undefined)
    }
  }, [rootPath])

  /**
   * 新建目标目录：选中的是目录 → 该目录下；选中的是文件 → 该文件的同级目录；
   * 没有任何选中条目时回退到根目录。
   */
  const getCreateTargetDir = useCallback((): string => {
    return selectedEntry ? resolveCreateTargetDir(selectedEntry) : rootPath
  }, [selectedEntry, rootPath])

  /** 打开新建弹窗：targetDir 缺省时按当前选中条目推导（工具栏与空白区域右键共用） */
  const startCreate = useCallback(
    (kind: PendingCreate['kind'], targetDir?: string): void => {
      if (searchActive) {
        return
      }
      setPendingCreate({ kind, targetDir: targetDir ?? getCreateTargetDir() })
    },
    [searchActive, getCreateTargetDir]
  )

  const handleNewFile = useCallback((): void => {
    startCreate('file')
  }, [startCreate])

  const handleNewFolder = useCallback((): void => {
    startCreate('folder')
  }, [startCreate])

  /** 折叠所有：收起全部子目录，仅保留根目录（当前目录）展开 */
  const handleCollapseAll = useCallback((): void => {
    const tree = treeRef.current
    if (!tree) {
      return
    }
    tree.closeAll()
    tree.open(rootPath)
  }, [rootPath])

  /** 弹窗确认：在目标目录创建空文件/空目录，刷新并尽量展开定位；文件则直接在编辑器打开 */
  const submitCreate = useCallback(
    async (name: string): Promise<void> => {
      if (!pendingCreate) {
        return
      }
      const { kind, targetDir } = pendingCreate
      const isDirectory = kind === 'folder'
      try {
        const entry = await window.api.createEntry(targetDir, name, isDirectory)
        await refreshDirectory(targetDir)
        // 目标目录从未展开过时 refreshDirectory 会短路，这里补一次懒加载，
        // 新条目才能进入树数据并由 reveal effect 展开定位
        await loadChildren(targetDir)
        // 新条目可能位于折叠层级：等树数据刷新后由 reveal effect 展开祖先、滚动并选中
        setRevealPending(entry.path)
        if (!isDirectory) {
          onSelectFile(entry.path)
        }
      } catch (reason) {
        setNotice(`创建失败：${extractErrorMessage(reason)}`)
      } finally {
        setPendingCreate(null)
      }
    },
    [pendingCreate, refreshDirectory, loadChildren, onSelectFile]
  )

  /** 拖拽移动：先经应用内确认框确认，确认后才落盘；react-arborist 已拦截拖入自身子树，搜索模式下拖拽被禁用 */
  const handleMove = useCallback(
    async ({ dragIds, parentId }: MoveArgs<FileNode>): Promise<void> => {
      const targetDir = parentId ?? rootPath
      for (const dragId of dragIds) {
        if (dragId === rootPath) {
          continue // 根目录（当前目录）不可移动
        }
        const targetPath = joinPath(targetDir, basename(dragId))
        if (targetPath === dragId) {
          continue // 位置未变（如同层排序：本实现按名称排序，不支持手动排序）
        }
        try {
          const isDirectory = treeRef.current?.get(dragId)?.data.isDirectory ?? false
          const kind = isDirectory ? '目录' : '文件'
          const choice = await confirm({
            title: '移动确认',
            message: `确定要移动${kind}「${basename(dragId)}」吗？`,
            detail: isDirectory
              ? `该目录及其全部内容将移动到：\n${targetPath}`
              : `目标位置：\n${targetPath}`,
            actions: [
              { label: '取消', value: 'cancel' },
              { label: '移动', value: 'move', primary: true }
            ]
          })
          // 取消时不落盘，树数据未变，界面自然回到原位
          if (choice !== 'move') {
            return
          }
          await onBeforeEntryMove(dragId)
          await window.api.moveEntry(dragId, targetPath)
          await refreshDirectory(dirname(dragId))
          await refreshDirectory(targetDir)
          onEntryMoved(dragId, targetPath)
          // 被移动的是当前选中条目（或其祖先）时，选中态跟到新路径
          if (selectedEntry && isAtOrUnder(selectedEntry.path, dragId)) {
            selectEntry({
              ...selectedEntry,
              path: targetPath + selectedEntry.path.slice(dragId.length)
            })
          }
        } catch (reason) {
          setNotice(`移动失败：${extractErrorMessage(reason)}`)
          return
        }
      }
    },
    [
      confirm,
      rootPath,
      onBeforeEntryMove,
      onEntryMoved,
      refreshDirectory,
      selectedEntry,
      selectEntry
    ]
  )

  /** 重命名：失败信息就地提示，本处理器不抛错（tree.submit 会等待其完成并退出编辑态） */
  const handleRename = useCallback(
    async ({ id, name }: RenameArgs<FileNode>): Promise<void> => {
      if (id === rootPath) {
        return // 根目录（当前目录）不允许重命名
      }
      const newName = name.trim()
      if (!newName || newName === basename(id)) {
        return
      }
      if (newName.includes('/') || newName.includes('\\')) {
        setNotice('名称不能包含路径分隔符')
        return
      }
      const parentDir = dirname(id)
      const targetPath = joinPath(parentDir, newName)
      try {
        await onBeforeEntryMove(id)
        await window.api.moveEntry(id, targetPath)
        await refreshDirectory(parentDir)
        onEntryMoved(id, targetPath)
        // 重命名的是当前选中条目（或其祖先）时，选中态跟到新路径
        if (selectedEntry && isAtOrUnder(selectedEntry.path, id)) {
          selectEntry({ ...selectedEntry, path: targetPath + selectedEntry.path.slice(id.length) })
        }
      } catch (reason) {
        setNotice(`重命名失败：${extractErrorMessage(reason)}`)
      }
    },
    [rootPath, onBeforeEntryMove, onEntryMoved, refreshDirectory, selectedEntry, selectEntry]
  )

  /** 选中变化：目录与文件都记录，供工具栏/空白区域右键推导新建位置 */
  const handleSelect = useCallback(
    (nodes: NodeApi<FileNode>[]): void => {
      const node = nodes[0]
      selectEntry(
        node
          ? {
              path: node.data.path,
              isDirectory: node.data.isDirectory,
              gitDeleted: node.data.gitDeleted
            }
          : null
      )
    },
    [selectEntry]
  )

  /** 激活行（左键单击、空格）：文件在编辑器中打开；目录的展开/折叠由行点击处理 */
  const handleActivate = useCallback(
    (node: NodeApi<FileNode>): void => {
      if (!node.data.isDirectory) {
        onSelectFile(node.data.path)
      }
    },
    [onSelectFile]
  )

  // F2 重命名选中的节点（Enter 重命名为 react-arborist 内置行为）
  const handleKeyDown = useCallback((event: React.KeyboardEvent): void => {
    if (event.key !== 'F2') {
      return
    }
    const tree = treeRef.current
    const node = tree?.focusedNode ?? tree?.mostRecentNode
    if (node && node.isEditable) {
      event.preventDefault()
      void node.edit()
    }
  }, [])

  /** 打开条目右键菜单：先选中该条目（目录/文件），坐标贴近鼠标，贴边修正由 ContextMenu 完成 */
  const openContextMenu = useCallback(
    (event: React.MouseEvent, data: FileNode): void => {
      event.preventDefault()
      // 阻止冒泡到空白区域处理器，避免同时弹出两个菜单
      event.stopPropagation()
      const node = treeRef.current?.get(data.path)
      if (node) {
        node.select()
      } else {
        selectEntry({
          path: data.path,
          isDirectory: data.isDirectory,
          gitDeleted: data.gitDeleted
        })
      }
      setContextMenu({
        x: event.clientX,
        y: event.clientY,
        target: {
          path: data.path,
          isDirectory: data.isDirectory,
          gitDeleted: data.gitDeleted
        }
      })
    },
    [selectEntry]
  )

  /**
   * 空白区域右键：先清除当前选中条目，再弹出「新建文件 / 新建文件夹」菜单；
   * 选中清空后 getCreateTargetDir 自然回退到项目根目录。
   */
  const handleBlankContextMenu = useCallback(
    (event: React.MouseEvent): void => {
      if (rootMissing || loadError !== null) {
        return
      }
      const target = event.target
      if (target instanceof Element && target.closest('[role="treeitem"]')) {
        return
      }
      event.preventDefault()
      // 右键空白处表示不针对任何条目：清除行选中，新建位置回退到根目录
      selectEntry(null)
      treeRef.current?.deselectAll()
      setContextMenu({ x: event.clientX, y: event.clientY, target: null })
    },
    [rootMissing, loadError, selectEntry]
  )

  /** 菜单操作：重命名（复用行内编辑；节点可能因刷新失效，按路径回查） */
  const handleMenuRename = useCallback((targetPath: string): void => {
    const node = treeRef.current?.get(targetPath)
    if (node && node.isEditable) {
      void node.edit()
    }
  }, [])

  /** 菜单操作：删除（先应用内确认；确认后刷新父目录并通知外部清理编辑状态） */
  const handleMenuDelete = useCallback(
    async (targetPath: string): Promise<void> => {
      const isDirectory = treeRef.current?.get(targetPath)?.data.isDirectory ?? false
      const kind = isDirectory ? '目录' : '文件'
      const choice = await confirm({
        title: '删除确认',
        message: `确定要删除${kind}「${basename(targetPath)}」吗？`,
        detail: isDirectory
          ? '该目录及其全部内容将被永久删除，且无法恢复。'
          : '该文件将被永久删除，且无法恢复。',
        actions: [
          { label: '取消', value: 'cancel' },
          { label: '删除', value: 'delete', primary: true }
        ]
      })
      if (choice !== 'delete') {
        return
      }
      try {
        await window.api.deleteEntry(targetPath)
        // 清除被删目录的加载记录，避免重建同名目录后不再触发懒加载
        for (const dir of loadedDirsRef.current) {
          if (isAtOrUnder(dir, targetPath)) {
            loadedDirsRef.current.delete(dir)
          }
        }
        await refreshDirectory(dirname(targetPath))
        onEntryDeleted(targetPath)
        // 被删除的条目（或其祖先）正在选中时，清空选中态，避免新建目标指向已不存在的路径
        if (selectedEntry && isAtOrUnder(selectedEntry.path, targetPath)) {
          selectEntry(null)
        }
      } catch (reason) {
        setNotice(`删除失败：${extractErrorMessage(reason)}`)
      }
    },
    [confirm, refreshDirectory, onEntryDeleted, selectedEntry, selectEntry]
  )

  /** 菜单操作：在系统文件资源管理器中打开所在目录并选中条目（搜索模式与根目录也可用，纯只读不改动磁盘） */
  const handleMenuReveal = useCallback(async (targetPath: string): Promise<void> => {
    try {
      await window.api.revealEntry(targetPath)
    } catch (reason) {
      setNotice(`打开文件资源管理器失败：${extractErrorMessage(reason)}`)
    }
  }, [])

  // 查询词变化：防抖后请求主进程递归搜索，并构造“命中条目 + 祖先目录”的子树
  useEffect(() => {
    if (!searchActive) {
      searchSeqRef.current += 1 // 使在途请求失效，避免清除查询后旧结果回填
      return
    }
    const timer = setTimeout(() => {
      const seq = ++searchSeqRef.current
      window.api
        .searchFiles(rootPath, trimmedQuery, SEARCH_RESULT_LIMIT)
        .then((result) => {
          if (seq !== searchSeqRef.current) {
            return
          }
          setSearchState({
            term: trimmedQuery,
            entries: buildSearchTree(rootPath, result.entries),
            truncated: result.truncated,
            error: null
          })
        })
        .catch((reason: unknown) => {
          if (seq !== searchSeqRef.current) {
            return
          }
          setSearchState({
            term: trimmedQuery,
            entries: [],
            truncated: false,
            error: extractErrorMessage(reason)
          })
        })
    }, SEARCH_DEBOUNCE)
    return () => clearTimeout(timer)
  }, [searchActive, trimmedQuery, rootPath])

  let searchStateText: string | null = null
  if (searchPending) {
    searchStateText = '搜索中…'
  } else if (currentSearch) {
    if (currentSearch.error) {
      searchStateText = `搜索失败：${currentSearch.error}`
    } else if (currentSearch.entries.length === 0) {
      searchStateText = '没有匹配的结果'
    }
  }

  // 右键菜单条目（数据驱动）：空白区域只提供新建入口；条目菜单额外提供发送给 AI、
  // 重命名/删除等操作（受搜索模式与根目录限制）
  let contextMenuEntries: ContextMenuEntry[] = []
  if (contextMenu) {
    const target = contextMenu.target
    if (target === null) {
      const createDisabled = searchActive || rootMissing
      const createDisabledReason = searchActive ? '搜索模式下不可用' : '当前目录已不可用'
      contextMenuEntries = [
        {
          id: 'new-file',
          label: '新建文件',
          disabled: createDisabled,
          disabledReason: createDisabledReason,
          onSelect: () => startCreate('file')
        },
        {
          id: 'new-folder',
          label: '新建文件夹',
          disabled: createDisabled,
          disabledReason: createDisabledReason,
          onSelect: () => startCreate('folder')
        },
        null,
        {
          id: 'refresh',
          label: '刷新',
          onSelect: () => void handleRefresh()
        }
      ]
    } else {
      const targetPath = target.path
      const isRootTarget = targetPath === rootPath
      const opDisabled = searchActive || isRootTarget
      const opDisabledReason = searchActive
        ? '搜索模式下不可用'
        : isRootTarget
          ? '当前目录不支持该操作'
          : undefined
      // 新建入口只对目录提供：文件右键不出现新建菜单（空白区域右键另有入口）
      const createDisabled = searchActive || target.gitDeleted === true
      const createDisabledReason = searchActive ? '搜索模式下不可用' : '该目录已删除，不能在此新建'
      const createEntries: ContextMenuEntry[] = target.isDirectory
        ? [
            {
              id: 'new-file',
              label: '新建文件',
              disabled: createDisabled,
              disabledReason: createDisabledReason,
              onSelect: () => startCreate('file', targetPath)
            },
            {
              id: 'new-folder',
              label: '新建文件夹',
              disabled: createDisabled,
              disabledReason: createDisabledReason,
              onSelect: () => startCreate('folder', targetPath)
            },
            null
          ]
        : []
      contextMenuEntries = [
        ...createEntries,
        {
          id: 'reveal',
          label: '在文件资源管理器中显示',
          onSelect: () => void handleMenuReveal(targetPath)
        },
        null,
        {
          id: 'send-to-ai',
          label: '发送给 AI',
          onSelect: () => onSendToAi(targetPath, target.isDirectory)
        },
        null,
        {
          id: 'copy-path',
          label: '复制绝对路径',
          onSelect: () => void navigator.clipboard.writeText(targetPath)
        },
        {
          id: 'copy-relative-path',
          label: '复制相对路径',
          disabled: isRootTarget,
          disabledReason: '当前目录没有相对路径',
          onSelect: () =>
            void navigator.clipboard.writeText(relativePathNative(targetPath, rootPath))
        },
        null,
        {
          id: 'open-in-terminal',
          label: '在终端中打开',
          // 文件取其所在目录；被 Git 补出来的已删除目录磁盘上已不存在，pty 无法在其中启动
          disabled: target.isDirectory && target.gitDeleted === true,
          disabledReason: '该目录已删除，不能在此打开终端',
          onSelect: () => onOpenInTerminal(target.isDirectory ? targetPath : dirname(targetPath))
        },
        null,
        {
          id: 'rename',
          label: '重命名',
          disabled: opDisabled,
          disabledReason: opDisabledReason,
          onSelect: () => handleMenuRename(targetPath)
        },
        {
          id: 'delete',
          label: '删除',
          disabled: opDisabled,
          disabledReason: opDisabledReason,
          onSelect: () => void handleMenuDelete(targetPath)
        }
      ]
    }
  }

  // 非搜索模式：把「当前目录」本身作为树的根节点，其内容挂在下面（根节点 id 即 rootPath）
  const rootTreeData = useMemo<FileNode[]>(
    () => [{ name: basename(rootPath), path: rootPath, isDirectory: true, children: treeData }],
    [rootPath, treeData]
  )

  const rootToolbar = (
    <>
      <ToolbarButton
        label="新建文件"
        disabled={searchActive || rootMissing}
        disabledReason={rootMissing ? '当前目录已不可用' : '搜索模式下不可用'}
        onClick={handleNewFile}
      >
        <FilePlus className="size-3.5" />
      </ToolbarButton>
      <ToolbarButton
        label="新建文件夹"
        disabled={searchActive || rootMissing}
        disabledReason={rootMissing ? '当前目录已不可用' : '搜索模式下不可用'}
        onClick={handleNewFolder}
      >
        <FolderPlus className="size-3.5" />
      </ToolbarButton>
      <ToolbarButton label="刷新文件树" disabled={refreshing} onClick={() => void handleRefresh()}>
        <RotateCw className="size-3.5" />
      </ToolbarButton>
      <ToolbarButton
        label="折叠所有"
        disabled={searchActive}
        disabledReason="搜索模式下不可用"
        onClick={handleCollapseAll}
      >
        <ChevronsDownUp className="size-3.5" />
      </ToolbarButton>
    </>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* 搜索输入与逻辑暂时保留，仅不展示搜索入口 */}
      <input
        type="text"
        className="hidden"
        value={query}
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => setQuery(event.target.value)}
      />
      {notice ? (
        <p className="m-0 shrink-0 border-b border-line bg-[color-mix(in_srgb,var(--error)_12%,transparent)] px-2.5 py-1 break-all text-danger">
          {notice}
        </p>
      ) : null}
      {currentSearch?.truncated ? (
        <p className="m-0 shrink-0 border-b border-line px-2.5 py-1 text-dim">
          仅显示前 {SEARCH_RESULT_LIMIT} 个匹配，请细化关键词
        </p>
      ) : null}
      <div
        ref={listRef}
        className="relative min-h-0 flex-1 overflow-hidden py-1.5"
        onKeyDown={handleKeyDown}
        onContextMenu={handleBlankContextMenu}
      >
        {rootMissing ? (
          <div className="mx-3 my-4 flex flex-col items-start gap-2">
            <p className="m-0 break-all leading-[1.6] text-danger">
              当前目录已不可用：可能已被删除、重命名，或没有访问权限。
            </p>
            <div className="flex items-center gap-2">
              <Button type="button" size="xs" onClick={() => void handleRefresh()}>
                重试
              </Button>
              {onReopenProject ? (
                <Button type="button" size="xs" variant="outline" onClick={onReopenProject}>
                  打开其他文件夹
                </Button>
              ) : null}
            </div>
          </div>
        ) : loadError ? (
          <div className="mx-3 my-4 flex flex-col items-start gap-2">
            <p className="m-0 break-all leading-[1.6] text-danger">无法读取目录：{loadError}</p>
            <div className="flex items-center gap-2">
              <Button type="button" size="xs" onClick={() => void handleRefresh()}>
                重试
              </Button>
              {onReopenProject ? (
                <Button type="button" size="xs" variant="outline" onClick={onReopenProject}>
                  打开其他文件夹
                </Button>
              ) : null}
            </div>
          </div>
        ) : width > 0 && height > 0 ? (
          <DirtyPathsContext.Provider value={dirtyPaths}>
            <OpenContextMenuContext.Provider value={openContextMenu}>
              <RootToolbarContext.Provider value={{ rootPath, toolbar: rootToolbar }}>
                <GitStatusContext.Provider value={git.statuses}>
                  <DirectoryGitStatusContext.Provider value={directoryGitStatuses}>
                    <Tree<FileNode>
                      ref={treeRef}
                      data={searchActive ? (currentSearch?.entries ?? []) : rootTreeData}
                      idAccessor="path"
                      childrenAccessor="children"
                      width={width}
                      height={height}
                      rowHeight={ROW_HEIGHT}
                      indent={INDENT}
                      // 目录默认折叠：懒加载下展开时才请求子项（react-arborist 默认值为 true，会导致首次点击只折叠不展开）
                      openByDefault={false}
                      initialOpenState={initialOpenState}
                      searchTerm={searchActive ? trimmedQuery : undefined}
                      disableDrag={(data: FileNode) => searchActive || data.path === rootPath}
                      disableEdit={(data: FileNode) => searchActive || data.path === rootPath}
                      disableMultiSelection
                      selection={selectedEntry?.path ?? undefined}
                      onMove={handleMove}
                      onRename={handleRename}
                      onToggle={handleToggle}
                      onSelect={handleSelect}
                      onActivate={handleActivate}
                      aria-label="项目文件树"
                    >
                      {TreeNode}
                    </Tree>
                  </DirectoryGitStatusContext.Provider>
                </GitStatusContext.Provider>
              </RootToolbarContext.Provider>
            </OpenContextMenuContext.Provider>
          </DirtyPathsContext.Provider>
        ) : null}
        {!loadError && searchStateText ? (
          <p className="pointer-events-none absolute inset-0 m-0 flex items-center justify-center bg-[color-mix(in_srgb,var(--bg)_72%,transparent)] p-4 text-center text-dim">
            {searchStateText}
          </p>
        ) : null}
      </div>
      {contextMenu ? (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          entries={contextMenuEntries}
          onClose={() => setContextMenu(null)}
        />
      ) : null}
      {pendingCreate ? (
        <PromptDialog
          title={pendingCreate.kind === 'folder' ? '新建文件夹' : '新建文件'}
          placeholder={pendingCreate.kind === 'folder' ? '文件夹名称' : '文件名称（含扩展名）'}
          confirmLabel="创建"
          onConfirm={(name) => void submitCreate(name)}
          onCancel={() => setPendingCreate(null)}
        />
      ) : null}
    </div>
  )
}
