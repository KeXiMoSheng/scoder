import { useState } from 'react'
import { ChevronDown, Package } from 'lucide-react'
import MarkdownPreview from '../MarkdownPreview'
import { cn } from '../../lib/utils'
import type { AiCompactionCardProps } from './types'

/**
 * 上下文压缩标记。
 * 原对话照常留在列表里，这张卡片说明「从这里往前的 N 条消息，模型只看到摘要」，
 * 点开可以查看摘要全文——模型与用户看到的是同一份检查点。
 */
export default function AiCompactionCard({
  trigger,
  summary,
  shadowedMessages,
  cwd,
  onOpenFile
}: AiCompactionCardProps): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const triggerLabel = trigger === 'auto' ? '自动压缩' : '手动压缩'

  return (
    <div className="mb-3 overflow-hidden rounded-md border border-line bg-elevated">
      <button
        type="button"
        className="flex w-full cursor-pointer items-center gap-2 border-none bg-transparent px-2.5 py-1.5 text-left text-[12px] text-dim transition-colors hover:bg-hover/60"
        aria-expanded={expanded}
        title={expanded ? '收起摘要' : '查看摘要'}
        onClick={() => setExpanded((previous) => !previous)}
      >
        <Package className="size-3.5 shrink-0" />
        <span className="shrink-0 text-fg">上下文已压缩</span>
        <span className="min-w-0 flex-1 truncate">
          较早的 {shadowedMessages} 条消息已折叠为摘要 · {triggerLabel}
        </span>
        <ChevronDown
          className={cn('size-3.5 shrink-0 transition-transform', expanded && 'rotate-180')}
        />
      </button>
      {expanded ? (
        <div className="border-t border-line px-2.5 py-2">
          <p className="m-0 mb-2 text-[11px] leading-[1.6] text-dim">
            压缩发生时，较早的 {shadowedMessages}{' '}
            条消息被折叠成这份摘要，其后的对话仍按原文发送。完整原文保留在会话日志里，可随时回看。
          </p>
          <MarkdownPreview
            content={summary}
            variant="message"
            workspaceRoot={cwd}
            onOpenFile={onOpenFile}
          />
        </div>
      ) : null}
    </div>
  )
}
