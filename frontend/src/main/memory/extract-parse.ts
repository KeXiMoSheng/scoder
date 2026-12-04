/**
 * 自动提炼的纯逻辑：提示词、对话拼接与候选解析。
 *
 * 这里不碰数据库也不发请求，便于冒烟测试直接断言解析规则；
 * 真正的模型调用与落库在 extract.ts。
 */

import type { MemoryCategory, MemoryInput, MemoryScope } from '../../shared/memory/types'
import { categoriesOf } from '../../shared/memory/types'
import { parseMemoryInput } from './validate'

/** 一轮对话最多提炼几条：多写只会稀释记忆质量 */
export const MAX_MEMORIES_PER_TURN = 3

/** 提炼时喂给模型的对话长度上限：只取这一轮的首尾，超出的截断 */
const MAX_TRANSCRIPT_CHARS = 6_000

/** 提炼时附带的已有标题上限：太多会挤占对话本身 */
const MAX_EXISTING_TITLES = 60

/** 提炼提示词：只讲判断标准与输出格式，不做对话本身 */
export const EXTRACT_SYSTEM_PROMPT = [
  '你是 scoder 的记忆整理器：从一轮编程对话里提炼值得长期保留的记忆。',
  '只提炼用户明确表达、或对话中已经确认的结论；不要提炼寒暄、临时任务状态、能从代码里直接读到的内容，也不要提炼密码、密钥、令牌等敏感信息。',
  '分类只能是：convention（开发规范）、info（项目信息）、lesson（经验教训）、preference（用户偏好，仅限跨工作区通用的个人习惯）。',
  '一条记忆只讲一件事；没有值得保留的内容就返回空数组。',
  '只输出严格的 JSON 数组，不要 Markdown 代码块、不要任何解释。'
].join('\n')

/** 把本轮对话拼成提炼输入 */
export function buildTranscript(userText: string, assistantText: string): string {
  const user = userText.trim()
  const assistant = assistantText.trim()
  if (user.length === 0 || assistant.length === 0) {
    return ''
  }
  const text = `用户：${user}\n\n助手：${assistant}`
  return text.length > MAX_TRANSCRIPT_CHARS ? text.slice(0, MAX_TRANSCRIPT_CHARS) : text
}

/** 提炼请求的正文：对话 + 已有标题 + 输出格式 */
export function buildExtractPrompt(transcript: string, existingTitles: readonly string[]): string {
  const existing =
    existingTitles.length > 0
      ? `已有记忆标题（不要重复记录）：\n${existingTitles
          .slice(0, MAX_EXISTING_TITLES)
          .map((title) => `- ${title}`)
          .join('\n')}`
      : '已有记忆：无。'
  return [
    '这一轮对话：',
    transcript,
    '',
    existing,
    '',
    `最多提炼 ${MAX_MEMORIES_PER_TURN} 条，输出形如：`,
    '[{"scope":"project","category":"convention","title":"一句话标题","keywords":"关键词1, 关键词2","content":"背景与结论"}]',
    'scope 只能是 project 或 global；category 为 preference 时 scope 必须是 global，其余分类必须是 project。'
  ].join('\n')
}

/**
 * 解析模型返回的候选：容忍代码块包裹与前后噪声，逐条校验；
 * 非法条目直接丢弃，不因为一条坏数据丢掉整批。
 * @param raw 模型输出
 * @param projectPath 项目记忆的归属工作区
 * @param existingTitles 已有标题（不区分大小写去重）
 */
export function parseCandidates(
  raw: string,
  projectPath: string,
  existingTitles: readonly string[] = []
): MemoryInput[] {
  const parsed = parseJsonArray(raw)
  if (parsed === null) {
    return []
  }
  const seen = new Set(existingTitles.map((title) => title.trim().toLowerCase()))
  const result: MemoryInput[] = []
  for (const item of parsed) {
    if (result.length >= MAX_MEMORIES_PER_TURN) {
      break
    }
    const candidate = toCandidate(item, projectPath)
    if (candidate === null) {
      continue
    }
    const key = candidate.title.toLowerCase()
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    result.push(candidate)
  }
  return result
}

/** 单条候选 → 校验后的记忆输入；非法时返回 null */
function toCandidate(raw: unknown, projectPath: string): MemoryInput | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const record = raw as Record<string, unknown>
  const scope: MemoryScope = record.scope === 'global' ? 'global' : 'project'
  const category = normalizeCategory(record.category, scope)
  try {
    return parseMemoryInput({
      scope,
      projectPath,
      category,
      title: record.title,
      keywords: record.keywords,
      content: record.content
    })
  } catch {
    return null
  }
}

/** 分类归一：不属于该作用域时落回缺省分类（用户级只有偏好，项目级先进项目信息） */
function normalizeCategory(raw: unknown, scope: MemoryScope): MemoryCategory {
  const allowed = categoriesOf(scope)
  if (typeof raw === 'string' && (allowed as readonly string[]).includes(raw)) {
    return raw as MemoryCategory
  }
  return scope === 'global' ? 'preference' : 'info'
}

/** 从模型输出里取出 JSON 数组：允许 Markdown 代码块包裹，定位第一个 [ 到最后一个 ] */
function parseJsonArray(raw: string): unknown[] | null {
  const text = raw.trim()
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start < 0 || end <= start) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1))
    return Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}
