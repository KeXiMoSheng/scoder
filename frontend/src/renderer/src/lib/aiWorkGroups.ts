import type { AiMessageView } from '@shared/ai/types'

/** 最终回复之外的一段 AI 工作过程：展开后逐条恢复原始组件 */
export interface AiWorkGroupView {
  type: 'work-group'
  id: string
  /** 按原始顺序排列的工作条目（思考、工具调用、中间说明） */
  messages: AiMessageView[]
  /** 被收起的条目总数，用于折叠头提示 */
  count: number
}

/** 消息列表的渲染条目：普通条目原样展示，完成的工作块可以整体收起 */
export type AiRenderEntry = { type: 'message'; message: AiMessageView } | AiWorkGroupView

/**
 * 这些条目会截断 AI 的连续工作段：
 * - 用户消息：包括生成中途送达的插话，插话前后的操作不能跨过用户输入合并；
 * - 轮次页脚：本轮已经结束，下一轮另算；
 * - 上下文压缩：时间线在这里被系统标记分开，标记必须保持可见。
 */
function endsWorkBlock(message: AiMessageView): boolean {
  return message.kind === 'user' || message.kind === 'turn-footer' || message.kind === 'compaction'
}

/**
 * 把消息序列整理成渲染条目。
 *
 * 只有已经完成的工作段才收起：一个工作段在遇到下一条用户消息、轮次页脚或压缩标记时
 * 结束；列表末尾的工作段仅在全局不在生成时视为结束。正在生成的工作段保持逐条展示。
 *
 * 收起时隐藏的是原始条目本身：思考、工具调用和中间说明都留在组内，展开后仍由原来的
 * 组件逐条渲染，顺序与样式不变。段末尾的助手正文是最终回复，改动清单是结果摘要，
 * 两者都留在折叠区外。只有两个及以上条目时才值得加折叠头，单个条目保持原样。
 */
export function buildAiRenderEntries(
  messages: readonly AiMessageView[],
  running: boolean
): AiRenderEntry[] {
  const entries: AiRenderEntry[] = []
  let block: AiMessageView[] = []

  const flushBlock = (complete: boolean): void => {
    if (block.length === 0) {
      return
    }
    const hasStreaming = block.some(
      (message) => message.kind === 'reasoning' && message.streaming === true
    )
    if (!complete || hasStreaming) {
      for (const message of block) {
        entries.push({ type: 'message', message })
      }
      block = []
      return
    }

    // 改动清单是本轮结果，不随工作过程收起；它总是追加在轮次末尾
    const changes = block.filter((message) => message.kind === 'changes')
    const content = block.filter((message) => message.kind !== 'changes')
    if (content.length === 0) {
      for (const message of block) {
        entries.push({ type: 'message', message })
      }
      block = []
      return
    }

    // 段末的助手正文是最终答复，留在折叠外；其余条目全部作为工作过程
    const last = content[content.length - 1]
    const finalReply = last?.kind === 'assistant' ? last : undefined
    const work = finalReply === undefined ? content : content.slice(0, -1)
    if (work.length < 2) {
      for (const message of block) {
        entries.push({ type: 'message', message })
      }
      block = []
      return
    }

    const first = work[0]!
    entries.push({
      type: 'work-group',
      id: `work-group-${first.id}`,
      messages: work,
      count: work.length
    })
    if (finalReply !== undefined) {
      entries.push({ type: 'message', message: finalReply })
    }
    for (const message of changes) {
      entries.push({ type: 'message', message })
    }
    block = []
  }

  for (const message of messages) {
    if (!endsWorkBlock(message)) {
      block.push(message)
      continue
    }
    // 遇到边界说明前面的 AI 工作段已经结束；边界本身始终单独展示
    flushBlock(true)
    entries.push({ type: 'message', message })
  }
  // 末尾没有边界：不在生成时才认为这一小段已经完成
  flushBlock(!running)

  return entries
}
