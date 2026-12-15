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
  let manager: SubagentManager | undefined
  const ensure = (): SubagentManager => {
    if (manager === undefined) {
      const sessions = new SessionStore(() =>
        join(app.getPath('userData'), SUBAGENT_SESSIONS_DIR_NAME)
      )
      const changes = new ChangeSnapshotStore(() =>
        join(app.getPath('userData'), CHANGE_SNAPSHOT_DIR_NAME)
      )
      manager = new SubagentManager({
        registry,
        sessions,
        changes,
        runTurn,
        // 每轮现读：用户在设置里改完步数/续接段数，下一次委派立即生效
        getSettings: getAiRuntimeSettings
      })
    }
    return manager
  }
  activeManager = ensure
  return (task, ctx) => ensure().start(task, ctx)
}

/** 进程内唯一的子智能体管理器访问器：会话删除与应用退出据此中止后台子智能体 */
let activeManager: (() => SubagentManager) | undefined

/** 中止某个根会话当前及后台的全部子智能体 */
export function abortSubagentsForSession(sessionId: string): void {
  activeManager?.().abortSession(sessionId)
}

/** 中止全部后台子智能体（应用退出时调用） */
export function abortAllSubagents(): void {
  activeManager?.().abortAll()
}
