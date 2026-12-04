import type { MemoryInput } from '../../shared/memory/types'
import { completeChat, type OpenAiConfig } from '../ai/llm/openai'
import { memoryService } from './service'
import {
  EXTRACT_SYSTEM_PROMPT,
  buildExtractPrompt,
  buildTranscript,
  parseCandidates
} from './extract-parse'

/**
 * 自动提炼：在「开启自动生成」时由主进程在每轮对话结束后调用。
 *
 * 纯逻辑（提示词与候选解析）在同目录的 extract-parse.ts，这里只负责发请求、落库与容错。
 * 提炼失败（模型报错、返回不是 JSON、字段非法）一律当作“这轮没有记忆”：
 * 不影响对话本身，也不在界面上报错；落库按作用域 + 标题去重，重复记录只更新原条。
 */

/** 自动提炼的输入：本轮对话内容 + 模型连接 + 当前工作区 */
export interface AutoExtractInput {
  model: OpenAiConfig
  projectPath: string
  /** 本轮用户消息 */
  userText: string
  /** 本轮助手最终输出的正文（不含思考与工具调用） */
  assistantText: string
  signal: AbortSignal
}

/**
 * 提炼并落库本轮值得长期保留的记忆。
 * @param input 本轮对话与模型连接
 * @returns 落库的条数
 */
export async function extractAndSave(input: AutoExtractInput): Promise<number> {
  const candidates = await extractCandidates(input)
  for (const candidate of candidates) {
    memoryService.create(candidate, 'auto')
  }
  return candidates.length
}

/**
 * 只提炼不落库：便于冒烟测试直接断言提炼结果。
 * @param input 本轮对话与模型连接
 * @returns 通过校验、且不与已有记忆重名的候选条目
 */
export async function extractCandidates(input: AutoExtractInput): Promise<MemoryInput[]> {
  const transcript = buildTranscript(input.userText, input.assistantText)
  if (transcript.length === 0) {
    return []
  }
  const existing = memoryService.forPrompt(input.projectPath).map((entry) => entry.title)
  const raw = await completeChat(
    input.model,
    [
      { role: 'system', content: EXTRACT_SYSTEM_PROMPT },
      { role: 'user', content: buildExtractPrompt(transcript, existing) }
    ],
    input.signal
  )
  return parseCandidates(raw, input.projectPath, existing)
}
