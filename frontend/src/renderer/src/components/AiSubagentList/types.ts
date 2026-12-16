/** AiSubagentList 组件的对外类型定义 */
import type { AiSubagentInfo } from '@shared/ai/types'

export interface AiSubagentListProps {
  /** 当前根会话下的全部子智能体（含已完成的历史） */
  subagents: readonly AiSubagentInfo[]
  /** 当前正在查看的子会话 id；null 表示主智能体视图 */
  activeId: string | null
  /** 点击列表行：null 返回主智能体，字符串进入对应子智能体 */
  onSelect: (sessionId: string | null) => void
}
