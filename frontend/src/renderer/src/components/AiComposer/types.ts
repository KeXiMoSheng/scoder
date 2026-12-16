/** AiComposer 组件的对外类型定义 */
import type { AiAttachment, AiCompactionResult, AiContextUsage } from '@shared/ai/types'

/** `/` 命令菜单的打开状态：触发片段的位置与键盘高亮项 */
export interface SkillMenuState {
  /** 菜单所属的工作区根目录：切项目后旧菜单直接失效 */
  path: string | null
  /** 触发词后面已经输入的命令名片段，用于过滤候选 */
  query: string
  /** 触发词 `/` 在草稿里的起点：选中后把 [start, end) 换成 `/名字 ` */
  start: number
  /** 触发词到光标的终点 */
  end: number
  /** 键盘高亮的候选下标 */
  active: number
}

export interface AiComposerProps {
  /** 没有可用会话时禁用输入与发送 */
  disabled?: boolean
  /** 当前会话正在执行：允许继续输入，但禁止并发发送 */
  running?: boolean
  /** 主轮次空闲但后台子智能体仍在运行：显示运行中状态与停止入口，发送仍开新轮 */
  backgroundRunning?: boolean
  /** 当前会话上下文用量；null 表示尚未载入 */
  usage: AiContextUsage | null
  /** 当前项目根目录：`/` 命令菜单据此列出该工作区已启用的技能 */
  projectPath: string | null
  /** 有打开的项目时才能新建会话 */
  canCreateSession: boolean
  /** 新建一个会话（上下文用量面板里的快捷入口） */
  onCreateSession: () => void
  /** 已附加、等待随下一条消息发送的上下文（路径 + 类型，选中行含内容，图片含字节） */
  attachments: readonly AiAttachment[]
  /** 移除一个已附加的上下文 */
  onRemoveAttachment: (attachment: AiAttachment) => void
  /** 新增一个已附加的上下文（剪切板粘贴图片走这里） */
  onAttachAttachment: (attachment: AiAttachment) => void
  /** 点击附件图标/名称在编辑器中打开对应文件（目录不跳转） */
  onOpenFile: (path: string) => void
  /** 发送一条消息（已去除首尾空白且非空）、选中的模型主键与随行附件 */
  onSend: (text: string, modelConfigId: number, attachments: readonly AiAttachment[]) => void
  /**
   * 生成过程中排队：等当前这一轮结束后，作为独立的一轮发送。
   * 缺省时生成期间的 Enter / 发送键不可用。
   */
  onQueue?: (text: string, attachments: readonly AiAttachment[]) => void
  /**
   * 生成过程中插话（Ctrl/Cmd+Enter）：并进当前这一轮，不打断已经流出的内容。
   * 缺省时没有插话手势。
   */
  onSteer?: (text: string, attachments: readonly AiAttachment[]) => void
  /** 空草稿时 Ctrl/Cmd+Enter：把所有排队消息一次插进当前这一轮 */
  onSteerQueued?: () => void
  /** 排队消息条数：空草稿时提示可以用 Ctrl/Cmd+Enter 全部插话 */
  queuedCount?: number
  /**
   * 未送达被丢弃的插话文本：由输入框放回草稿。
   * id 变化才会再放一次，同一条不会被重复追加。
   */
  restoreDraft?: { id: number; text: string } | null
  /** 输入框已经把退回的文本放回草稿 */
  onRestoreDraftConsumed?: () => void
  /** 中止当前正在执行的一轮对话；缺省时 running 状态下不提供停止入口 */
  onAbort?: () => void
  /** 手动压缩当前会话的较早历史；缺省时用量面板里的压缩按钮不可用 */
  onCompact?: () => Promise<AiCompactionResult>
}
