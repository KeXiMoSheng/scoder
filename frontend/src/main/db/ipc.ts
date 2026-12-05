import { BrowserWindow, dialog, ipcMain, shell, type MessageBoxOptions } from 'electron'
import { existsSync, promises as fs } from 'fs'
import { isAbsolute, win32 } from 'path'
import { AI_RUNTIME_CHANNELS, type AiRuntimeSettings } from '../../shared/ai/settings'
import { FILE_SETTINGS_CHANNELS, type FileSettings } from '../../shared/files/settings'
import { GIT_SETTINGS_CHANNELS, type GitSettings } from '../../shared/git/settings'
import { MODEL_CONFIG_CHANNELS } from '../../shared/model-config/events'
import type { GitVersionInfo } from '../../shared/git/types'
import type { ModelConfig, ModelConfigInput } from '../../shared/model-config/types'
import {
  POWERSHELL_DOWNLOAD_URL,
  TERMINAL_SETTINGS_CHANNELS,
  type TerminalSettings
} from '../../shared/terminal/settings'
import { WORKSPACE_CHANNELS } from '../../shared/workspace/events'
import type {
  DirtyCloseChoice,
  DirtyCloseRequest,
  EditorTabsSnapshot,
  RecentProject
} from '../../shared/workspace/types'
import { detectGitPath, nudgeGitStatusMonitors, probeGitVersion } from '../git'
import { detectPowerShell7Path, probePowerShellVersion } from '../powershell'
import { notifyLoadedTreeDirs } from '../files/watch'
import { getAiRuntimeSettings, saveAiRuntimeSettings } from './app-settings'
import { DbError } from './errors'
import { getFileSettings, saveFileSettings } from './file-settings'
import { getGitSettings, saveGitSettings } from './git-settings'
import { getTerminalSettings, saveTerminalSettings } from './terminal-settings'
import {
  clearRestoreProject,
  getLastProjectPath,
  getOpenTabs,
  listRecentProjects,
  recordProjectOpened,
  saveOpenTabs
} from './workspace-projects'
import {
  createModelConfig,
  deleteAllModelConfigs,
  deleteModelConfig,
  findModelConfigById,
  listModelConfigs,
  updateModelConfig
} from './model-configs'
import { getSelectedModelConfigId, saveSelectedModelConfigId } from './model-selection'

/**
 * 向渲染进程提供模型配置与应用设置的读写（白名单 IPC）。
 * 这一层只做三件事：接收参数、处理需要窗口的交互（确认框）、转发给仓储；
 * 数据规则与 SQL 都在各自的仓储文件里，便于脱离 Electron 单测。
 */
export function registerDatabaseHandlers(): void {
  ipcMain.handle(MODEL_CONFIG_CHANNELS.list, (): ModelConfig[] => listModelConfigs())

  ipcMain.handle(MODEL_CONFIG_CHANNELS.create, (_event, input: ModelConfigInput): ModelConfig =>
    createModelConfig(input)
  )

  ipcMain.handle(
    MODEL_CONFIG_CHANNELS.update,
    (_event, id: number, input: ModelConfigInput): ModelConfig => updateModelConfig(id, input)
  )

  ipcMain.handle(MODEL_CONFIG_CHANNELS.delete, async (event, id: number): Promise<boolean> => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return confirmAndDelete(window, id)
  })

  ipcMain.handle(MODEL_CONFIG_CHANNELS.deleteAll, async (event): Promise<boolean> => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return confirmAndDeleteAll(window)
  })

  // 对话框选中的模型：全局偏好，与最近项目一样落在 app_settings
  ipcMain.handle(MODEL_CONFIG_CHANNELS.getSelected, (): number | null => getSelectedModelConfigId())
  ipcMain.handle(MODEL_CONFIG_CHANNELS.saveSelected, (_event, id: number): number =>
    saveSelectedModelConfigId(id)
  )

  // AI 运行参数：设置页读写，主进程在每轮对话开始时重新读取
  ipcMain.handle(AI_RUNTIME_CHANNELS.get, (): AiRuntimeSettings => getAiRuntimeSettings())
  ipcMain.handle(AI_RUNTIME_CHANNELS.save, (_event, input: AiRuntimeSettings): AiRuntimeSettings =>
    saveAiRuntimeSettings(input)
  )

  // 文件限制：设置页读写，主进程在每次打开文本流时重新读取
  ipcMain.handle(FILE_SETTINGS_CHANNELS.get, (): FileSettings => getFileSettings())
  ipcMain.handle(FILE_SETTINGS_CHANNELS.save, (event, input: FileSettings): FileSettings => {
    const previous = getFileSettings()
    const applied = saveFileSettings(input)
    // 「不显示的条目」会改变目录列举结果：变了就让已打开的文件树重读一次
    if (previous.hiddenEntries !== applied.hiddenEntries) {
      notifyLoadedTreeDirs(event.sender)
    }
    return applied
  })

  // 终端设置：PowerShell 7 路径由用户显式指定，没配置就使用系统自带的 5.1
  ipcMain.handle(TERMINAL_SETTINGS_CHANNELS.get, (): TerminalSettings => getTerminalSettings())
  ipcMain.handle(
    TERMINAL_SETTINGS_CHANNELS.save,
    (_event, input: TerminalSettings): TerminalSettings => saveTerminalSettings(input)
  )

  // 自动探测 pwsh.exe：设置页首屏据此预先填入路径（不落库）
  ipcMain.handle(TERMINAL_SETTINGS_CHANNELS.detect, (): string | null => detectPowerShell7Path())

  // 测试：实际启动一次进程并读版本号，保存前就能发现路径失效
  ipcMain.handle(TERMINAL_SETTINGS_CHANNELS.test, (_event, filePath: string): Promise<string> => {
    requirePowerShellPath(filePath)
    return probePowerShellVersion(filePath.trim())
  })

  ipcMain.handle(TERMINAL_SETTINGS_CHANNELS.openDownload, async (): Promise<void> => {
    await shell.openExternal(POWERSHELL_DOWNLOAD_URL)
  })

  registerGitSettingsHandlers()

  registerWorkspaceHandlers()
}

/**
 * Git 设置：文件树的状态标记用同一个可执行文件。
 * 保存后立即让运行中的订阅用新路径重读一次，不必等下一个轮询周期。
 */
function registerGitSettingsHandlers(): void {
  ipcMain.handle(GIT_SETTINGS_CHANNELS.get, (): GitSettings => getGitSettings())
  ipcMain.handle(GIT_SETTINGS_CHANNELS.save, (_event, input: GitSettings): GitSettings => {
    const saved = saveGitSettings(input)
    nudgeGitStatusMonitors()
    return saved
  })

  // 自动探测 git：设置页首屏据此预先填入路径（不落库）
  ipcMain.handle(GIT_SETTINGS_CHANNELS.detect, (): string | null => detectGitPath())

  // 测试：真的执行一次 `git --version`，保存前就能发现路径失效
  ipcMain.handle(
    GIT_SETTINGS_CHANNELS.test,
    (_event, filePath: string): Promise<GitVersionInfo> => {
      requireGitPath(filePath)
      return probeGitVersion(filePath.trim())
    }
  )
}

/** 测试前先校验路径形状与存在性，避免 execFile 只报一个 ENOENT；空字符串表示测试自动探测 */
function requireGitPath(filePath: string): void {
  const trimmed = typeof filePath === 'string' ? filePath.trim() : ''
  if (trimmed.length === 0) {
    return
  }
  if (!isAbsolute(trimmed)) {
    throw new DbError('Git 路径必须是可执行文件的绝对路径', 'INVALID_ARGUMENT')
  }
  if (!existsSync(trimmed)) {
    throw new DbError('找不到该文件，请确认路径是否正确', 'INVALID_ARGUMENT')
  }
}

/** 测试前先校验路径形状与存在性，避免 execFile 只报一个 ENOENT */
function requirePowerShellPath(filePath: string): void {
  const trimmed = typeof filePath === 'string' ? filePath.trim() : ''
  if (!win32.isAbsolute(trimmed) || !/\.exe$/i.test(trimmed)) {
    throw new DbError('PowerShell 路径必须是 .exe 文件的绝对路径', 'INVALID_ARGUMENT')
  }
  if (!existsSync(trimmed)) {
    throw new DbError('找不到该文件，请确认路径是否正确', 'INVALID_ARGUMENT')
  }
}

/**
 * 工作区最近项目 / 启动恢复通道。
 * getLastProject 会校验目录仍然存在：项目被删除或移动时返回 null，
 * 避免启动去打开一个不存在的目录。
 */
function registerWorkspaceHandlers(): void {
  ipcMain.handle(WORKSPACE_CHANNELS.listRecent, (): RecentProject[] => listRecentProjects())

  ipcMain.handle(WORKSPACE_CHANNELS.recordOpened, (_event, path: string): void => {
    recordProjectOpened(path)
  })

  ipcMain.handle(WORKSPACE_CHANNELS.clearRestore, (_event, path: string): void => {
    clearRestoreProject(path)
  })

  ipcMain.handle(
    WORKSPACE_CHANNELS.saveOpenTabs,
    (_event, path: string, snapshot: EditorTabsSnapshot): void => {
      saveOpenTabs(path, snapshot)
    }
  )

  ipcMain.handle(
    WORKSPACE_CHANNELS.getOpenTabs,
    (_event, path: string): EditorTabsSnapshot | null => getOpenTabs(path)
  )

  ipcMain.handle(WORKSPACE_CHANNELS.getLastProject, async (): Promise<string | null> => {
    const path = getLastProjectPath()
    if (!path) {
      return null
    }
    try {
      // 目录必须存在且仍可读，否则放弃本次自动恢复
      const stat = await fs.stat(path)
      return stat.isDirectory() ? path : null
    } catch {
      return null
    }
  })

  // 关闭有未保存修改的页签：系统确认框，用户选保存/不保存/取消后才由渲染进程真正关闭
  ipcMain.handle(
    WORKSPACE_CHANNELS.confirmDirtyClose,
    async (event, request: DirtyCloseRequest): Promise<DirtyCloseChoice> => {
      const files = (Array.isArray(request?.files) ? request.files : []).filter(
        (file) => typeof file === 'string' && file !== ''
      )
      const options: MessageBoxOptions = {
        type: 'warning',
        // noLink：Windows 下保持普通按钮（默认会挑出「取消」等常见按钮改成命令链接样式）
        noLink: true,
        buttons: ['不保存', '取消', '保存'],
        // 默认按钮与 Esc 都落在「取消」：误按回车/关窗都不会丢改动
        defaultId: 1,
        cancelId: 1,
        title: '未保存的修改',
        message:
          files.length === 1
            ? '以下文件有未保存的修改，关闭前是否保存？'
            : `以下 ${files.length} 个文件有未保存的修改，关闭前是否保存？`,
        detail: describeDirtyFiles(files)
      }
      const window = BrowserWindow.fromWebContents(event.sender)
      const result = window
        ? await dialog.showMessageBox(window, options)
        : await dialog.showMessageBox(options)
      if (result.response === 0) {
        return 'discard'
      }
      return result.response === 2 ? 'save' : 'cancel'
    }
  )

  // 关闭流程失败（保存失败 / 弹不出确认框）：系统提示框告知，渲染进程不自绘弹窗
  ipcMain.handle(
    WORKSPACE_CHANNELS.showCloseFailure,
    async (event, message: string): Promise<void> => {
      const options: MessageBoxOptions = {
        type: 'error',
        buttons: ['知道了'],
        defaultId: 0,
        cancelId: 0,
        title: '关闭文件失败',
        message: typeof message === 'string' && message !== '' ? message : '关闭文件失败'
      }
      const window = BrowserWindow.fromWebContents(event.sender)
      if (window) {
        await dialog.showMessageBox(window, options)
        return
      }
      await dialog.showMessageBox(options)
    }
  )
}

/** 确认框的详情：逐条列出有未保存修改的文件，过多时只展示前几条 */
function describeDirtyFiles(files: string[]): string {
  const LIMIT = 10
  const lines = files.slice(0, LIMIT)
  if (files.length > LIMIT) {
    lines.push(`…等 ${files.length} 个文件`)
  }
  return lines.join('\n')
}

/** 删除前弹系统对话框确认，用户取消时返回 false */
async function confirmAndDelete(window: BrowserWindow | null, id: number): Promise<boolean> {
  // 先读一次：记录不存在时直接抛错，避免弹出无意义的确认框
  const config = findModelConfigById(id)
  const options: MessageBoxOptions = {
    type: 'warning',
    buttons: ['取消', '删除'],
    defaultId: 0,
    cancelId: 0,
    title: '删除确认',
    message: `确定要删除模型「${config.displayName}」吗？`,
    detail: '删除后无法恢复，与之相关的本地数据不会一并删除。'
  }
  const result = window
    ? await dialog.showMessageBox(window, options)
    : await dialog.showMessageBox(options)
  if (result.response !== 1) {
    return false
  }
  deleteModelConfig(id)
  return true
}

/** 删除全部前弹系统对话框确认（带上总条数），用户取消时返回 false */
async function confirmAndDeleteAll(window: BrowserWindow | null): Promise<boolean> {
  const total = listModelConfigs().length
  if (total === 0) {
    return true
  }
  const options: MessageBoxOptions = {
    type: 'warning',
    buttons: ['取消', '全部删除'],
    defaultId: 0,
    cancelId: 0,
    title: '删除确认',
    message: `确定要删除全部 ${total} 个模型配置吗？`,
    detail: '删除后无法恢复，与之相关的本地数据不会一并删除。'
  }
  const result = window
    ? await dialog.showMessageBox(window, options)
    : await dialog.showMessageBox(options)
  if (result.response !== 1) {
    return false
  }
  deleteAllModelConfigs()
  return true
}
