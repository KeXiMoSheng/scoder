import { CheckCircle2, CircleSlash, Loader2, XCircle } from 'lucide-react'
import type { AiSubagentStatus } from '@shared/ai/types'
import { cn } from '../../lib/utils'
import type { SubagentStatusBadgeProps } from './types'

const STATUS_META: Record<
  AiSubagentStatus,
  {
    label: string
    Icon: typeof Loader2
    iconClassName: string
    textClassName: string
  }
> = {
  running: {
    label: '运行中',
    Icon: Loader2,
    iconClassName: 'animate-spin text-fg',
    textClassName: 'text-fg'
  },
  completed: {
    label: '已完成',
    Icon: CheckCircle2,
    iconClassName: 'text-link',
    textClassName: 'text-dim'
  },
  error: {
    label: '执行失败',
    Icon: XCircle,
    iconClassName: 'text-danger',
    textClassName: 'text-danger'
  },
  aborted: {
    label: '已中止',
    Icon: CircleSlash,
    iconClassName: 'text-dim/60',
    textClassName: 'text-dim'
  }
}

/**
 * 子智能体状态指示：列表里只显示图标，子智能体视图里图标 + 文字。
 * 两种形态共用同一套状态 → 图标 / 文案映射，避免各自维护一份。
 */
export default function SubagentStatusBadge({
  status,
  showLabel = true,
  className
}: SubagentStatusBadgeProps): React.JSX.Element {
  const { label, Icon, iconClassName, textClassName } = STATUS_META[status]
  return (
    <span
      role={showLabel ? undefined : 'img'}
      aria-label={showLabel ? undefined : label}
      className={cn(
        'inline-flex shrink-0 items-center',
        showLabel && `gap-1 text-[11px] ${textClassName}`,
        className
      )}
    >
      <Icon className={cn(showLabel ? 'size-3' : 'size-3.5', iconClassName)} aria-hidden="true" />
      {showLabel ? (
        <span className={status === 'running' ? 'tool-row-running-text' : undefined}>{label}</span>
      ) : null}
    </span>
  )
}
