import type { AiTokenUsage, ToolParameterSchema } from '../../../shared/ai/types'
import type { ModelReasoningEffort } from '../../../shared/model-config/types'
import type { ToolDefinition } from '../tools/registry'

/** 一次模型调用的连接配置（来自本地 SQLite 的 model_configs 行） */
export interface OpenAiConfig {
  baseUrl: string
  apiKey: string
  modelName: string
  /** 上下文窗口大小（token）：只用于本地用量统计，不进入请求体 */
  contextWindow: number
  /** 思考深度：作为 reasoning_effort 随请求发送 */
  reasoningEffort: ModelReasoningEffort
}

/** 发回模型的工具调用（assistant 消息里的 tool_calls 项） */
export interface ChatToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

/**
 * 消息内容的一段：OpenAI 兼容接口的 content 数组形态。
 * 图片用 data URL 内联发送（多数兼容网关不接受任意 URL，内联字节最稳）。
 */
export type ChatContentPart =
  { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

/**
 * 会话历史中的一条消息，形状与 OpenAI chat/completions 对齐。
 * content 在普通文本消息里是字符串；带图片的用户消息使用内容块数组。
 * tool 消息始终是纯文本 —— 各家网关对「工具结果里放图片」的支持并不一致，
 * 图片改用紧随其后的用户消息发送（见 agentLoop.writeToolResult）。
 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | ChatContentPart[] | null
  tool_calls?: ChatToolCall[]
  tool_call_id?: string
  /**
   * assistant 消息的思考过程（DeepSeek 的 reasoning_content）。
   * 只在请求序列化时按服务商决定是否发送：DeepSeek 思考模式带 tools 时必须原样回传，
   * 其它端点收到这个私有字段没有意义，因此一律剥掉（见 requestMessages）。
   */
  reasoning_content?: string
}

/** 提供给模型的工具声明 */
export interface OpenAiToolSpec {
  type: 'function'
  function: { name: string; description: string; parameters: ToolParameterSchema }
}

/** 流式增量：文本片段、工具调用参数片段或最终 usage（工具调用按 index 合并） */
export interface StreamDelta {
  text?: string
  /** 思考过程增量：与 text 分开累积，界面单独成行 */
  reasoning?: string
  toolCalls?: {
    index: number
    id?: string
    name?: string
    argumentsDelta?: string
  }[]
  /** 服务商在流的末尾返回的本次调用用量 */
  usage?: AiTokenUsage
}

/** 模型流里一帧的最小结构（只声明用到的字段） */
interface StreamChunk {
  choices?: {
    delta?: {
      content?: string | null
      /** DeepSeek 思考模式把推理内容放在这个字段 */
      reasoning_content?: string | null
      /** 部分 OpenAI 兼容网关（如 OpenRouter）使用的字段名 */
      reasoning?: string | null
      tool_calls?: {
        index?: number
        id?: string
        function?: { name?: string; arguments?: string }
      }[]
    }
    finish_reason?: string | null
  }[]
  /** stream_options.include_usage 打开的供应商会在最后追加一帧 usage */
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  } | null
}

/** 工具定义 → 模型可读的 function 列表（P0 不带任何执行期元数据） */
export function toOpenAiTools(tools: ToolDefinition[]): OpenAiToolSpec[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters
    }
  }))
}

/** 首次请求之外最多重试几次；重试只覆盖建立连接阶段 */
const MAX_RETRIES = 5

/** 这些状态码属于临时故障，值得重试；鉴权、参数错误等重试也没用 */
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504])

/** 指数退避：500ms 起步，最长 10s，叠加 ±10% 抖动避免同时重试 */
function retryDelay(attempt: number): number {
  const base = Math.min(500 * 2 ** attempt, 10_000)
  const jitter = base * 0.1 * (Math.random() * 2 - 1)
  return Math.round(base + jitter)
}

/** 可被用户中止打断的等待 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 建立连接并拿到响应头；只有这一阶段能重试。
 * 流一旦开始产出就不再重试，否则会把已经显示给用户的文本重复一遍。
 * @param config 连接配置
 * @param body 已经序列化好的请求体，重试时原样复用
 * @param signal 用户中止信号
 */
async function openStream(
  config: OpenAiConfig,
  body: string,
  signal: AbortSignal
): Promise<Response> {
  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const headers = {
    'Content-Type': 'application/json',
    ...(config.apiKey.length > 0 ? { Authorization: `Bearer ${config.apiKey}` } : {})
  }
  let lastError: unknown
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    if (attempt > 0) {
      const delay = retryDelay(attempt - 1)
      console.warn(`模型请求失败，${delay}ms 后进行第 ${attempt} 次重试`)
      await sleep(delay, signal)
    }
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal
      })
    } catch (error) {
      // 用户中止不是失败，直接向上传播
      if (signal.aborted) throw error
      lastError = error
      continue
    }
    if (response.ok) {
      return response
    }
    const detail = await response.text().catch(() => '')
    const error = new Error(`模型请求失败（HTTP ${response.status}）：${detail.slice(0, 500)}`)
    if (!RETRYABLE_STATUS.has(response.status)) {
      throw error
    }
    lastError = error
  }
  throw lastError
}

/**
 * 调用 OpenAI 兼容的 chat/completions 流式接口。
 * 负责 SSE → 增量、透传取消信号、建立连接失败时重试，
 * 并通过 stream_options.include_usage 请求服务商的真实 token 用量，
 * 同时把模型配置里的思考深度作为 reasoning_effort 发送。
 * @param config 连接配置
 * @param messages 完整会话历史
 * @param tools 工具声明，空数组表示不带工具
 * @param signal 用户中止信号
 */
export async function* streamChat(
  config: OpenAiConfig,
  messages: ChatMessage[],
  tools: OpenAiToolSpec[],
  signal: AbortSignal
): AsyncGenerator<StreamDelta> {
  const response = await openStreamWithFallbacks(config, messages, tools, signal)
  if (!response.body) {
    throw new Error('模型响应没有可读流')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      // 最后一行可能被网络切断，留到下一块再拼
      buffer = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (data === '[DONE]') return
        const delta = parseDelta(data)
        if (delta) yield delta
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/**
 * 建立连接；供应商不认识的参数逐个降级重试。
 * usage 与 reasoning_effort 互不影响：只去掉错误里明确指出的那一个，各自最多降级一次。
 */
async function openStreamWithFallbacks(
  config: OpenAiConfig,
  messages: ChatMessage[],
  tools: OpenAiToolSpec[],
  signal: AbortSignal
): Promise<Response> {
  let includeUsage = true
  let includeReasoning = true
  while (true) {
    try {
      return await openStream(
        config,
        requestBody(config, messages, tools, includeUsage, includeReasoning),
        signal
      )
    } catch (error) {
      // 个别兼容实现会拒绝 stream_options；退回普通流式请求，聊天不中断，只是拿不到 usage
      if (includeUsage && rejectsStreamOptions(error)) {
        console.warn('供应商不支持 stream_options.include_usage，本次不返回真实用量')
        includeUsage = false
        continue
      }
      // 不支持思考深度的模型同样退回：聊天照常，只是这次不携带 reasoning_effort
      if (includeReasoning && rejectsReasoningEffort(error)) {
        console.warn('供应商不支持 reasoning_effort，本次调用不发送思考深度')
        includeReasoning = false
        continue
      }
      throw error
    }
  }
}

/** 构造流式请求体；includeUsage/includeReasoning 为 false 时用于不支持的供应商 */
function requestBody(
  config: OpenAiConfig,
  messages: ChatMessage[],
  tools: OpenAiToolSpec[],
  includeUsage: boolean,
  includeReasoning: boolean
): string {
  return JSON.stringify({
    model: config.modelName,
    messages: requestMessages(config, messages),
    stream: true,
    ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
    ...(includeReasoning ? { reasoning_effort: config.reasoningEffort } : {}),
    ...(tools.length > 0 ? { tools } : {})
  })
}

/**
 * 构造请求里的消息序列。
 *
 * DeepSeek 思考模式带 `tools` 时要求把历史 assistant 消息的 reasoning_content 原样回传，
 * 缺了这个字段会直接 400；其它 OpenAI 兼容服务大多不认识它，原样发过去属于私有字段外泄。
 * 因此只在 DeepSeek 系端点补齐（没有记录思考的历史消息补空串），其余端点一律剥掉。
 */
function requestMessages(config: OpenAiConfig, messages: ChatMessage[]): ChatMessage[] {
  const echoReasoning = isDeepSeekEndpoint(config)
  return messages.map((message) => {
    const { reasoning_content, ...rest } = message
    if (!echoReasoning || rest.role !== 'assistant') {
      return rest
    }
    return { ...rest, reasoning_content: reasoning_content ?? '' }
  })
}

/** 端点是否属于 DeepSeek（按其 base URL 或模型名判断；代理同样可以用模型名命中） */
function isDeepSeekEndpoint(config: OpenAiConfig): boolean {
  return /deepseek/i.test(config.baseUrl) || /deepseek/i.test(config.modelName)
}

/**
 * 判断失败是否因为供应商不认识 stream_options/include_usage。
 * 只在 400/422 且错误详情提到该字段时退回，避免吞掉其它参数错误。
 */
function rejectsStreamOptions(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  return /HTTP (400|422)/.test(error.message) && /stream_options|include_usage/i.test(error.message)
}

/**
 * 判断失败是否因为供应商不认识 reasoning_effort。
 * 同样只在 400/422 且错误详情点名该字段时降级。
 */
function rejectsReasoningEffort(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  // 只认「推理强度参数」本身：DeepSeek 带 tools 时缺 reasoning_content 的报错
  // 也含 reasoning 字样，若一并命中会误删 reasoning_effort 并重试，
  // 网关侧就会看到一条没有推理强度的请求（还白白多打一次上游）。
  return /HTTP (400|422)/.test(error.message) && /reasoning[_\s.-]?effort/i.test(error.message)
}

/**
 * 不带工具跑一次对话，把流式文本收集成完整字符串。
 * 会话标题这类辅助请求复用它，不再写一份 HTTP/SSE 解析。
 * @param config 连接配置
 * @param messages 请求消息
 * @param signal 取消信号
 * @returns 模型输出的全文
 */
export async function completeChat(
  config: OpenAiConfig,
  messages: ChatMessage[],
  signal: AbortSignal
): Promise<string> {
  let text = ''
  for await (const delta of streamChat(config, messages, [], signal)) {
    if (delta.text) {
      text += delta.text
    }
  }
  return text
}

/** 解析一帧 SSE 数据；个别厂商会发送心跳等非 JSON 内容，直接忽略 */
function parseDelta(data: string): StreamDelta | undefined {
  let chunk: StreamChunk
  try {
    chunk = JSON.parse(data) as StreamChunk
  } catch {
    return undefined
  }
  const result: StreamDelta = {}
  const delta = chunk.choices?.[0]?.delta
  if (delta) {
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      result.text = delta.content
    }
    // 思考过程与正文互斥地出现在同一帧里：两个字段名都认，取到哪个用哪个
    const reasoning = delta.reasoning_content ?? delta.reasoning
    if (typeof reasoning === 'string' && reasoning.length > 0) {
      result.reasoning = reasoning
    }
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
      result.toolCalls = delta.tool_calls.map((call) => ({
        index: call.index ?? 0,
        ...(call.id ? { id: call.id } : {}),
        ...(call.function?.name ? { name: call.function.name } : {}),
        ...(call.function?.arguments ? { argumentsDelta: call.function.arguments } : {})
      }))
    }
  }
  // usage 帧通常没有 choices（或 delta 为空），不能因为没文本就丢掉
  const usage = toTokenUsage(chunk.usage)
  if (usage) {
    result.usage = usage
  }
  return Object.keys(result).length > 0 ? result : undefined
}

/** 把服务商的 snake_case usage 归一化为驼峰结构；全零或缺失时返回 undefined */
function toTokenUsage(raw: StreamChunk['usage']): AiTokenUsage | undefined {
  if (!raw) {
    return undefined
  }
  const promptTokens = tokenCount(raw.prompt_tokens)
  const completionTokens = tokenCount(raw.completion_tokens)
  const totalTokens = tokenCount(raw.total_tokens) || promptTokens + completionTokens
  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) {
    return undefined
  }
  return { promptTokens, completionTokens, totalTokens }
}

/** usage 字段可能缺失或为小数；只接受非负有限数，其余按 0 处理 */
function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0
}
