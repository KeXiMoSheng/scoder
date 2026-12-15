import { useState, type KeyboardEvent } from 'react'
import { ChevronDown, ChevronRight, Sparkles } from 'lucide-react'
import { cn } from '../../lib/utils'
import type { ReasoningRowProps } from './types'

/**
 * 思考过程的收起摘要：
 * - 流式期间跟着最新一行走，让人看到模型此刻在想什么；
 * - 结束后固定第一行，作为这段思考的一个稳定标签；
 * - 去掉 Markdown 的加粗记号，摘要里不出现星号。
 * @param text 思考全文（可能还在增长）
 * @param streaming 是否仍在流式生成
 */
function summaryOf(text: string, streaming: boolean): string {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const line = streaming ? lines[lines.length - 1] : lines[0]
  return (line ?? '').replaceAll('**', '')
}

/**
 * 一段思考过程的展示（对齐 deepseek-harness 的 ReasoningRow）：
 *
 * 收起时是一行 24px 的安静摘要——[sparkles 图标] 思考 · [最新一行] [思考中]，
 * 与工具调用行同高同风格；点击整行展开完整推理内容。
 * 思考内容属于模型的过程输出，用次级文字色展示，不与最终回答抢视觉。
 */
export default function ReasoningRow({ message }: ReasoningRowProps): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const streaming = message.streaming === true
  const summary = summaryOf(message.text, streaming)

  const toggle = (): void => {
    setExpanded((previous) => !previous)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Enter' && event.key !== ' ') {
      return
    }
    event.preventDefault()
    toggle()
  }

  return (
    <div className="group/reasoning mb-0.5" data-reasoning-state={streaming ? 'running' : 'ok'}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        aria-label="思考"
        className={cn(
          'flex h-6 w-full cursor-pointer items-center gap-1.5 rounded px-1 text-left outline-none',
          'hover:bg-hover/60 focus-visible:ring-1 focus-visible:ring-line'
        )}
        title={summary.length > 0 ? `思考 ${summary}` : '思考'}
        onClick={toggle}
        onKeyDown={handleKeyDown}
      >
        <span className="relative flex size-4 shrink-0 items-center justify-center text-dim">
          {expanded ? (
            <ChevronDown className="size-3.5" />
          ) : (
            <>
              <Sparkles className="size-3.5 group-hover/reasoning:opacity-0" />
              <ChevronRight className="absolute size-3.5 opacity-0 group-hover/reasoning:opacity-100" />
            </>
          )}
        </span>
        <span
          className={cn(
            'shrink-0 text-[13px] leading-6 text-dim',
            streaming && 'tool-row-running-text'
          )}
        >
          思考
        </span>
        {summary.length > 0 ? (
          <>
            <span className="mx-0.5 size-[2px] shrink-0 rounded-full bg-dim/60" aria-hidden />
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-[12px] leading-6 text-dim',
                streaming && 'tool-row-running-text'
              )}
            >
              {summary}
            </span>
          </>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        {streaming ? <span className="ml-1.5 shrink-0 text-[11px] text-dim">思考中</span> : null}
      </div>
      {expanded ? (
        <div className="mt-0.5 mb-1 pr-1 pl-6">
          <div className="max-h-80 overflow-auto rounded-md border border-line bg-base/50 px-2.5 py-2 text-[12px] leading-[1.7] break-words whitespace-pre-wrap text-dim">
            {message.text}
          </div>
        </div>
      ) : null}
    </div>
  )
}
