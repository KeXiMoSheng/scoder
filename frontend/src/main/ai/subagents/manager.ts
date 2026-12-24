/**
 * 后台子智能体管理器：委派立即返回，子会话异步执行，结束后把结果作为通知交回父会话。
 *
 * 与 deepseek-harness 的 activation 同构的最小实现：
 * - 每棵委派树共享并发容量（默认 8，可在 AI 设置调整）；
 * - 名字按父会话递增（agent-1…），只在模型与界面上做引用；
 * - 子智能体在独立会话里跑完整一轮，父级只拿最终答复与改动文件；
 * - 结算回调由主进程 AI 服务注入：父级还在执行就插进下一步，空闲就唤醒新一轮。
 */
import type { AiRuntimeSettings } from '../../../shared/ai/settings'
import type {
  AiEvent,
  AiSubagentStatus,
  AiTurnEndReason,
  SubagentFileChange
} from '../../../shared/ai/types'
import type { ChangeSnapshotStore } from '../changes/snapshots'
import type { RunTurnOptions } from '../loop/agentLoop'
import type { SessionStore } from '../session/store'
import type { ToolContext, ToolRegistry } from '../tools/registry'
import type { SubagentSettlement } from './notice'
import {
  executeSubagentTask,
  inheritSubagentModel,
  prepareSubagent,
  type SubagentDeps,
  type SubagentParent
} from './run'
import type { SubagentActivation, SubagentTask } from './task'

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
  /** 同一棵委派树的并发上限；缺省读设置里的 maxActiveSubagents（默认 8） */
  readonly maxConcurrency?: number
}

/** 管理器持有的完整子智能体记录：持久化到父会话前由主进程取快照 */
export interface SubagentRecord {
  readonly childSessionId: string
  readonly parentSessionId: string
  readonly rootSessionId: string
  readonly name: string
  readonly description: string
  readonly depth: number
  readonly startedAt: number
  status: AiSubagentStatus
  endedAt?: number
  /** 子智能体改过的文件与统计（含子会话里首次改动的轮次） */
  changes: SubagentFileChange[]
}

/** 子智能体管理器向外发布的事件：启动、结算与子会话实时事件 */
export type SubagentManagerEvent =
  | { readonly type: 'started'; readonly record: SubagentRecord }
  | { readonly type: 'settled'; readonly record: SubagentRecord }
  | {
      readonly type: 'child-event'
      readonly rootSessionId: string
      readonly childSessionId: string
      readonly event: AiEvent
    }

interface ChildRun {
  readonly record: SubagentRecord
  readonly controller: AbortController
  readonly detachParentAbort: () => void
}

/**
 * 跑在父级进程里的委派协调器。
 * 每次委派只做启动与登记，不等待子会话完成；异步结算负责释放容量并通知父会话。
 */
export class SubagentManager {
  private readonly active = new Map<string, Set<ChildRun>>()
  private readonly nameCounters = new Map<string, number>()
  /** 根会话 → 子会话 id → 记录：列表、历史核对与承载子会话实时事件 */
  private readonly records = new Map<string, Map<string, SubagentRecord>>()
  private readonly recordsByChild = new Map<string, SubagentRecord>()
  private readonly listeners = new Set<(event: SubagentManagerEvent) => void>()

  constructor(private readonly deps: SubagentManagerDeps) {}

  /**
   * 订阅管理器的启动 / 结算 / 子会话事件。
   * @param listener 事件回调；抛错会被吞掉，不能影响子智能体执行与其它订阅者
   * @returns 取消订阅函数
   */
  subscribe(listener: (event: SubagentManagerEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 某个根会话下已知的全部子智能体（按启动时间排序，含已结算的历史） */
  list(rootSessionId: string): SubagentRecord[] {
    const records = this.records.get(rootSessionId)
    if (records === undefined) {
      return []
    }
    return [...records.values()].sort((left, right) => left.startedAt - right.startedAt)
  }

  /** 按子会话 id 查找记录：载入子会话日志时确认它是否仍在执行 */
  recordOf(childSessionId: string): SubagentRecord | undefined {
    return this.recordsByChild.get(childSessionId)
  }

  /** 发布一条管理器事件：单个订阅者抛错不能打断执行或其它订阅者 */
  private publish(event: SubagentManagerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.warn('子智能体事件监听失败，已跳过', error)
      }
    }
  }

  /**
   * 启动一个后台子智能体并立即返回激活信息。
   * 深度超限、并发已满、缺少模型上下文都在启动前直接抛错，由调用方作为工具失败回灌。
   * @param task 规范化后的委派任务
   * @param ctx 本次工具调用上下文（含父会话模型、工作区与结算回调）
   * @returns 激活信息：名字、子会话 id 与深度
   */
  start(task: SubagentTask, ctx: ToolContext): SubagentActivation {
    if (ctx.teamEnabled === false) {
      throw new Error(
        '当前模型未开启「智能体团队协作」：请在模型选择器的调用设置里开启后再委派子智能体'
      )
    }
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
      model: inheritSubagentModel(ctx.model),
      modelConfigId: ctx.modelConfigId,
      fs: ctx.fs,
      signal: childController.signal,
      ...(ctx.notifyFilesChanged === undefined
        ? {}
        : { notifyFilesChanged: ctx.notifyFilesChanged })
    }
    const prepared = prepareSubagent(parent, this.deps.maxDepth)
    const root = prepared.frame.rootSessionId
    const active = this.active.get(root) ?? new Set<ChildRun>()
    const settings = this.deps.getSettings()
    const limit = this.deps.maxConcurrency ?? settings.maxActiveSubagents
    if (active.size >= limit) {
      throw new Error(
        `同时运行的子智能体已达上限（${limit}）：等已有子智能体完成后再委派，或让它们分别完成不同的任务`
      )
    }
    const sequence = (this.nameCounters.get(ctx.sessionId) ?? 0) + 1
    this.nameCounters.set(ctx.sessionId, sequence)
    const name = `agent-${sequence}`
    const record: SubagentRecord = {
      childSessionId: prepared.childSessionId,
      parentSessionId: ctx.sessionId,
      rootSessionId: root,
      name,
      description: task.description,
      depth: prepared.childDepth,
      startedAt: Date.now(),
      status: 'running',
      changes: []
    }
    const rootRecords = this.records.get(root) ?? new Map<string, SubagentRecord>()
    rootRecords.set(record.childSessionId, record)
    this.records.set(root, rootRecords)
    this.recordsByChild.set(record.childSessionId, record)
    const onParentAbort = (): void => {
      childController.abort()
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true })
    const run: ChildRun = {
      record,
      controller: childController,
      detachParentAbort: () => {
        parentSignal.removeEventListener('abort', onParentAbort)
      }
    }
    active.add(run)
    this.active.set(root, active)
    const deps: SubagentDeps = {
      sessions: this.deps.sessions,
      changes: this.deps.changes,
      registry: this.deps.registry,
      runTurn: this.deps.runTurn,
      settings,
      ...(ctx.mcpServers === undefined ? {} : { mcpServers: ctx.mcpServers }),
      onEvent: (event) => {
        this.publish({
          type: 'child-event',
          rootSessionId: root,
          childSessionId: prepared.childSessionId,
          event
        })
      }
    }
    const settle = (
      status: Exclude<AiSubagentStatus, 'running'>,
      changes: readonly SubagentFileChange[],
      settlement: SubagentSettlement
    ): void => {
      record.status = status
      record.endedAt = Date.now()
      record.changes = [...changes]
      this.publish({ type: 'settled', record })
      if (parentSignal.aborted) {
        return
      }
      ctx.onSubagentSettled?.(settlement)
    }
    this.publish({ type: 'started', record })
    void executeSubagentTask(task, parent, deps, prepared).then(
      (outcome) => {
        this.finish(root, run)
        settle('completed', outcome.changes, {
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
        this.finish(root, run)
        const aborted = childController.signal.aborted
        settle(aborted ? 'aborted' : 'error', [], {
          name,
          description: task.description,
          childSessionId: prepared.childSessionId,
          depth: prepared.childDepth,
          stopReason: aborted ? 'aborted' : 'error',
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
  private finish(root: string, run: ChildRun): void {
    run.detachParentAbort()
    const active = this.active.get(root)
    if (active === undefined) {
      return
    }
    active.delete(run)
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
    for (const run of active) {
      run.controller.abort()
    }
  }

  /** 中止全部正在运行的子智能体 */
  abortAll(): void {
    for (const active of this.active.values()) {
      for (const run of active) {
        run.controller.abort()
      }
    }
  }
}
