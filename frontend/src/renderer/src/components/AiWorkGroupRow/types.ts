/** AiWorkGroupRow 组件的对外类型定义 */

import type { ReactNode } from 'react'

export interface AiWorkGroupRowProps {
  /** 折叠头显示的条目总数，例如「已处理 8 个操作」 */
  count: number
  /** 展开时按原样显示的原始条目 */
  children: ReactNode
}
