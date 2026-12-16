import { useEffect, useState } from 'react'
import { Bot } from 'lucide-react'
import type { AiSubagentInfo } from '@shared/ai/types'
import { cn } from '../../lib/utils'
import SubagentStatusBadge from '../SubagentStatusBadge'
import type { AiSubagentListProps } from './types'

/** 运行中的耗时：秒以内显示秒，超过一分钟按分秒展示 */
function elapsedLabel(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) {
    return `${total}秒`
  }
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return seconds === 0 ? `${minutes}分钟` : `${minutes}分${seconds}秒`
}

/** 已结算子智能体的相对时间：与 DSH 一样显示「刚刚 / N 分钟前」 */
function relativeLabel(timestamp: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - timestamp) / 60_000)
  if (minutes < 1) {
    return '刚刚'
  }
  if (minutes < 60) {
    return `${minutes}分钟前`
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return `${hours}小时前`
  }
  return `${Math.floor(hours / 24)}天前`
}

function subagentTimeLabel(subagent: AiSubagentInfo, now: number): string {
  if (subagent.status === 'running') {
    return elapsedLabel(now - subagent.startedAt)
  }
  return relativeLabel(subagent.endedAt ?? subagent.startedAt, now)
}

/**
 * 顶部抽屉内的子智能体列表：主智能体 + 本会话全部子智能体。
 * 运行中的行显示旋转的进行中图标与已运行时长，完成后切为对勾与相对时间；
 * 点击任意一行把主会话面板切换到对应视图。
 */
export default function AiSubagentList({
  subagents,
  activeId,
  onSelect
}: AiSubagentListProps): React.JSX.Element {
  const [now, setNow] = useState(() => Date.now())

  // 只有运行中的子智能体需要每秒刷新耗时；全部结束后停掉定时器
  useEffect(() => {
    const running = subagents.some((subagent) => subagent.status === 'running')
    const timer = window.setInterval(() => setNow(Date.now()), running ? 1000 : 30_000)
    return () => window.clearInterval(timer)
  }, [subagents])

  return (
    <section className="shrink-0 border-b border-line" aria-label="子智能体列表">
      <div className="max-h-[45vh] overflow-y-auto p-1">
        <button
          type="button"
          className={cn(
            'flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-[3px] border-none bg-transparent px-1.5 text-left text-[12px] transition-colors',
            activeId === null ? 'bg-hover text-fg' : 'text-dim hover:bg-hover/60 hover:text-fg'
          )}
          aria-current={activeId === null ? 'true' : undefined}
          onClick={() => onSelect(null)}
        >
          <Bot className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">主智能体</span>
        </button>
        {subagents.map((subagent) => {
          const active = subagent.sessionId === activeId
          const timeLabel = subagentTimeLabel(subagent, now)
          return (
            <button
              key={subagent.sessionId}
              type="button"
              className={cn(
                'flex w-full cursor-pointer items-start gap-1.5 rounded-[3px] border-none bg-transparent px-1.5 py-1 text-left transition-colors',
                active ? 'bg-hover text-fg' : 'text-dim hover:bg-hover/60 hover:text-fg'
              )}
              title={`${subagent.name} · ${subagent.description}`}
              aria-current={active ? 'true' : undefined}
              onClick={() => onSelect(subagent.sessionId)}
            >
              <SubagentStatusBadge status={subagent.status} showLabel={false} className="mt-px" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span
                  className={cn(
                    'truncate text-[12px] leading-4',
                    subagent.status === 'running' && 'tool-row-running-text'
                  )}
                >
                  {subagent.description}
                </span>
                <span className="flex items-center gap-1 truncate text-[10px] leading-3.5 text-dim/80">
                  <span className="truncate font-mono">{subagent.name}</span>
                  <span aria-hidden>·</span>
                  <span className="shrink-0">{timeLabel}</span>
                </span>
              </span>
            </button>
          )
        })}
      </div>
    </section>
  )
}
