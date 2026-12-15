/**
 * preload 暴露给渲染进程的 API 契约（window.api）。
 * 这里只声明“渲染进程能调用什么”，形状必须与 preload/index.ts 里的实现对象一致；
 * 各域的数据结构放在同级目录的 xxx/types.ts，通道名放在各自的 events.ts。
 */
import type { AiAPI } from './ai/types'
import type { AiRuntimeSettings } from './ai/settings'
import type { AppInfo } from './app/types'
import type { BrowserAPI } from './browser/types'
import type {
  ContentSearchMatch,
  ContentSearchResult,
  DirectoriesChangedEvent,
  FileEntry,
  FileStat,
  FilesChangedEvent,
  ReplaceResult,
  SearchOptions,
  SearchResult,
  TextStreamChunk,
  TextStreamOpenResult,
  TextWriteOpenResult
} from './files/types'
import type { TextEncodingId } from './files/encoding'
import type { FileSettings } from './files/settings'
import type { GitSettings } from './git/settings'
import type { GitStatusSnapshot, GitVersionInfo } from './git/types'
import type {
  ModelConfig,
  ModelConfigInput,
  ModelImportResult,
  RemoteModelListRequest
} from './model-config/types'
import type { McpProbeResult, McpServerConfig, McpServerInput, McpServerView } from './mcp/types'
import type { MemoryEntry, MemoryFilter, MemoryInput } from './memory/types'
import type { MemoryRuntimeSettings } from './memory/settings'
import type { SkillImportResult, SkillInstallTarget, SkillSource, SkillView } from './skills/types'
import type { TerminalSettings } from './terminal/settings'
import type {
  TerminalCreateResult,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalOpenedEvent
} from './terminal/types'
import type { ImportedTheme, ThemeImportResult } from './theme/types'
import type { EditorTabsSnapshot, RecentProject } from './workspace/types'

/** 经 preload contextBridge 暴露给渲染进程的能力（白名单方法） */
export interface ScoderAPI {
  /** 弹出系统目录选择框；用户取消时返回 null */
  openProjectDirectory: () => Promise<string | null>
  /** 读取目录单层内容（目录在前、名称升序），供文件树懒加载 */
  readDirectory: (dirPath: string) => Promise<FileEntry[]>
  /** 读取文本文件内容；二进制文件会抛错。encoding 缺省时自动识别 */
  readFile: (filePath: string, encoding?: TextEncodingId) => Promise<string>
  /** 打开文本读取流：编辑器按块拉取并增量灌入 model，不受单字符串长度上限约束 */
  openTextStream: (filePath: string, encoding?: TextEncodingId) => Promise<TextStreamOpenResult>
  /** 拉取下一块文本；逐个 await 形成天然背压 */
  readTextStreamChunk: (streamId: string) => Promise<TextStreamChunk>
  /** 释放尚未读完的流（切换文件、出错时调用）；已读完的会话无需释放 */
  closeTextStream: (streamId: string) => Promise<void>
  /** 打开写入流：在同目录建临时文件，按 encoding 编码后分块保存 */
  openWriteStream: (filePath: string, encoding?: TextEncodingId) => Promise<TextWriteOpenResult>
  /** 向写入流追加一块文本（按打开时记录的编码写入） */
  appendWriteChunk: (writeId: string, text: string) => Promise<void>
  /** 完成写入：fsync 后原子替换目标文件（保留原权限） */
  finishWriteStream: (writeId: string) => Promise<void>
  /** 放弃写入：关闭并删除临时文件，目标文件保持不变 */
  abortWriteStream: (writeId: string) => Promise<void>
  /** 读取文件大小并采样文件头（不读全文）；不存在或不是普通文件时返回 null */
  statFile: (filePath: string) => Promise<FileStat | null>
  /** 读取文件限制（编辑器可打开的最大文件体积等） */
  getFileSettings: () => Promise<FileSettings>
  /** 保存文件限制；校验不通过时整份拒绝并抛错 */
  saveFileSettings: (input: FileSettings) => Promise<FileSettings>
  /**
   * 读取文件原始字节，供图片/音视频等二进制预览；超过体积上限时抛错。
   */
  readFileBytes: (filePath: string) => Promise<Uint8Array<ArrayBuffer>>
  /** 在 dirPath 下创建空文件（isDirectory 为 false）或空目录，返回新建条目；名称非法或已存在时报错 */
  createEntry: (dirPath: string, name: string, isDirectory: boolean) => Promise<FileEntry>
  /** 重命名/拖拽移动文件或目录到目标绝对路径；目标已存在时报错 */
  moveEntry: (sourcePath: string, targetPath: string) => Promise<void>
  /** 删除文件或目录（目录递归删除）；确认由渲染进程的应用内对话框完成 */
  deleteEntry: (targetPath: string) => Promise<void>
  /** 在系统文件资源管理器中打开所在目录并选中该条目；路径不存在时报错 */
  revealEntry: (targetPath: string) => Promise<void>
  /** 以 rootPath 为根递归搜索名称包含关键词的条目（跳过噪音目录），最多返回 limit 条 */
  searchFiles: (
    rootPath: string,
    query: string,
    limit?: number,
    options?: SearchOptions
  ) => Promise<SearchResult>
  /** 在项目文本文件中按固定字符串或正则表达式搜索内容。 */
  searchFileContents: (
    rootPath: string,
    query: string,
    options: SearchOptions
  ) => Promise<ContentSearchResult>
  /** 替换当前内容搜索结果所在行的匹配；只写入实际命中的项目文件。 */
  replaceFileContents: (
    rootPath: string,
    query: string,
    replacement: string,
    options: SearchOptions,
    matches: ContentSearchMatch[]
  ) => Promise<ReplaceResult>
  /**
   * 同步需要监听的目录集合（已加载/展开的目录，全量替换）：
   * 目录内条目增删或改名时主进程通过 onDirectoriesChanged 推送该目录。
   */
  setWatchedDirectories: (dirs: string[]) => Promise<void>
  /** 停止监听当前窗口的全部目录（切换或关闭项目时调用） */
  clearWatchedDirectories: () => Promise<void>
  /** 订阅目录条目变化事件（只报告目录，需由渲染进程重读最新条目）；返回取消订阅函数 */
  onDirectoriesChanged: (callback: (event: DirectoriesChangedEvent) => void) => () => void
  /**
   * 同步需要监听的文件集合（编辑器已打开/已缓存的文件，全量替换）：
   * 文件内容被外部修改或被原子替换时主进程通过 onFilesChanged 推送路径。
   */
  setWatchedFiles: (paths: string[]) => Promise<void>
  /** 订阅打开文件的磁盘变化事件（自身保存也会触发，需用 stat 基线排除）；返回取消订阅函数 */
  onFilesChanged: (callback: (event: FilesChangedEvent) => void) => () => void
  /** 创建终端会话（在 cwd 中启动系统 shell，cwd 为 null 时用用户主目录），返回会话 id 与实际启动的 shell */
  createTerminal: (cwd: string | null, cols: number, rows: number) => Promise<TerminalCreateResult>
  /** 向终端会话写入用户输入（fire-and-forget，不等待回执） */
  writeTerminal: (id: number, data: string) => void
  /** 调整终端会话的列数/行数（pty 会向 shell 发送窗口变化信号） */
  resizeTerminal: (id: number, cols: number, rows: number) => void
  /** 销毁终端会话（杀死 shell 进程） */
  disposeTerminal: (id: number) => Promise<void>
  /** 订阅终端输出事件；返回取消订阅函数 */
  onTerminalData: (callback: (event: TerminalDataEvent) => void) => () => void
  /** 订阅终端退出事件；返回取消订阅函数 */
  onTerminalExit: (callback: (event: TerminalExitEvent) => void) => () => void
  /** 订阅主进程打开的终端会话（AI 常驻终端）；返回取消订阅函数 */
  onTerminalOpened: (callback: (event: TerminalOpenedEvent) => void) => () => void
  /** 读取当前窗口仍然存活的终端会话（界面重载后恢复页签） */
  listTerminals: () => Promise<TerminalOpenedEvent[]>
  /** 读取终端设置（PowerShell 7 路径；空字符串表示使用系统自带 5.1） */
  getTerminalSettings: () => Promise<TerminalSettings>
  /** 保存终端设置；路径非法时整份拒绝并抛错 */
  saveTerminalSettings: (input: TerminalSettings) => Promise<TerminalSettings>
  /** 自动探测 PATH / 常见安装目录中的 pwsh.exe；没有探测到时返回 null */
  detectPowerShellPath: () => Promise<string | null>
  /** 实际启动选中路径的 PowerShell 并返回版本号；无法运行时抛错 */
  testPowerShellPath: (filePath: string) => Promise<string>
  /** 在系统浏览器中打开 PowerShell 官方下载页 */
  openPowerShellDownload: () => Promise<void>
  /** 读取 Git 设置（可执行文件路径；空字符串表示自动使用 PATH 上的 git） */
  getGitSettings: () => Promise<GitSettings>
  /** 保存 Git 设置；路径非法时整份拒绝并抛错 */
  saveGitSettings: (input: GitSettings) => Promise<GitSettings>
  /** 自动探测 PATH / 常见安装目录中的 git；没有探测到时返回 null */
  detectGitPath: () => Promise<string | null>
  /** 实际运行 `git --version` 并返回版本号；空路径测试自动探测的 git */
  testGitPath: (filePath: string) => Promise<GitVersionInfo>
  /**
   * 开始自动检测某个工作区的 Git 状态（重复调用即切换目标）：
   * 主进程按固定间隔运行 `git status`，只在状态变化时通过 onGitStatusChanged 推送。
   */
  watchGitStatus: (root: string) => Promise<void>
  /** 立即重新检测一次（手动刷新文件树、收到磁盘变更时使用） */
  refreshGitStatus: () => Promise<void>
  /** 停止自动检测（关闭或切换项目时调用） */
  unwatchGitStatus: () => Promise<void>
  /** 订阅工作区 Git 状态变化；返回取消订阅函数 */
  onGitStatusChanged: (callback: (event: GitStatusSnapshot) => void) => () => void
  /** 最小化当前窗口 */
  windowMinimize: () => void
  /** 在当前窗口的最大化/还原状态间切换 */
  windowToggleMaximize: () => void
  /** 关闭当前窗口 */
  windowClose: () => void
  /** 查询当前窗口是否处于最大化状态，供标题栏按钮图标初始化 */
  isWindowMaximized: () => Promise<boolean>
  /** 订阅窗口最大化状态变化（最大化/还原时由主进程推送）；返回取消订阅函数 */
  onWindowMaximizeChange: (callback: (maximized: boolean) => void) => () => void
  /** 读取全部模型配置（按创建时间倒序） */
  listModelConfigs: () => Promise<ModelConfig[]>
  /** 新建模型配置，返回落库后的完整记录 */
  createModelConfig: (input: ModelConfigInput) => Promise<ModelConfig>
  /** 更新指定模型配置，返回更新后的完整记录 */
  updateModelConfig: (id: number, input: ModelConfigInput) => Promise<ModelConfig>
  /** 删除模型配置；确认由渲染进程的应用内对话框完成 */
  deleteModelConfig: (id: number) => Promise<void>
  /** 删除全部模型配置；确认由渲染进程的应用内对话框完成；返回删除的条数 */
  deleteAllModelConfigs: () => Promise<number>
  /**
   * 拉取远程模型列表并归一化为待导入的模型配置：
   * id → 模型名称，name → 模型显示名称，owned_by → 供应商，Bearer 之后的内容 → API Key。
   */
  fetchRemoteModels: (request: RemoteModelListRequest) => Promise<ModelConfigInput[]>
  /** 批量导入模型配置（单事务；供应商名 + 模型地址 + 模型名称一致时覆盖，否则新增） */
  importModelConfigs: (inputs: ModelConfigInput[]) => Promise<ModelImportResult>
  /** 读取上次成功导入时填写的连接信息；没有记录时返回 null */
  getModelImportForm: () => Promise<RemoteModelListRequest | null>
  /** 保存本次成功导入时填写的连接信息，返回清洗后的结果 */
  saveModelImportForm: (form: RemoteModelListRequest) => Promise<RemoteModelListRequest>
  /** 读取对话框上次选中的模型主键；没有记录时返回 null */
  getSelectedModelConfigId: () => Promise<number | null>
  /** 记录对话框当前选中的模型主键，返回落库后的值 */
  saveSelectedModelConfigId: (id: number) => Promise<number>
  /** 读取 AI 运行参数（步数预算、续接段数、重复调用保护） */
  getAiRuntimeSettings: () => Promise<AiRuntimeSettings>
  /** 保存 AI 运行参数，返回校验并落库后的结果 */
  saveAiRuntimeSettings: (input: AiRuntimeSettings) => Promise<AiRuntimeSettings>
  /** 列出当前工作区（含用户级）可发现的技能；cwd 为 null 时只列用户级技能 */
  listSkills: (cwd: string | null) => Promise<SkillView[]>
  /** 启用/禁用单个技能（落库），返回更新后的完整列表；下一条消息生效 */
  setSkillEnabled: (cwd: string | null, name: string, enabled: boolean) => Promise<SkillView[]>
  /** 导入技能压缩包到指定来源（设置页先选项目级/用户级），返回导入结果与更新后的完整列表 */
  importSkills: (cwd: string | null, target: SkillInstallTarget) => Promise<SkillImportResult>
  /** 删除一个技能（确认框由设置页弹），返回删除后重新发现的完整列表 */
  deleteSkill: (cwd: string | null, name: string, source: SkillSource) => Promise<SkillView[]>
  /** 读取全部 MCP 服务端配置及其当前连接状态 */
  listMcpServers: () => Promise<McpServerView[]>
  /** 新建 MCP 服务端配置；保存后立即尝试连接 */
  createMcpServer: (input: McpServerInput) => Promise<McpServerConfig>
  /** 更新 MCP 服务端配置；连接会按新配置重建 */
  updateMcpServer: (id: number, input: McpServerInput) => Promise<McpServerConfig>
  /** 删除 MCP 服务端配置；确认由渲染进程的应用内对话框完成；记录不存在时返回 false */
  deleteMcpServer: (id: number) => Promise<boolean>
  /** 启用/停用一条 MCP 服务端配置；停用即断开并注销其工具 */
  setMcpServerEnabled: (id: number, enabled: boolean) => Promise<McpServerConfig>
  /** 测试连接：临时连接并列出工具后断开，不影响正在运行的实例 */
  probeMcpServer: (id: number) => Promise<McpProbeResult>
  /** 重建连接（重置重试预算） */
  restartMcpServer: (id: number) => Promise<void>
  /** 订阅 MCP 服务端状态变化；返回取消订阅函数 */
  onMcpServerStatus: (callback: (view: McpServerView) => void) => () => void
  /** 列出长期记忆：缺省返回全部（全局 + 各项目），面板按条件过滤 */
  listMemories: (filter?: MemoryFilter) => Promise<MemoryEntry[]>
  /** 新建一条记忆：面板手工添加，内容重复时更新原条 */
  createMemory: (input: MemoryInput) => Promise<MemoryEntry>
  /** 修改一条记忆 */
  updateMemory: (id: number, input: MemoryInput) => Promise<MemoryEntry>
  /** 删除一条记忆；false 表示本来就不存在 */
  deleteMemory: (id: number) => Promise<boolean>
  /** 按作用域清空记忆；返回删掉的条数 */
  clearMemories: (filter: MemoryFilter) => Promise<number>
  /** 读取记忆开关（自动生成 / 记忆检索） */
  getMemorySettings: () => Promise<MemoryRuntimeSettings>
  /** 保存记忆开关 */
  saveMemorySettings: (input: MemoryRuntimeSettings) => Promise<MemoryRuntimeSettings>
  /** 读取应用基础信息（版本号与官方仓库地址），供设置页「关于」展示 */
  getAppInfo: () => Promise<AppInfo>
  /** 在系统浏览器中打开官方 GitHub 仓库 */
  openRepository: () => Promise<void>
  /** 读取已导入的 VS Code 主题（userData/themes），供启动引导注册到 Monaco 与主题菜单 */
  listImportedThemes: () => Promise<ImportedTheme[]>
  /** 弹出文件选择框导入主题（.json/.jsonc/.vsix），转换并落库；用户取消时 canceled 为 true */
  importThemes: () => Promise<ThemeImportResult>
  /** 删除一套导入主题；确认由渲染进程的应用内对话框完成；记录不存在时返回 false */
  deleteImportedTheme: (id: string) => Promise<boolean>
  /** 最近项目列表（MRU，最多 5 个），供「文件」菜单展示 */
  listRecentProjects: () => Promise<RecentProject[]>
  /** 记录一个刚打开的项目：更新 MRU 并作为下次启动的默认打开项 */
  recordProjectOpened: (path: string) => Promise<void>
  /** 手动关闭文件夹：清除该项目启动恢复项与页签快照（MRU 历史保留） */
  clearRestoreProject: (path: string) => Promise<void>
  /** 上次未手动关闭的项目路径（目录已不存在时返回 null），供启动自动打开 */
  getLastProject: () => Promise<string | null>
  /** 保存某项目当前未关闭的编辑器页签快照（供重启恢复） */
  saveOpenTabs: (path: string, snapshot: EditorTabsSnapshot) => Promise<void>
  /** 读取某项目上次未手动关闭的编辑器页签快照（无记录时返回 null） */
  getOpenTabs: (path: string) => Promise<EditorTabsSnapshot | null>
  /** AI 助手通道：会话、流式事件与中止 */
  ai: AiAPI
  /** 浏览器页签（AI 工具与标题栏「打开浏览器」共用）：状态推送、原生页面布局与控制 */
  browser: BrowserAPI
}
