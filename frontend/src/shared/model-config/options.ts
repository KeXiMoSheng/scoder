/**
 * 模型档位解析：模型的可用档位来自一键导入时获取的 /models 响应；
 * 手工新建或旧配置没有这些元数据时，回退到通用档位。
 */
import { formatContextWindow } from '../ai/context'
import {
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_REASONING_EFFORT,
  MODEL_CONTEXT_WINDOW_OPTIONS,
  MODEL_REASONING_EFFORT_OPTIONS
} from './types'

/** 只读取档位字段，便于同时接受 ModelConfig 与 ModelConfigInput 的片段 */
interface CapabilitySource {
  contextWindows?: readonly number[]
  reasoningEfforts?: readonly string[]
}

/** 上下文窗口可选档位：优先用模型自身档位，否则用通用档位 */
export function contextWindowOptions(source?: CapabilitySource | null): number[] {
  const options = source?.contextWindows
  return options && options.length > 0 ? [...options] : [...MODEL_CONTEXT_WINDOW_OPTIONS]
}

/** 思考深度可选档位：优先用模型自身档位；没有元数据时用默认 low / high / max */
export function reasoningEffortOptions(source?: CapabilitySource | null): string[] {
  const options = source?.reasoningEfforts
  return options && options.length > 0 ? [...options] : [...MODEL_REASONING_EFFORT_OPTIONS]
}

/** 在当前档位里挑一个上下文窗口：原值有效就保留，否则取第一个档位 */
export function pickContextWindow(options: readonly number[], current?: number): number {
  if (current !== undefined && options.includes(current)) {
    return current
  }
  return options[0] ?? DEFAULT_MODEL_CONTEXT_WINDOW
}

/** 在当前档位里挑一个思考深度：原值有效就保留，否则取第一个档位 */
export function pickReasoningEffort(options: readonly string[], current?: string): string {
  if (current !== undefined && options.includes(current)) {
    return current
  }
  return options[0] ?? DEFAULT_MODEL_REASONING_EFFORT
}

/**
 * 解析上下文窗口档位：英文逗号分隔，支持 k / M 单位（300k → 300000，1M → 1000000）。
 * 空输入、非法项或非正整数都返回 null；合法结果去重后升序。
 */
export function parseContextWindowList(value: string): number[] | null {
  const tokens = splitList(value)
  if (tokens.length === 0) {
    return null
  }
  const result: number[] = []
  for (const token of tokens) {
    const match = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(token)
    if (!match) {
      return null
    }
    const amount = Number(match[1])
    const unit = match[2]?.toLowerCase()
    const multiplier = unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1
    const tokensCount = amount * multiplier
    if (!Number.isInteger(tokensCount) || tokensCount <= 0) {
      return null
    }
    if (!result.includes(tokensCount)) {
      result.push(tokensCount)
    }
  }
  return result.sort((left, right) => left - right)
}

/** 解析思考深度档位：英文逗号分隔，去重并保留输入顺序；空输入或非法项返回 null */
export function parseReasoningEffortList(value: string): string[] | null {
  const tokens = splitList(value)
  if (tokens.length === 0) {
    return null
  }
  const result: string[] = []
  for (const token of tokens) {
    if (!/^[A-Za-z0-9_-]+$/.test(token)) {
      return null
    }
    if (!result.includes(token)) {
      result.push(token)
    }
  }
  return result
}

/** 上下文窗口数组 → 输入框文本：300000 / 1000000 → 300k,1M */
export function formatContextWindowList(values: readonly number[]): string {
  return values.map(formatContextWindow).join(',')
}

/** 思考深度数组 → 输入框文本 */
export function formatReasoningEffortList(values: readonly string[]): string {
  return values.join(',')
}

/** 中英文逗号都接受，去掉首尾空白与空段 */
function splitList(value: string): string[] {
  return value
    .replace(/，/g, ',')
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
}
