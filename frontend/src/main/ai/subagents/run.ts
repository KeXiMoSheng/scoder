/**
 * 子智能体执行编排：起一个独立会话、带自己的上下文跑完整一轮，只把最终答复交回父级。
 *
 * 与 deepseek-harness 的 activation 同构的最小版本：
 * - 委派立即返回激活信息，子会话在后台异步执行，完成后由管理器通知父会话；
 * - 一次性：子智能体不接受后续消息，不能按名字寻址，也没有共享任务板；
 * - 无历史继承：子级从零开始（spawn 而不是 fork），只拿到任务说明。
 * 换来的是「一条后台委派 + 一份独立会话日志」的完整闭环，深度、取消、工具边界都可验证。
 */
import type { MemoryPromptContext } from '../prompt'
import { mergeFileChange } from '../../../shared/ai/changes'
import type { AiEvent, AiSendRequest, AiTurnEndReason } from '../../../shared/ai/types'
import type { SubagentFileChange } from '../../../shared/ai/types'
import type { AiRuntimeSettings } from '../../../shared/ai/settings'
import type { McpPromptServer } from '../../../shared/mcp/types'
import type { ChangeSnapshotStore } from '../changes/snapshots'
import type { ModelCapabilities } from '../capabilities'
import { resolveModelCapabilities } from '../capabilities'
import type { FileSystemService } from '../fs/service'
import { ObservationStore } from '../fs/observation'
import { PendingInbox } from '../loop/inbox'
import type { RunTurnOptions } from '../loop/agentLoop'
import type { OpenAiConfig } from '../llm/openai'
import { QuestionBroker } from '../questions/broker'
import type { SessionStore } from '../session/store'
import type { ToolRegistry } from '../tools/registry'
import { createChildRegistry } from './childTools'
import { currentDelegationFrame, runInDelegationFrame, type DelegationFrame } from './frame'
import {
  DEFAULT_SUBAGENT_MAX_DEPTH,
  childPromptOf,
  newChildSessionId,
  type SubagentTask
} from './task'

/** 父级在委派那一刻的运行时状态：子智能体沿用同一份工作区、模型与取消信号 */
export interface SubagentParent {
  readonly cwd: string
  readonly sessionId: string
  /** 父级模型连接快照：子智能体沿用同一份模型名、窗口与推理强度 */
  readonly model: OpenAiConfig
  readonly modelConfigId: number
  readonly fs: FileSystemService
  readonly signal: AbortSignal
  /**
   * 子智能体落盘后通知界面刷新文件树。
   * 子级的流式事件不进入父级对话：父级只应看到一条工具结果。
   */
  readonly notifyFilesChanged?: (paths: readonly string[]) => void
}

/**
 * 子智能体沿用的模型连接：与主智能体同一份模型配置，包括
 * `contextWindow`（本地用量与压缩口径）和 `reasoningEffort`（随请求发送的推理强度）。
 * 复制一份快照而不是共享对象：父级之后换配置或修改对象都不影响已在执行的子级。
 * 与 deepseek-harness 的 `resolveChildAgentOptions` 同构——子级默认继承父级模型路由与 effort。
 */
export function inheritSubagentModel(parent: OpenAiConfig): OpenAiConfig {
  return { ...parent }
}

/** 执行一次子智能体需要的协作对象（真实运行时由 runtime.ts 装配，测试可直接注入） */
export interface SubagentDeps {
  readonly sessions: SessionStore
  readonly changes: ChangeSnapshotStore
  /** 父级注册表：子级在它的副本上做工具裁剪 */
  readonly registry: ToolRegistry
  /** 一轮对话的执行器；生产环境是 runTurn，测试里可替换成假实现 */
  readonly runTurn: (options: RunTurnOptions) => Promise<AiTurnEndReason>
  readonly settings: AiRuntimeSettings
  readonly mcpServers?: readonly McpPromptServer[]
  /** 子级事件出口：主进程转发给子智能体视图，和父会话事件互不混淆 */
  readonly onEvent?: (event: AiEvent) => void
}

/** 一次子智能体执行的结果 */
export interface SubagentOutcome {
  /** 子会话 id：日志在独立的子代理目录里，不进入用户的历史列表 */
  readonly sessionId: string
  /** 这个子智能体的委派深度 */
  readonly depth: number
  /** 最终答复：最后一条有文字内容的助手消息 */
  readonly text: string
  /** 它改动过的文件（相对工作区根，未审查） */
  readonly files: readonly string[]
  /** 改动文件与统计（含子会话里首次改动的轮次），供主会话变更面板展示与打开 diff */
  readonly changes: readonly SubagentFileChange[]
}

/** 启动前同步确定的位置、子会话 id 与能力：让异步委派能立即返回激活信息 */
export interface PreparedSubagent {
  readonly childSessionId: string
  readonly childDepth: number
  readonly maxDepth: number
  readonly frame: DelegationFrame
  readonly capabilities: ModelCapabilities
}

/**
 * 子智能体看到的记忆上下文：不带父级的记忆条目，检索也标为关闭。
 * 委派任务本就要求自包含；带上记忆反而会让子级以为「委派者已经交代过背景」，
 * 而它真正能依赖的只有任务说明。项目规范需要时由父级写进 prompt。
 */
const CHILD_MEMORY_CONTEXT: MemoryPromptContext = {
  entries: [],
  autoGenerate: false,
  retrieval: false
}

/**
 * 执行一次委派。
 * @param task 规范化后的任务
 * @param parent 父级运行时状态
 * @param deps 会话仓库、工具、执行器与设置
 * @param maxDepth 允许的最大深度；默认只允许一层
 * @returns 子会话 id、最终答复与改动文件
 * @throws Error 超过深度上限、被取消、执行失败或没有给出文字答复
 */
export function prepareSubagent(
  parent: SubagentParent,
  maxDepth: number = DEFAULT_SUBAGENT_MAX_DEPTH
): PreparedSubagent {
  if (parent.signal.aborted) {
    throw new Error('子智能体已中止')
  }
  const frame = currentDelegationFrame()
  const depth = frame?.depth ?? 0
  if (depth >= maxDepth) {
    throw new Error(
      `子智能体嵌套已到上限（最多 ${maxDepth} 层，当前第 ${depth} 层）：请直接完成这项工作，不要再委派`
    )
  }
  const childDepth = depth + 1
  return {
    childSessionId: newChildSessionId(),
    childDepth,
    maxDepth,
    frame: {
      depth: childDepth,
      rootSessionId: frame?.rootSessionId ?? parent.sessionId,
      parentSessionId: parent.sessionId
    },
    capabilities: resolveModelCapabilities(parent.model)
  }
}

/**
 * 执行一次已经准备好的委派（启动前校验与 id 分配在 {@link prepareSubagent}）。
 * @param task 规范化后的任务
 * @param parent 父级运行时状态
 * @param deps 会话仓库、工具、执行器与设置
 * @param prepared 启动前确定的位置、子会话 id 与模型能力
 * @returns 子会话 id、最终答复与改动文件
 * @throws Error 超时、被取消、执行失败或没有给出文字答复
 */
export async function executeSubagentTask(
  task: SubagentTask,
  parent: SubagentParent,
  deps: SubagentDeps,
  prepared: PreparedSubagent
): Promise<SubagentOutcome> {
  const { childSessionId, childDepth, maxDepth, frame, capabilities } = prepared
  const collector = new SubagentEventCollector(parent.notifyFilesChanged, deps.onEvent)

  const request: AiSendRequest = {
    sessionId: childSessionId,
    modelConfigId: parent.modelConfigId,
    cwd: parent.cwd,
    prompt: childPromptOf(task)
  }
  const reason = await runInDelegationFrame(frame, () =>
    deps.runTurn({
      request,
      inbox: new PendingInbox(),
      model: parent.model,
      fs: parent.fs,
      observation: new ObservationStore(),
      questions: new QuestionBroker(),
      registry: createChildRegistry(deps.registry, childDepth, maxDepth),
      sessions: deps.sessions,
      changes: deps.changes,
      settings: deps.settings,
      ...(deps.mcpServers === undefined ? {} : { mcpServers: deps.mcpServers }),
      memory: CHILD_MEMORY_CONTEXT,
      capabilities,
      // 子会话不需要标题：省掉一次只为起名的模型调用
      skipTitle: true,
      emit: collector.emit,
      signal: parent.signal
    })
  )

  if (parent.signal.aborted || reason === 'aborted') {
    throw new Error('子智能体已被中止')
  }
  if (reason === 'error') {
    throw new Error(`子智能体执行失败：${collector.lastError ?? '模型调用或步数预算终止'}`)
  }
  const text = collector.finalText()
  if (text.trim().length === 0) {
    throw new Error('子智能体结束时没有给出文字答复：请把任务与验收标准写具体后重试')
  }
  return {
    sessionId: childSessionId,
    depth: childDepth,
    text,
    files: [...collector.files],
    changes: collector.changes
  }
}

/**
 * 同步执行一次委派：等子智能体跑完才返回结果。
 * 后台委派走 {@link prepareSubagent} + {@link executeSubagentTask}；这里保留给同步调用与测试。
 * @param task 规范化后的任务
 * @param parent 父级运行时状态
 * @param deps 会话仓库、工具、执行器与设置
 * @param maxDepth 允许的最大深度；默认只允许一层
 * @returns 子会话 id、最终答复与改动文件
 */
export async function runSubagentTask(
  task: SubagentTask,
  parent: SubagentParent,
  deps: SubagentDeps,
  maxDepth: number = DEFAULT_SUBAGENT_MAX_DEPTH
): Promise<SubagentOutcome> {
  return executeSubagentTask(task, parent, deps, prepareSubagent(parent, maxDepth))
}

/**
 * 子智能体事件收集器：只留下父级需要的事实。
 * - 文本增量按步累积，最后一步有文字就用它，否则退回上一段有文字的答复；
 * - error 事件记下最后一条，作为工具失败的说明；
 * - file-changed 转发给界面，同时收集改动文件清单；
 * - tool-result 卡片里的 change 汇总成带行数与首次轮次的文件改动。
 */
class SubagentEventCollector {
  private current = ''
  private previous = ''
  private error: string | undefined
  readonly files = new Set<string>()
  private readonly changesByPath = new Map<string, SubagentFileChange>()

  constructor(
    private readonly notifyFilesChanged?: (paths: readonly string[]) => void,
    private readonly forward?: (event: AiEvent) => void
  ) {}

  /** 交给子级 runTurn 的事件出口 */
  readonly emit = (event: AiEvent): void => {
    this.forward?.(event)
    switch (event.type) {
      case 'step-start':
        // 上一步已经结束：有文字就记为「此前最后一段答复」
        if (this.current.trim().length > 0) {
          this.previous = this.current
        }
        this.current = ''
        break
      case 'text-delta':
        this.current += event.text
        break
      case 'error':
        this.error = event.message
        break
      case 'file-changed':
        for (const path of event.paths) {
          this.files.add(path)
        }
        this.notifyFilesChanged?.(event.paths)
        break
      case 'tool-result': {
        const change = event.card?.change
        if (change === undefined) {
          break
        }
        const previous = this.changesByPath.get(change.path)
        this.changesByPath.set(change.path, {
          ...mergeFileChange(previous, change),
          turn: previous?.turn ?? event.turn
        })
        break
      }
      default:
        // 其余事件（思考、工具卡片、用量）属于子会话自己的展示，不进入父级对话
        break
    }
  }

  /** 最终答复：最后一段有文字的助手输出 */
  finalText(): string {
    return this.current.trim().length > 0 ? this.current.trim() : this.previous.trim()
  }

  /** 子级失败时的最后一条错误说明 */
  get lastError(): string | undefined {
    return this.error
  }

  /** 子智能体改过的文件与统计；同一文件跨轮累计行数，轮次取首次改动 */
  get changes(): SubagentFileChange[] {
    return [...this.changesByPath.values()]
  }
}
