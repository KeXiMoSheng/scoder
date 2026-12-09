import type { ThemeId } from '../../lib/theme'

/** TerminalPanel 组件的对外类型定义 */
export interface TerminalPanelProps {
  /** 是否展开显示；收起时仅隐藏外观（display:none），终端会话保持存活 */
  visible: boolean
  /** 展开时的面板高度（px，由父级按编辑器区高度比例计算） */
  height: number
  /** 新建会话时的启动目录（打开的项目路径；null 时落在用户主目录） */
  cwd: string | null
  /** 当前应用主题 id：变化时同步终端配色 */
  themeId: ThemeId
  /** 请求收起面板（点击标题栏关闭按钮或关闭最后一个终端会话时） */
  onRequestHide: () => void
}

/** 通过 ref 暴露的命令式接口 */
export interface TerminalPanelHandle {
  /**
   * 新建一个终端会话并激活。
   * directory 缺省时用项目根目录（标题栏按钮 / 全局快捷键 Ctrl+Shift+`）；
   * 文件树「在终端中打开」传入条目自身或文件所在目录。
   */
  createSession: (directory?: string) => void
}
