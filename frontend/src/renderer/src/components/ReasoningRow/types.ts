/** ReasoningRow 组件的对外类型定义 */

import type { AiMessageView } from '@shared/ai/types'

export interface ReasoningRowProps {
  /** 一段思考过程（实时事件或日志重放） */
  message: Extract<AiMessageView, { kind: 'reasoning' }>
}
