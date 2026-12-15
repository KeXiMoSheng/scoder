/**
 * 模型面向的委派工具：把一个可以独立完成的任务交给后台子智能体，立即返回激活信息。
 *
 * 展示与执行都只做三件事：校验参数、启动注入的执行器、把激活信息整理给模型。
 * 真正的循环、会话、容量与完成通知在 subagents/ 里，工具自身不持有任何长生命周期状态。
 */
import type { ToolDefinition, ToolContext } from './registry'
import {
  SUBAGENT_TOOL_NAME,
  normalizeSubagentTask,
  type SubagentActivation,
  type SubagentTask
} from '../subagents/task'
import type { JsonValue } from '../../../shared/ai/types'

/** 启动一次后台委派：由 runtime 注入真实实现，冒烟测试可替换 */
export type SubagentRun = (task: SubagentTask, ctx: ToolContext) => SubagentActivation

/** 委派工具的依赖 */
export interface SubagentToolDeps {
  readonly run: SubagentRun
}

/**
 * 创建 `subagent` 工具。
 * @param deps 委派执行器
 * @returns 可注册进工具注册表的定义
 */
export function createSubagentTool(deps: SubagentToolDeps): ToolDefinition {
  return {
    name: SUBAGENT_TOOL_NAME,
    description:
      '把一个范围明确、可以独立完成的任务交给后台子智能体：它有自己的上下文与独立会话，看不到本会话历史，' +
      '也不能向用户提问。调用立即返回子智能体名字，子智能体在后台运行，不阻塞当前这一轮；完成后会以一条通知消息' +
      '回到本会话（本轮已结束时自动唤醒下一轮）。' +
      '互不依赖的任务可以在同一条消息里发多个 subagent 调用并行推进；适合调研、审查或单点实现，' +
      '不适合需要用户拍板或依赖本会话上下文的改动。多个子智能体共享工作区，让它们改互不重叠的文件；' +
      '收到通知后要自己看 diff 并跑测试。',
    parameters: {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: '三到五个词的任务名称，只用于工具行展示。'
        },
        prompt: {
          type: 'string',
          description:
            '完整、自包含的任务说明：子智能体看不到本会话历史，需要写清目标、相关文件、验收标准与限制。'
        }
      },
      required: ['description', 'prompt'],
      additionalProperties: false
    },
    async execute(args, ctx) {
      const task = normalizeSubagentTask(args)
      const started = deps.run(task, ctx)
      return { text: startText(started), meta: activationMeta(started) }
    },
    presentCall(args) {
      const description = displayDescription(args)
      const prompt = typeof args.prompt === 'string' ? args.prompt : undefined
      return {
        kind: 'generic',
        title: `子智能体 · ${description}`,
        ...(prompt === undefined ? {} : { body: prompt })
      }
    },
    presentResult(args, outcome) {
      return {
        kind: 'generic',
        title: `子智能体 · ${displayDescription(args)}`,
        body: outcome.text
      }
    }
  }
}

/**
 * 回灌给父级模型的启动确认：说明子智能体已在后台运行、完成后会收到通知。
 * 最终答复与改动文件在完成通知里到达，不占用本次工具结果。
 * @param started 激活信息
 */
function startText(started: SubagentActivation): string {
  return [
    `已启动后台子智能体 ${started.name}（${started.description}），子会话 ${started.sessionId}。`,
    '它在自己的上下文里独立执行，不会阻塞当前这一轮；完成后会收到一条通知，期间可以继续做其他工作。',
    '多个子智能体共享同一个工作区：让它们分别修改互不重叠的文件，收到通知后自己看 diff 并跑相关测试。'
  ].join('\n')
}

/** 供日志与界面消费的结构化激活信息（不含文件内容） */
function activationMeta(started: SubagentActivation): JsonValue {
  return {
    name: started.name,
    description: started.description,
    sessionId: started.sessionId,
    depth: started.depth
  }
}

/** 卡片标题用的名称：参数不合法时也不抛错 */
function displayDescription(args: Record<string, unknown>): string {
  const raw = args.description
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim()
  }
  return '委派任务'
}
