/** AiCompactionCard 组件的对外类型定义 */

export interface AiCompactionCardProps {
  /** 自动（接近窗口上限）或手动触发 */
  trigger: 'auto' | 'manual'
  /** 摘要正文：模型之后从这份内容继续 */
  summary: string
  /** 折叠进摘要的历史消息条数 */
  shadowedMessages: number
  /** 工作区根：摘要里的相对路径按它解析 */
  cwd: string | null
  /** 点击摘要里的文件路径时打开编辑器并定位 */
  onOpenFile: (path: string, line?: number, endLine?: number) => void
}
