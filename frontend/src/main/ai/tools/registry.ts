import type { JsonValue, ToolCardView, ToolParameterSchema } from '../../../shared/ai/types'
import type { McpPromptServer } from '../../../shared/mcp/types'
import type { ObservationStore } from '../fs/observation'
import type { FileSystemService } from '../fs/service'
import type { ToolImageRef } from '../images/types'
import type { OpenAiConfig } from '../llm/openai'
import type { QuestionBroker } from '../questions/broker'
import type { SkillRecord } from '../skills/discover'
import type { SubagentSettlement } from '../subagents/notice'

/** 工具执行上下文：由循环在每次调用时构造，工具不得跨调用缓存 */
export interface ToolContext {
  fs: FileSystemService
  /** 会话工作目录（P0 恒为工作区根） */
  cwd: string
  sessionId: string
  /** 本次工具调用的 id：ask_user_question 的挂起问题与回答按它关联 */
  callId: string
  /**
   * 向用户提问并等待回答的协调器。
   * 工具只负责声明问题；挂起、作答与中止都由它统一管理。
   */
  questions: QuestionBroker
  /** 会话级“已读”观测：写工具据此拿到 createIfAbsent / replaceIfVersion 意图 */
  observation: ObservationStore
  /** 用户中止本轮对话时触发；长耗时工具必须转发 */
  signal: AbortSignal
  /**
   * 当前模型是否声明支持图片输入。
   * 图片类工具据此在注册表之外再做一次门禁：即使调用绕过工具声明也要被拒绝。
   */
  supportsVision: boolean
  /**
   * 本轮可用的技能：与系统提示里的技能清单同源（见 loop/agentLoop.ts）。
   * skill 工具只按名字取用，不再自己扫盘，避免「提示里列了」和「加载得到」两套口径。
   */
  skills: readonly SkillRecord[]
  /**
   * 本轮模型连接。
   * 目前只有 subagent 工具使用：子智能体必须沿用父级同一份模型配置。
   */
  model?: OpenAiConfig
  /** 本轮模型配置主键：子会话的 turn/start 要记录同一个来源 */
  modelConfigId?: number
  /** 当前已连接的 MCP 服务端：子智能体的系统提示据此描述外部工具 */
  mcpServers?: readonly McpPromptServer[]
  /**
   * 当前模型是否开启智能体团队协作。
   * 关闭时即使模型绕过工具清单发起 subagent 调用，执行期也拒绝。
   */
  teamEnabled?: boolean
  /**
   * 通知界面有文件落盘（相对工作区根）。
   * 工具自己的改动由循环统一通知；这条通道供启动子智能体的工具转交子级改动。
   */
  notifyFilesChanged?: (paths: readonly string[]) => void
  /**
   * 后台子智能体完成后的通知出口（主进程 AI 服务注入）。
   * 子智能体在独立会话跑完才调用，可能发生在父级本轮已结束之后；
   * 循环把它从 RunTurnOptions 原样传进来，工具自己不持有生命周期。
   */
  onSubagentSettled?: (settlement: SubagentSettlement) => void
}

/** 一次落盘改动的基线信息：循环据此为本轮第一次改动保存快照 */
export interface ToolChangeRecord {
  /** 相对工作区根的文件路径 */
  path: string
  /** 改动前内容（LF 换行）；新建文件或无法读取时为 null */
  before: string | null
  /** A 本轮新建，M 本轮修改 */
  status: 'A' | 'M'
}

/**
 * 工具的规范输出：text 给模型，meta 给 UI（可回放）。
 * image 是本次调用产生的图片：随工具结果落进会话日志，
 * 并在工具结果之后作为一条图片消息发给模型（见 agentLoop.writeToolResult）。
 */
export interface ToolOutcome {
  text: string
  meta?: JsonValue
  /** 本次调用产出的图片引用（只有 read_image 这类工具会填） */
  image?: ToolImageRef
  /** 本次调用落盘的文件（相对工作区根）：循环据此通知界面刷新 */
  changedPaths?: string[]
  /** 本次改动用于记录本轮 diff 基线；不进入日志与卡片 */
  change?: ToolChangeRecord
}

/**
 * 工具定义。
 * 工具只描述“做什么”和“怎么给模型看”，不持有文件句柄、不做工作区边界判断：
 * 边界由 fs.resolve 保证，“先读后改”由写工具通过 ctx.observation 落实。
 */
export interface ToolDefinition {
  name: string
  description: string
  /**
   * 参数 schema，直接转成模型的 function.parameters。
   * 内置工具用 JsonSchemaObject 手写；MCP 工具原样透传服务端公布的 schema。
   */
  parameters: ToolParameterSchema
  /** 声明为 true 才允许与同批次的兄弟调用并发；P0 一律串行 */
  isConcurrencySafe?: (args: Record<string, unknown>) => boolean
  /**
   * 只有当前模型声明支持图片输入时才把该工具下发给模型。
   * 这样文本模型不会看到一个注定失败的读图工具，也不会为此浪费一次工具调用。
   */
  requiresVision?: boolean
  /**
   * 单次调用的合作式时限（毫秒），不声明表示不限时。
   * 只有转发 ctx.signal 的工具才可能被准时打断；到点后以失败结果回灌给模型，
   * 由模型自己决定重试、换方法还是放弃。当前工具都是短任务，先把口子留在这里。
   */
  timeoutMs?: number
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutcome>
  /** 执行前推导的挂起卡片（纯函数，只依赖参数，供实时展示与回放） */
  presentCall?: (args: Record<string, unknown>) => ToolCardView | undefined
  /** 执行后推导的完成卡片（纯函数，只依赖参数与结果） */
  presentResult?: (args: Record<string, unknown>, outcome: ToolOutcome) => ToolCardView | undefined
}

/** 一次工具调用的结果：失败也作为文本回灌给模型，让它可以自我纠正 */
export interface ToolExecutionResult {
  ok: boolean
  text: string
  card?: ToolCardView
  /** 本次调用产出的图片（成功且有图片时才有） */
  image?: ToolImageRef
  /** 本次调用落盘的文件（相对工作区根） */
  changedPaths?: string[]
  /** 本次改动的基线信息：只供循环记录快照，不进入日志与卡片 */
  change?: ToolChangeRecord
}

/** 从参数表读取必填字符串（模型偶尔传 null 或空串） */
export function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`参数 ${key} 必须是非空字符串`)
  }
  return value
}

/** 从参数表读取可选字符串 */
export function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/** 从参数表读取可选整数，越界时落到 upper 上 */
export function optionalInteger(
  args: Record<string, unknown>,
  key: string,
  fallback: number,
  upper: number
): number {
  const value = args[key]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return fallback
  return Math.min(value, upper)
}

/** 统一把未知异常转成可读文本 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 取工具输出里某个 XML 标签的内容，用作卡片正文。
 * 模型需要 `<path>` / `<entries>` 这类包裹来定位结果，卡片只需要主体内容，
 * 所以展开时去掉标签，避免噪声。
 * @param text 工具输出的完整文本
 * @param tag 标签名（内部常量，不来自用户输入）
 * @returns 标签内容；找不到时返回原文
 */
export function sectionText(text: string, tag: string): string {
  const matched = new RegExp(`<${tag}>\\n?([\\s\\S]*?)\\n?</${tag}>`).exec(text)
  return matched ? matched[1] : text
}

/**
 * 工具注册表：名称 → 定义。
 * 与 deepseek-harness 的 ctx.tools 同构，但不引入依赖注入与事件总线：
 * 写策略通过 ctx.observation 以普通方法调用落实，不需要 waterfall。
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>()

  /**
   * 注册一个工具。
   * 内置工具在装配阶段注册一次；MCP 工具随连接增删，靠返回的注销函数回收。
   * @param definition 工具定义
   * @returns 注销函数；重复调用安全
   * @throws 工具重名时抛出：调用方必须先注销旧定义
   */
  register(definition: ToolDefinition): () => void {
    if (this.tools.has(definition.name)) {
      throw new Error(`工具重名：${definition.name}`)
    }
    this.tools.set(definition.name, definition)
    return () => {
      // 只删除自己注册的那一份：同名工具可能已经被下一次同步替换
      if (this.tools.get(definition.name) === definition) {
        this.tools.delete(definition.name)
      }
    }
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()]
  }

  /**
   * 执行一次模型发起的工具调用。
   * 失败不抛出：错误文本会作为工具结果回灌，模型据此重试或换路径。
   * @param name 工具名
   * @param rawArguments 模型给出的 JSON 字符串
   * @param ctx 执行上下文
   */
  async execute(
    name: string,
    rawArguments: string,
    ctx: ToolContext
  ): Promise<ToolExecutionResult> {
    const tool = this.tools.get(name)
    if (!tool) {
      return { ok: false, text: `未知工具：${name}` }
    }
    let args: Record<string, unknown>
    try {
      args = parseArguments(rawArguments)
    } catch (error) {
      return { ok: false, text: `工具参数不是合法的 JSON 对象：${errorMessage(error)}` }
    }
    const missing = (tool.parameters.required ?? []).filter((key) => !(key in args))
    if (missing.length > 0) {
      return { ok: false, text: `缺少必填参数：${missing.join(', ')}` }
    }
    // 工作区边界由 fs.resolve 保证；先读后改由 ctx.observation 在写工具内落实
    const timeout = tool.timeoutMs === undefined ? undefined : new AbortController()
    const timer =
      timeout === undefined ? undefined : setTimeout(() => timeout.abort(), tool.timeoutMs)
    try {
      const signal =
        timeout === undefined ? ctx.signal : AbortSignal.any([ctx.signal, timeout.signal])
      const outcome = await tool.execute(args, { ...ctx, signal })
      // presentResult 缺失时用挂起卡片 + 结果文本兜底，保证每个工具都能展开看输出
      const card = tool.presentResult?.(args, outcome) ?? resultFallback(tool, args, outcome)
      return {
        ok: true,
        text: outcome.text,
        ...(card ? { card } : {}),
        ...(outcome.image ? { image: outcome.image } : {}),
        ...(outcome.changedPaths && outcome.changedPaths.length > 0
          ? { changedPaths: outcome.changedPaths }
          : {}),
        ...(outcome.change ? { change: outcome.change } : {})
      }
    } catch (error) {
      // 用户中止不是工具失败：向上传播，让循环以 aborted 收尾
      if (ctx.signal.aborted) throw error
      if (timeout?.signal.aborted) {
        return { ok: false, text: `工具执行超时（超过 ${tool.timeoutMs}ms），已中止` }
      }
      return { ok: false, text: `工具执行失败：${errorMessage(error)}` }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}

/**
 * 结果卡片的兜底：工具没有定义 presentResult 时，
 * 用挂起卡片的标题加结果文本拼一个可展开的通用卡片。
 */
function resultFallback(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  outcome: ToolOutcome
): ToolCardView | undefined {
  const callCard = tool.presentCall?.(args)
  if (outcome.text.length === 0) {
    return callCard
  }
  return {
    kind: callCard?.kind ?? 'generic',
    title: callCard?.title ?? tool.name,
    body: outcome.text,
    ...(callCard?.path ? { path: callCard.path } : {})
  }
}

/** 解析模型给出的工具参数；只接受 JSON 对象 */
function parseArguments(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) return {}
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('期望一个 JSON 对象')
  }
  return parsed as Record<string, unknown>
}
