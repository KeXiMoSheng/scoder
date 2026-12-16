/** AiMessageList 组件的对外类型定义 */

import type { AiMessageView, AiPendingDeliveryView, AiQuestionAnswer } from '@shared/ai/types'

export interface AiMessageListProps {
  /** 按发生顺序排列的消息条目（历史 + 本轮实时） */
  messages: AiMessageView[]
  /** 正在执行一轮对话：列表底部显示生成中提示 */
  running: boolean
  /** 主轮次已结束但后台子智能体仍在运行的数量；大于 0 时显示“子智能体运行中” */
  subagentsRunning?: number
  /** 最近一次错误；null 表示无错误 */
  error: string | null
  /** 已插话、等待下一步送达的消息：按 DSH 的做法直接排在对话末尾 */
  pendingSteers: readonly AiPendingDeliveryView[]
  /** 没有任何消息时显示的提示文案 */
  emptyHint: string
  /** 当前工作区根：工具调用行里的绝对路径转成相对路径展示 */
  cwd: string | null
  /** 回答一次 ask_user_question：提交该调用全部问题的答案 */
  onAnswerQuestion: (callId: string, answers: AiQuestionAnswer[]) => Promise<void>
  /**
   * 点击消息里的附件或工具路径打开对应文件。
   * line / endLine 为正文路径解析出的目标行与行范围（endLine 存在时选中整段）。
   */
  onOpenFile: (path: string, line?: number, endLine?: number) => void
}
