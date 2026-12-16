/** SubagentChatView 组件的对外类型定义 */
import type { AiSubagentInfo } from '@shared/ai/types'

export interface SubagentChatViewProps {
  /** 要查看的子智能体摘要 */
  info: AiSubagentInfo
  /** 当前项目根目录 */
  cwd: string | null
  /** 返回主智能体视图 */
  onBack: () => void
  /** 打开顶部抽屉切换子智能体 */
  onSwitch?: () => void
  /** 点击消息中的文件路径打开编辑器 */
  onOpenFile: (path: string, line?: number, endLine?: number) => void
}
