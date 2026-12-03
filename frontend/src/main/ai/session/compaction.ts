/**
 * 会话上下文压缩：把较早的轮次交给模型总结成一份结构化检查点。
 *
 * 对应 deepseek-harness 的 compaction/compaction-basic，但只保留单进程版本真正需要的部分：
 * - 只在整轮结束（turn/end）处切分，工具调用与结果永远成组，不会拼出非法历史；
 * - 日志只追加一条 compaction/summary，原文不删，展示层照常回放；
 * - 重放时摘要作为一条用户消息放在最前面，其后的消息保持原样；
 * - 摘要请求用当前会话的模型，但输入是压缩过的纯文本记录，
 *   不再把整段历史原样发一遍，避免“为了压缩而先撑爆上下文”。
 */
import type { AiEvent } from '../../../shared/ai/types'
import { lastContextUsage } from '../context'
import { completeChat } from '../llm/openai'
import type { ChatMessage, OpenAiConfig } from '../llm/openai'
import type { SessionStore } from './store'
import type { SessionEvent } from './types'

/** 自动压缩的触发比例：已用上下文达到窗口的这个比例时，在下一轮开始前折叠较早历史 */
export const AUTO_COMPACT_RATIO = 0.8

/** 自动压缩保留最近几轮原文：最近的完整工具结果对继续工作最有用 */
export const AUTO_COMPACT_RETAIN_TURNS = 2

/** 手动压缩不保留：用户点它就是为了腾出空间 */
export const MANUAL_COMPACT_RETAIN_TURNS = 0

/** 窗口已经非常紧张的比例：不再保留最近两轮，全部已完成轮次都进摘要 */
const CRITICAL_COMPACT_RATIO = 0.95

/** 摘要请求里单条用户消息的字符上限 */
const TRANSCRIPT_USER_CHARS = 4000

/** 摘要请求里单条助手消息的字符上限 */
const TRANSCRIPT_ASSISTANT_CHARS = 2000

/** 摘要请求里单条工具结果的字符上限（文件内容常常很长，留开头足够说明状态） */
const TRANSCRIPT_TOOL_CHARS = 1500

/** 摘要请求里单个工具调用参数的字符上限 */
const TRANSCRIPT_ARGS_CHARS = 400

/** 摘要正文的字符上限：防止模型把整段历史原样抄回来 */
const SUMMARY_MAX_CHARS = 12_000

/** 估算用量时给系统提示与工具声明留的固定开销（token）：它们不在 history 里 */
const CONTEXT_OVERHEAD_TOKENS = 2000

/**
 * 摘要请求的系统提示：结构对齐 harness 的检查点格式，
 * 让另一个模型不必看到原文也能接着做。
 */
const SUMMARY_SYSTEM_PROMPT = [
  '你是 AI 编码助手的上下文压缩器。把下面这段较早的对话压缩成一份结构化检查点，使另一个模型能无损接续工作。',
  '',
  '严格按以下 Markdown 结构输出，保留全部小节，用简洁的条目而不是段落；某一节没有内容时写「（无）」：',
  '',
  '## 主要请求与意图',
  '- [用户最初与后续的目标；措辞重要时原样引用]',
  '',
  '## 关键技术概念',
  '- [涉及的技术、框架、模式与约定]',
  '',
  '## 文件与代码',
  '- [确切路径：为什么重要、关键改动或片段]',
  '',
  '## 错误与修复',
  '- [错误：如何解决；以及相关的用户反馈]',
  '',
  '## 待办事项',
  '- [用户明确要求、但还没有完成的工作]',
  '',
  '## 当前进展',
  '- [这份检查点生成时正在做什么]',
  '',
  '## 下一步',
  '- [与最近请求直接相关的下一个动作；没有时写「（无）」]',
  '',
  '## 关键上下文',
  '- [决策与理由、约束、用户偏好、未决问题、继续工作所需的数据]',
  '',
  '规则：',
  '- 用简洁的中文工程语言；保留确切的文件路径、命令、错误信息、标识符、数值与函数签名。',
  '- 忠实记录用户的反馈与明确指令，尤其是纠正。',
  '- 不要提到“压缩”这个动作本身，也不要寒暄或解释。',
  '- 如果对话里已经有 <compacted-summary> 块，那是上一次的检查点：保留仍然成立的事实，丢掉过时内容，把新信息合并进同一份摘要。',
  '- 只输出检查点正文，不要调用任何工具。'
].join('\n')

/** 摘要请求里附在对话记录之后的最后一句指令 */
const SUMMARY_INSTRUCTION = '请按上述结构输出这份对话记录的检查点。'

/**
 * 压缩后放进历史开头的说明。
 * 与 `frameSummary` 一起组成一条用户消息：摘要本身用标签包住，
 * 模型能一眼分清“这是背景”与“这是新消息”。
 */
export const COMPACTION_PREAMBLE =
  '这是对更早对话的压缩摘要，用来释放上下文空间。请把它当作已经确认的背景，不要复述，直接基于其后的消息继续任务。'

/** 摘要标签：重放与摘要请求都靠它识别“这里已经有一份旧检查点” */
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/** 一次压缩的切分计划：折叠到哪个事件为止 */
export interface CompactionPlan {
  /** 被折叠的最后一个事件的 seq（含） */
  throughSeq: number
}

/** 一次压缩的结果：摘要正文、折叠条数与压缩后的估算用量 */
export interface CompactionOutcome {
  summary: string
  shadowedMessages: number
  estimatedTokens: number
}

/** 摘要生成器的入参：模型连接与已经压好的对话记录 */
export interface SummarizeInput {
  model: OpenAiConfig
  transcript: string
  signal: AbortSignal
}

/** 摘要生成器；测试可以注入假实现，不必真的发网络请求 */
export type Summarize = (input: SummarizeInput) => Promise<string>

/** 执行一次压缩所需的依赖 */
export interface CompactSessionOptions {
  sessions: SessionStore
  cwd: string
  sessionId: string
  model: OpenAiConfig
  trigger: 'auto' | 'manual'
  /** 保留最近几轮原文；手动压缩传 0 */
  retainTurns: number
  signal: AbortSignal
  /**
   * 最低上下文占比：低于它直接拒绝，不写任何事件。
   * 手动压缩传 50%，自动压缩已经先看过阈值，不传。
   */
  minUsageRatio?: number
  /** 摘要生成器；缺省走当前会话的模型 */
  summarize?: Summarize
}

/** 自动压缩所需的依赖：在每轮开始前调用，失败不阻塞本轮 */
export interface AutoCompactOptions {
  sessions: SessionStore
  cwd: string
  sessionId: string
  model: OpenAiConfig
  signal: AbortSignal
  emit: (event: AiEvent) => void
  /** 测试用的摘要生成器 */
  summarize?: Summarize
}

/** 取日志里最后一次压缩事件；没有压缩过时返回 null */
export function latestCompaction(
  events: readonly SessionEvent[]
): Extract<SessionEvent, { type: 'compaction/summary' }> | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'compaction/summary') {
      return event
    }
  }
  return null
}

/**
 * 选出本次压缩可以折叠到哪里：只切在整轮结束处，并保留最近若干轮原文。
 * @param events 按 seq 排好的事件
 * @param retainTurns 保留最近几轮原文；0 表示折叠全部已结束的轮次
 * @returns 切分计划；没有可折叠的轮次时返回 null
 */
export function planCompaction(
  events: readonly SessionEvent[],
  retainTurns: number
): CompactionPlan | null {
  const previous = latestCompaction(events)
  const afterSeq = previous?.data.throughSeq ?? -1
  // 上一次摘要之后新结束的轮次；摘要事件本身也在其中，不影响 turn/end 的统计
  const turnEnds = events.filter((event) => event.seq > afterSeq && event.type === 'turn/end')
  const boundaryIndex = turnEnds.length - Math.max(0, retainTurns) - 1
  if (boundaryIndex < 0) {
    return null
  }
  const throughSeq = turnEnds[boundaryIndex].seq
  // 覆盖区间里至少要有一条用户或助手消息，否则压缩没有意义
  const coversMessages = events.some(
    (event) =>
      event.seq > afterSeq &&
      event.seq <= throughSeq &&
      (event.type === 'user/message' || event.type === 'assistant/message')
  )
  return coversMessages ? { throughSeq } : null
}

/**
 * 给摘要请求准备对话记录。
 * 不直接复用 ChatMessage[]：图片会变成巨大 base64，工具结果动辄上万字符，
 * 到了窗口阈值时再原样发送只会让摘要请求同样溢出。
 * @param messages 被折叠区间的模型可见历史（已应用上一次压缩）
 * @param budgetChars 整份记录的字符预算；超出时逐级收紧单条上限
 */
export function buildTranscript(messages: readonly ChatMessage[], budgetChars: number): string {
  let scale = 1
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const text = renderTranscript(messages, scale)
    if (text.length <= budgetChars) {
      return text
    }
    scale /= 2
  }
  const text = renderTranscript(messages, 0.125)
  if (text.length <= budgetChars) {
    return text
  }
  // 逐级收紧后仍然超预算：保留最近的记录，前面用一行说明兜住
  return `（更早的记录已省略）\n${text.slice(text.length - budgetChars)}`
}

/** 按给定比例渲染对话记录 */
function renderTranscript(messages: readonly ChatMessage[], scale: number): string {
  const toolNames = new Map<string, string>()
  const blocks: string[] = []
  for (const message of messages) {
    if (message.role === 'user') {
      const text = contentText(message.content)
      if (text.length > 0) {
        blocks.push(`## 用户\n${clip(text, TRANSCRIPT_USER_CHARS * scale)}`)
      }
      continue
    }
    if (message.role === 'assistant') {
      const text = contentText(message.content)
      if (text.length > 0) {
        blocks.push(`## 助手\n${clip(text, TRANSCRIPT_ASSISTANT_CHARS * scale)}`)
      }
      for (const call of message.tool_calls ?? []) {
        toolNames.set(call.id, call.function.name)
        blocks.push(
          `## 工具调用 ${call.function.name}\n` +
            clip(call.function.arguments, TRANSCRIPT_ARGS_CHARS * scale)
        )
      }
      continue
    }
    if (message.role === 'tool') {
      const name = toolNames.get(message.tool_call_id ?? '') ?? '工具'
      blocks.push(
        `## 工具结果 ${name}\n${clip(contentText(message.content), TRANSCRIPT_TOOL_CHARS * scale)}`
      )
    }
  }
  return blocks.join('\n\n')
}

/** 提取消息内容里的文本；图片只保留占位说明，不把 base64 送进摘要请求 */
function contentText(content: ChatMessage['content']): string {
  if (content === null) {
    return ''
  }
  if (typeof content === 'string') {
    return content
  }
  return content.map((part) => (part.type === 'text' ? part.text : '[图片]')).join('\n')
}

/** 截断一段文本；保留开头（目标与意图通常写在前面） */
function clip(text: string, maxChars: number): string {
  const limit = Math.max(200, Math.round(maxChars))
  const chars = [...text]
  if (chars.length <= limit) {
    return text
  }
  return `${chars.slice(0, limit).join('')}…（已截断）`
}

/**
 * 粗略估算文本的 token 数：ASCII 约 4 字符 1 token，中文等宽字符约 1 字符 1 token。
 * 只用于压缩刚完成、还没有真实 usage 时的面板展示，不参与任何请求构造。
 */
export function estimateTokens(text: string): number {
  let ascii = 0
  let wide = 0
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) < 128) {
      ascii += 1
    } else {
      wide += 1
    }
  }
  return Math.ceil(ascii / 4 + wide * 0.9)
}

/**
 * 估算一组 ChatMessage 的 token 数。
 * 图片按固定值计：真实图片 token 由服务商决定，这里只求量级正确。
 * @param messages 已经应用压缩后的模型可见历史
 */
export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  let total = 0
  for (const message of messages) {
    total += 4
    total += contentTokens(message.content)
    for (const call of message.tool_calls ?? []) {
      total += 8 + estimateTokens(call.function.name) + estimateTokens(call.function.arguments)
    }
  }
  return Math.round(total)
}

/** 内容块的估算 token：文本按字数，图片给一个固定的量级 */
function contentTokens(content: ChatMessage['content']): number {
  if (content === null) {
    return 0
  }
  if (typeof content === 'string') {
    return estimateTokens(content)
  }
  let total = 0
  for (const part of content) {
    total += part.type === 'text' ? estimateTokens(part.text) : 800
  }
  return total
}

/** 把摘要包装成重放时放在历史最前面的用户消息内容 */
export function frameSummary(summary: string): string {
  return `${COMPACTION_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}\n${summary}\n${SUMMARY_CLOSE_TAG}`
}

/** 摘要输入的长度预算：窗口的一半字符数，给系统提示与摘要输出留出余量 */
function transcriptBudget(contextWindow: number): number {
  return Math.min(200_000, Math.max(12_000, Math.floor(contextWindow * 0.5)))
}

/** 默认摘要生成器：用当前会话的模型跑一次不带工具的补全 */
export async function summarizeWithModel(input: SummarizeInput): Promise<string> {
  const raw = await completeChat(
    input.model,
    [
      { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `以下是要压缩的对话记录：\n\n${input.transcript}\n\n${SUMMARY_INSTRUCTION}`
      }
    ],
    input.signal
  )
  return normalizeSummary(raw)
}

/** 清洗摘要：去首尾空白，必要时截断到上限 */
function normalizeSummary(raw: string): string {
  const text = raw.trim()
  const chars = [...text]
  if (chars.length <= SUMMARY_MAX_CHARS) {
    return text
  }
  return `${chars.slice(0, SUMMARY_MAX_CHARS).join('')}\n…（摘要已截断）`
}

/**
 * 执行一次压缩：选边界、生成摘要、追加一条 compaction/summary 事件。
 * 原文一律保留，只有重放会按这条事件折叠历史。
 * @returns 压缩结果；没有可折叠的轮次时返回 null，不写任何事件
 */
export async function compactSession(
  options: CompactSessionOptions
): Promise<CompactionOutcome | null> {
  const { sessions, cwd, sessionId, model, trigger, retainTurns, signal } = options
  const events = await sessions.events(cwd, sessionId)
  if (options.minUsageRatio !== undefined) {
    const usage = lastContextUsage(events, model.contextWindow)
    const ratio = model.contextWindow > 0 ? usage.usedTokens / model.contextWindow : 0
    if (ratio < options.minUsageRatio) {
      const threshold = Math.round(options.minUsageRatio * 100)
      const percent = Math.min(100, Math.round(ratio * 100))
      throw new Error(`上下文用量还没到 ${threshold}%（当前 ${percent}%），暂时不需要压缩`)
    }
  }
  const plan = planCompaction(events, retainTurns)
  if (plan === null) {
    return null
  }
  // 被折叠的区间在模型眼里是什么样（含上一次压缩的摘要）
  const covered = await sessions.historyThrough(cwd, sessionId, plan.throughSeq)
  if (covered.length === 0) {
    return null
  }
  const transcript = buildTranscript(covered, transcriptBudget(model.contextWindow))
  const summarize = options.summarize ?? summarizeWithModel
  const raw = await summarize({ model, transcript, signal })
  signal.throwIfAborted()
  const summary = normalizeSummary(raw)
  if (summary.length === 0) {
    throw new Error('模型没有返回可用的摘要')
  }
  // 压缩后模型看到的是：摘要消息 + 保留在边界之后的消息
  const tail = await sessions.historyTail(cwd, sessionId, plan.throughSeq)
  const estimatedTokens =
    estimateMessagesTokens([{ role: 'user', content: frameSummary(summary) }, ...tail]) +
    CONTEXT_OVERHEAD_TOKENS
  await sessions.record(cwd, sessionId, [
    {
      type: 'compaction/summary',
      data: {
        summary,
        throughSeq: plan.throughSeq,
        shadowedMessages: covered.length,
        trigger,
        estimatedTokens
      }
    }
  ])
  return { summary, shadowedMessages: covered.length, estimatedTokens }
}

/**
 * 每轮开始前的自动压缩：只有接近窗口上限才动手，失败只记日志、不打断本轮。
 * @param options 会话、模型、取消信号与事件出口
 */
export async function compactBeforeTurn(options: AutoCompactOptions): Promise<void> {
  const { sessions, cwd, sessionId, model, signal, emit } = options
  const events = await sessions.events(cwd, sessionId)
  const usage = lastContextUsage(events, model.contextWindow)
  if (usage.usedTokens <= 0 || usage.usedTokens < model.contextWindow * AUTO_COMPACT_RATIO) {
    return
  }
  // 已经非常紧张时不再保留原文：宁可最近几轮也进摘要，也不要下一次请求直接溢出
  const critical = usage.usedTokens >= model.contextWindow * CRITICAL_COMPACT_RATIO
  const preferred = critical ? 0 : AUTO_COMPACT_RETAIN_TURNS
  // 轮次还不够“保留最近两轮”时，退化为折叠全部：已经到了阈值，能腾多少是多少
  const retainTurns = planCompaction(events, preferred) === null && preferred > 0 ? 0 : preferred
  let outcome: CompactionOutcome | null
  try {
    outcome = await compactSession({
      sessions,
      cwd,
      sessionId,
      model,
      trigger: 'auto',
      retainTurns,
      signal,
      ...(options.summarize === undefined ? {} : { summarize: options.summarize })
    })
  } catch (error) {
    // 用户中止要照常向上传播，让本轮按中止流程收尾
    if (signal.aborted) {
      throw error
    }
    console.warn('自动压缩上下文失败，本轮按原历史继续', error)
    return
  }
  if (outcome === null) {
    return
  }
  emit({
    type: 'compaction',
    trigger: 'auto',
    summary: outcome.summary,
    shadowedMessages: outcome.shadowedMessages
  })
  emit({
    type: 'context-usage',
    usage: {
      usedTokens: outcome.estimatedTokens,
      limitTokens: model.contextWindow,
      estimated: true
    }
  })
}
