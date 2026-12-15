/**
 * 后台子智能体管理器：委派立即返回，子会话异步执行，结束后把结果作为通知交回父会话。
 *
 * 与 deepseek-harness 的 activation 同构的最小实现：
 * - 每棵委派树共享并发容量（默认 8）；
 * - 名字按父会话递增（agent-1…），只在模型与界面上做引用；
 * - 子智能体在独立会话里跑完整一轮，父级只拿最终答复与改动文件；
 * - 结算回调由主进程 AI 服务注入：父级还在执行就插进下一步，空闲就唤醒新一轮。
 */
import type { AiRuntimeSettings } from '../../../shared/ai/settings'
import type { AiTurnEndReason } from '../../../shared/ai/types'
import type { ChangeSnapshotStore } from '../changes/snapshots'
import type { RunTurnOptions } from '../loop/agentLoop'
import type { SessionStore } from '../session/store'
import type { ToolContext, ToolRegistry } from '../tools/registry'
import type { SubagentSettlement } from './notice'
import { executeSubagentTask, prepareSubagent, type SubagentDeps, type SubagentParent } from './run'
import type { SubagentActivation, SubagentTask } from './task'

/** 同一棵委派树最多同时运行的子智能体数量（与 deepseek-harness 默认一致） */
export const MAX_ACTIVE_SUBAGENTS = 8

/** 管理器依赖：由 runtime.ts 注入真实实现，冒烟测试可注入假执行器 */
export interface SubagentManagerDeps {
  readonly registry: ToolRegistry
  readonly sessions: SessionStore
  readonly changes: ChangeSnapshotStore
  readonly runTurn: (options: RunTurnOptions) => Promise<AiTurnEndReason>
  /** 每次委派现读：设置页改完步数/续段数，下一次委派生效 */
  readonly getSettings: () => AiRuntimeSettings
  /** 允许的最大委派深度，缺省 1 */
  readonly maxDepth?: number
  /** 同一棵委派树的并发上限，缺省 8 */
  readonly maxConcurrency?: number
}

interface ChildRecord {
  readonly controller: AbortController
  readonly detachParentAbort: () => void
}

/**
 * 跑在父级进程里的委派协调器。
 * 每次委派只做启动与登记，不等待子会话完成；异步结算负责释放容量并通知父会话。
 */
export class SubagentManager {
  private readonly active = new Map<string, Set<ChildRecord>>()
  private readonly nameCounters = new Map<string, number>()

  constructor(private readonly deps: SubagentManagerDeps) {}

  /**
   * 启动一个后台子智能体并立即返回激活信息。
   * 深度超限、并发已满、缺少模型上下文都在启动前直接抛错，由调用方作为工具失败回灌。
   * @param task 规范化后的委派任务
   * @param ctx 本次工具调用上下文（含父会话模型、工作区与结算回调）
   * @returns 激活信息：名字、子会话 id 与深度
   */
  start(task: SubagentTask, ctx: ToolContext): SubagentActivation {
    if (ctx.model === undefined || ctx.modelConfigId === undefined) {
      throw new Error('当前轮没有模型上下文，无法委派子智能体')
    }
    if (ctx.onSubagentSettled === undefined) {
      throw new Error('当前会话没有接入后台子智能体通知，无法委派')
    }
    const parentSignal = ctx.signal
    if (parentSignal.aborted) {
      throw new Error('子智能体已中止')
    }
    const childController = new AbortController()
    const parent: SubagentParent = {
      cwd: ctx.cwd,
      sessionId: ctx.sessionId,
      model: ctx.model,
      modelConfigId: ctx.modelConfigId,
      fs: ctx.fs,
      signal: childController.signal,
      ...(ctx.notifyFilesChanged === undefined
        ? {}
        : { notifyFilesChanged: ctx.notifyFilesChanged })
    }
    const prepared = prepareSubagent(parent, this.deps.maxDepth)
    const root = prepared.frame.rootSessionId
    const active = this.active.get(root) ?? new Set<ChildRecord>()
    const limit = this.deps.maxConcurrency ?? MAX_ACTIVE_SUBAGENTS
    if (active.size >= limit) {
      throw new Error(
        `同时运行的子智能体已达上限（${limit}）：等已有子智能体完成后再委派，或让它们分别完成不同的任务`
      )
    }
    const sequence = (this.nameCounters.get(ctx.sessionId) ?? 0) + 1
    this.nameCounters.set(ctx.sessionId, sequence)
    const name = `agent-${sequence}`
    const onParentAbort = (): void => {
      childController.abort()
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true })
    const record: ChildRecord = {
      controller: childController,
      detachParentAbort: () => {
        parentSignal.removeEventListener('abort', onParentAbort)
      }
    }
    active.add(record)
    this.active.set(root, active)
    const deps: SubagentDeps = {
      sessions: this.deps.sessions,
      changes: this.deps.changes,
      registry: this.deps.registry,
      runTurn: this.deps.runTurn,
      settings: this.deps.getSettings(),
      ...(ctx.mcpServers === undefined ? {} : { mcpServers: ctx.mcpServers })
    }
    const settle = (settlement: SubagentSettlement): void => {
      if (parentSignal.aborted) {
        return
      }
      ctx.onSubagentSettled?.(settlement)
    }
    void executeSubagentTask(task, parent, deps, prepared).then(
      (outcome) => {
        this.finish(root, record)
        settle({
          name,
          description: task.description,
          childSessionId: outcome.sessionId,
          depth: outcome.depth,
          stopReason: 'completed',
          text: outcome.text,
          files: outcome.files
        })
      },
      (error: unknown) => {
        this.finish(root, record)
        settle({
          name,
          description: task.description,
          childSessionId: prepared.childSessionId,
          depth: prepared.childDepth,
          stopReason: childController.signal.aborted ? 'aborted' : 'error',
          text: error instanceof Error ? error.message : String(error),
          files: []
        })
      }
    )
    return {
      name,
      sessionId: prepared.childSessionId,
      depth: prepared.childDepth,
      description: task.description
    }
  }

  /** 释放一次子智能体的容量与父信号监听 */
  private finish(root: string, record: ChildRecord): void {
    record.detachParentAbort()
    const active = this.active.get(root)
    if (active === undefined) {
      return
    }
    active.delete(record)
    if (active.size === 0) {
      this.active.delete(root)
    }
  }

  /**
   * 中止某个根会话当前及后台的全部子智能体（删除会话、应用退出时使用）。
   * 只中止执行，不改变父会话自己的日志。
   */
  abortSession(sessionId: string): void {
    const active = this.active.get(sessionId)
    if (active === undefined) {
      return
    }
    for (const record of active) {
      record.controller.abort()
    }
  }

  /** 中止全部正在运行的子智能体 */
  abortAll(): void {
    for (const active of this.active.values()) {
      for (const record of active) {
        record.controller.abort()
      }
    }
  }
}
