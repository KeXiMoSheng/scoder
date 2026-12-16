/**
 * 子智能体委派任务的词法层：工具名、深度预算、任务参数的校验与子级提示词包装。
 * 不依赖 Electron、模型或会话，冒烟测试与工具定义共用这一份规则。
 */
import { randomUUID } from 'node:crypto'

/** 模型看到的委派工具名 */
export const SUBAGENT_TOOL_NAME = 'subagent'

/**
 * 允许的最大委派深度：根为 0，直接子智能体为 1。
 * 默认只允许一层——子智能体不能再往下委派；这是为了成本与错误扩散可控，
 * 与 deepseek-harness 的默认 maxDepth=1 一致。需要更深时只改这一个常量。
 */
export const DEFAULT_SUBAGENT_MAX_DEPTH = 1

/** 单次委派任务说明的字符上限：防止把整份文件或整段历史塞进子级提示词 */
export const MAX_SUBAGENT_PROMPT_CHARS = 20_000

/** 工具行与日志里任务名称的字符上限 */
export const MAX_SUBAGENT_DESCRIPTION_CHARS = 60

/** 一次被规范化后的委派任务 */
export interface SubagentTask {
  /** 三到五个词的任务名称：只用于工具行与结果标题 */
  readonly description: string
  /** 交给子智能体的完整任务说明 */
  readonly prompt: string
}

/** 委派成功时立即返回的激活信息：父级不等子会话完成就能继续推进 */
export interface SubagentActivation {
  /** 模型与界面引用的名字：同一父会话内唯一（agent-1、agent-2…） */
  readonly name: string
  /** 子会话 id：日志在独立的子代理目录里 */
  readonly sessionId: string
  /** 相对根的委派深度 */
  readonly depth: number
  /** 任务说明里的短标题 */
  readonly description: string
}

/**
 * 校验并规范化模型给出的委派参数。
 * description 允许省略：用任务说明的第一行兜底，避免模型为了填名字多花一次调用。
 * @param args 模型给出的工具参数
 * @returns 规范化后的任务
 * @throws Error 任务说明缺失或过长
 */
export function normalizeSubagentTask(args: Record<string, unknown>): SubagentTask {
  const rawPrompt = args.prompt
  if (typeof rawPrompt !== 'string' || rawPrompt.trim().length === 0) {
    throw new Error('参数 prompt 必须是非空字符串：子智能体看不到本会话历史，需要完整的任务说明')
  }
  if (rawPrompt.length > MAX_SUBAGENT_PROMPT_CHARS) {
    throw new Error(`任务说明不能超过 ${MAX_SUBAGENT_PROMPT_CHARS} 个字符`)
  }
  return {
    description: descriptionOf(args.description, rawPrompt),
    prompt: rawPrompt.trim()
  }
}

/**
 * 子智能体收到的用户消息：先给任务名称，再给完整说明。
 * 名称让子级在超长任务里也能分清「这次被要求做什么」，成本只有一个短行。
 * @param task 规范化后的任务
 * @returns 发给子智能体第一轮的用户文本
 */
export function childPromptOf(task: SubagentTask): string {
  return `子任务：${task.description}\n\n${task.prompt}`
}

/**
 * 生成子会话 id：前缀区分于用户会话，随机段沿用 UUID（去掉连字符，满足会话 id 白名单）。
 * @returns 可直接作为会话日志文件名的 id
 */
export function newChildSessionId(): string {
  return `sub-${randomUUID().replace(/-/g, '')}`
}

/**
 * 版本无关地判断一个会话 id 是否属于独立的子智能体会话日志目录。
 * 子会话 id 始终带 `sub-` 前缀；用户会话 id 是随机 UUID，不会撞上。
 * @param id 会话 id
 */
export function isSubagentSessionId(id: string): boolean {
  return id.startsWith('sub-')
}

/** 名称兜底：显式值优先，否则取任务说明的第一行，统一截断 */
function descriptionOf(raw: unknown, prompt: string): string {
  const explicit = typeof raw === 'string' ? raw.trim() : ''
  const source = explicit.length > 0 ? explicit : (prompt.trim().split('\n')[0] ?? '')
  const singleLine = source.replace(/\s+/g, ' ').trim()
  return singleLine.length > MAX_SUBAGENT_DESCRIPTION_CHARS
    ? `${singleLine.slice(0, MAX_SUBAGENT_DESCRIPTION_CHARS - 1)}…`
    : singleLine
}
