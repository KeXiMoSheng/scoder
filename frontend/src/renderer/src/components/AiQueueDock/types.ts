/** AiQueueDock 组件的对外类型定义 */

import type { AiPendingDeliveryView } from '@shared/ai/types'

export interface AiQueueDockProps {
  /** 排队等下一轮的消息（已插话的消息不在这里） */
  items: readonly AiPendingDeliveryView[]
  /** 当前是否有一轮正在执行：插话发送只在生成中可用 */
  running: boolean
  /** 把一条（或不传 id 时全部）排队消息挪进当前这一轮 */
  onSteer: (requestId?: string) => Promise<void>
  /** 删除一条排队消息 */
  onRemove: (requestId: string) => Promise<void>
}
