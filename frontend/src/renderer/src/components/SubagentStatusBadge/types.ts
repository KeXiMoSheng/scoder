/** SubagentStatusBadge 组件的对外类型定义 */
import type { AiSubagentStatus } from '@shared/ai/types'

export interface SubagentStatusBadgeProps {
  /** 子智能体状态 */
  status: AiSubagentStatus
  /** 是否同时显示状态文字；子智能体列表里只显示图标 */
  showLabel?: boolean
  /** 覆盖默认样式 */
  className?: string
}
