/** FileTree 组件的对外类型定义 */

import type { MoveHandler, RenameHandler } from 'react-arborist'
import type { FileEntry } from '@shared/files/types'
import type { GitFileStatus } from '@shared/git/types'

/** 文件树节点：以绝对路径为唯一标识；目录的 children 初始为空数组表示尚未加载 */
export interface FileNode extends FileEntry {
  children?: FileNode[]
  /** 由 Git 状态补出的节点：磁盘上已删除，但仓库里仍记录着它，需要继续显示 */
  gitDeleted?: boolean
}

export interface FileTreeProps {
  /** 项目根目录绝对路径（变化时组件以 key 重挂载，全部状态自然重置） */
  rootPath: string
  /** 当前在编辑器中打开的文件路径（树内选中态默认跟随它，也可以另外选中目录） */
  selectedPath: string | null
  /** 有未保存修改的文件路径集合（显示脏标记圆点） */
  dirtyPaths: ReadonlySet<string>
  /** 激活文件（左键单击/空格）：把绝对路径交给外部在编辑器中打开 */
  onSelectFile: (path: string) => void
  /** 条目被重命名/移动前调用（例如先把脏缓冲区落盘）；抛错则中止本次操作 */
  onBeforeEntryMove: (path: string) => Promise<void>
  /** 条目重命名/移动完成后调用（oldPath → newPath） */
  onEntryMoved: (oldPath: string, newPath: string) => void
  /** 条目删除完成后调用（path 为被删除的条目路径） */
  onEntryDeleted: (path: string) => void
  /** 把文件或目录作为上下文发送给 AI（添加到右侧输入区）；目录只提供路径与类型 */
  onSendToAi: (path: string, isDirectory: boolean) => void
  /**
   * 在命令行面板里为目标条目打开一个终端：目录用自身，文件用其所在目录。
   * 由外部展开面板并在该目录新建终端会话。
   */
  onOpenInTerminal: (directory: string) => void
  /**
   * Git 状态快照变化时上报给 App（root 为快照所属工作区）：
   * 编辑器页签等界面复用同一份状态，避免重复订阅主进程。
   */
  onGitStatusesChange?: (rootPath: string, statuses: ReadonlyMap<string, GitFileStatus>) => void
  /** 当前项目目录已失效（被删除/重命名）或无法读取时，请求重新选择文件夹 */
  onReopenProject?: () => void
  /**
   * 外部（编辑器标签）请求在文件树中定位某文件：路径 + 递增信号。
   * 每次 nonce 变化触发一次定位，同一路径重复请求也能生效。
   */
  revealRequest?: { path: string; nonce: number } | null
}

/** react-arborist 处理器为函数类型，取参数对象类型便于解构 */
export type MoveArgs<T> = Parameters<MoveHandler<T>>[0]
export type RenameArgs<T> = Parameters<RenameHandler<T>>[0]

/** 名称搜索的结果状态（term 记录对应的查询词，与当前输入不一致时视为尚未产出结果） */
export interface SearchState {
  term: string
  entries: FileNode[]
  truncated: boolean
  /** 失败原因；null 表示搜索成功 */
  error: string | null
}

/** 文件树中当前选中的条目：目录用于「新建到该目录」，文件用于「新建到同级目录」 */
export interface SelectedEntry {
  path: string
  isDirectory: boolean
  /** 由 Git 状态补出的已删除条目（磁盘上已不存在），此时不允许在其内部新建 */
  gitDeleted?: boolean
}

/** 右键菜单状态：显示坐标（视口坐标系）+ 目标；target 为 null 表示文件树的空白区域 */
export interface ContextMenuState {
  x: number
  y: number
  target: SelectedEntry | null
}
