/** 最近打开项目：渲染进程与主进程共用的数据结构 */
export interface RecentProject {
  /** 项目目录绝对路径（菜单直接展示，不截成目录名） */
  path: string
}

/** 待恢复的编辑器页签指向的文件（绝对路径 + 展示名） */
export interface RestoredEditorFile {
  path: string
  name: string
}

/**
 * 某个项目未手动关闭的编辑器页签快照：仅记录路径与激活项。
 * 文件内容不落库，重启后由编辑器按需重新读盘。
 */
export interface EditorTabsSnapshot {
  files: RestoredEditorFile[]
  activePath: string | null
}

/** 关闭有未保存修改的页签时，用户在系统确认框里的选择 */
export type DirtyCloseChoice = 'save' | 'discard' | 'cancel'

/** 系统确认框的入参：把有未保存修改的文件交给主进程拼出提示文案 */
export interface DirtyCloseRequest {
  /** 有未保存修改的文件展示路径（项目内为相对路径，逐条列出） */
  files: string[]
}
