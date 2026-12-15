/** ConfirmDialog 的对外类型定义 */

/** 对话框底部的一个按钮：value 是用户选择后 Promise 收到的结果 */
export interface ConfirmAction {
  /** 按钮文案 */
  label: string
  /** 选择该按钮时返回给调用方的值 */
  value: string
  /** 是否为主按钮（强调色） */
  primary?: boolean
}

export interface ConfirmOptions {
  /** 标题栏文案 */
  title: string
  /** 正文：一句话说明将要发生什么 */
  message: string
  /** 补充信息（路径、文件列表等）；缺省时不占位 */
  detail?: string
  /** 语气：error 时正文使用危险色 */
  tone?: 'info' | 'error'
  /** 自定义按钮；缺省为「取消 / 确定」 */
  actions?: ConfirmAction[]
}

/**
 * 请求一次应用内确认：返回用户所选 action 的 value；
 * Esc、点击遮罩或关闭对话框时返回 null。
 */
export type ConfirmFn = (options: ConfirmOptions) => Promise<string | null>
