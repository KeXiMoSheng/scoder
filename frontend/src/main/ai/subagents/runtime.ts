/**
 * 子智能体的真实装配：子会话仓库、改动快照、当前运行设置与一轮对话执行器。
 *
 * 只被主进程的工具装配引用；子会话日志放在独立的目录（userData/subagent-sessions），
 * 因此不会出现在用户的历史会话列表里，删除会话也不会牵动子智能体的记录。
 * 目录解析延迟到第一次真正委派：模块加载时 Electron 的 app 可能还没就绪。
 */
import { app } from 'electron'
import { join } from 'node:path'
import { getAiRuntimeSettings } from '../../db'
import { CHANGE_SNAPSHOT_DIR_NAME, ChangeSnapshotStore } from '../changes/snapshots'
import { runTurn } from '../loop/agentLoop'
import { SessionStore } from '../session/store'
import type { ToolRegistry } from '../tools/registry'
import type { SubagentRun } from '../tools/subagent'
import { SubagentManager } from './manager'

/** 子智能体会话日志的根目录名：位于 Electron userData 之下，与用户会话目录分开 */
export const SUBAGENT_SESSIONS_DIR_NAME = 'subagent-sessions'

/**
 * 装配委派执行器。
 * @param registry 进程内唯一的工具注册表：子级在它的副本上按深度裁剪
 * @returns 工具可调用的执行函数
 */
export function createSubagentRunner(registry: ToolRegistry): SubagentRun {
  registryRef = registry
  return (task, ctx) => ensureManager().start(task, ctx)
}

/** 工具装配时登记的唯一注册表：管理器延迟创建，首次使用时 app 已就绪 */
let registryRef: ToolRegistry | undefined
let manager: SubagentManager | undefined
let childSessions: SessionStore | undefined
let childChanges: ChangeSnapshotStore | undefined

function ensureChildSessions(): SessionStore {
  childSessions ??= new SessionStore(() =>
    join(app.getPath('userData'), SUBAGENT_SESSIONS_DIR_NAME)
  )
  return childSessions
}

function ensureChildChanges(): ChangeSnapshotStore {
  childChanges ??= new ChangeSnapshotStore(() =>
    join(app.getPath('userData'), CHANGE_SNAPSHOT_DIR_NAME)
  )
  return childChanges
}

function ensureManager(): SubagentManager {
  if (manager !== undefined) {
    return manager
  }
  if (registryRef === undefined) {
    throw new Error('工具注册表尚未初始化，无法创建子智能体管理器')
  }
  manager = new SubagentManager({
    registry: registryRef,
    sessions: ensureChildSessions(),
    changes: ensureChildChanges(),
    runTurn,
    // 每轮现读：用户在设置里改完步数/续接段数，下一次委派立即生效
    getSettings: getAiRuntimeSettings
  })
  return manager
}

/**
 * 进程内唯一的子智能体管理器：主进程 AI 服务用它读取列表/状态与订阅实时事件。
 * 延迟创建到第一次使用时，避免模块加载期依赖 Electron 的 app 是否就绪。
 */
export function getSubagentManager(): SubagentManager | undefined {
  return registryRef === undefined ? undefined : ensureManager()
}

/** 子智能体会话仓库：载入子会话历史与检查基线状态时复用同一实例 */
export function getSubagentSessionStore(): SessionStore {
  return ensureChildSessions()
}

/** 中止某个根会话当前及后台的全部子智能体 */
export function abortSubagentsForSession(sessionId: string): void {
  manager?.abortSession(sessionId)
}

/** 中止全部后台子智能体（应用退出时调用） */
export function abortAllSubagents(): void {
  manager?.abortAll()
}
