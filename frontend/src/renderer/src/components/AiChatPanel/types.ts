/** AiChatPanel 组件的对外类型定义 */
import type { AiAttachment } from '@shared/ai/types'

export interface AiChatPanelProps {
  /** 当前会话 id；null 表示没有可用会话 */
  sessionId: string | null
  /** 当前项目根目录（AI 工具的工作区边界） */
  cwd: string | null
  /** 没有可用会话时禁用输入 */
  disabled: boolean
  /** 消息列表为空时的提示文案 */
  emptyHint: string
  /** 用户发出消息后的回调：用于更新会话标题与活动时间 */
  onUserSend: (text: string) => void
  /** 输入区用量面板里的「新建会话」 */
  onCreateSession: () => void
  /** 已附加、等待随下一条消息发送的上下文 */
  attachments: readonly AiAttachment[]
  /** 移除一个已附加的上下文 */
  onRemoveAttachment: (attachment: AiAttachment) => void
  /** 新增一个已附加的上下文（输入区粘贴图片） */
  onAttachAttachment: (attachment: AiAttachment) => void
  /** 消息发出后清空已附加内容 */
  onAttachmentsSent: () => void
  /** 点击附件打开对应文件 */
  onOpenFile: (path: string) => void
  /** 点击底部变更文件面板里的文件：打开该文件最早一轮的 diff 审查；sessionId 缺省表示当前会话 */
  onOpenChange: (path: string, turn: number, sessionId?: string) => void
  /** 审查进度变更信号：变化时底部面板重新读取文件状态 */
  reviewsVersion: number
}
