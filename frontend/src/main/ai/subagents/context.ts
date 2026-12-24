/**
 * 提示词里的委派位置：由当前注册表与委派栈推导，agentLoop 每轮现算后交给 buildSystemPrompt。
 * 与任务执行分离，提示词本身不读注册表，也不依赖 Electron。
 */
import type { DelegationPromptContext } from '../prompt'
import type { ToolRegistry } from '../tools/registry'
import { DEFAULT_AI_RUNTIME_SETTINGS } from '../../../shared/ai/settings'
import { currentDelegationFrame } from './frame'
import { DEFAULT_SUBAGENT_MAX_DEPTH, SUBAGENT_TOOL_NAME } from './task'

/**
 * 解析当前 agent 在委派树里的位置。
 * @param registry 当前这一轮可以看到的工具（子智能体会拿到裁剪后的副本）
 * @param teamEnabled 当前模型是否开启智能体团队协作
 * @param maxActiveSubagents 当前设置的并发上限，写进委派规则
 * @returns 根且有委派工具、或任意子智能体时的提示词上下文；其余情况为 undefined
 */
export function subagentPromptContext(
  registry: ToolRegistry,
  teamEnabled = true,
  maxActiveSubagents = DEFAULT_AI_RUNTIME_SETTINGS.maxActiveSubagents
): DelegationPromptContext | undefined {
  const frame = currentDelegationFrame()
  const depth = frame?.depth ?? 0
  const hasTool = teamEnabled && registry.get(SUBAGENT_TOOL_NAME) !== undefined
  if (depth === 0 && !hasTool) {
    return undefined
  }
  return {
    role: depth === 0 ? 'root' : 'child',
    depth,
    maxDepth: DEFAULT_SUBAGENT_MAX_DEPTH,
    maxActiveSubagents,
    canDelegate: hasTool && depth < DEFAULT_SUBAGENT_MAX_DEPTH
  }
}
