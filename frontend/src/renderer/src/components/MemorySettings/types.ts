import type { MemoryCategory, MemoryEntry, MemoryScope } from '@shared/memory/types'

/** MemorySettings 组件的对外类型定义 */

export interface MemorySettingsProps {
  /** 当前工作区根目录；没有打开项目时为 null，此时只展示用户级记忆 */
  projectPath: string | null
}

/** 行内编辑中的记忆草稿 */
export interface MemoryEditDraft {
  id: number
  title: string
  keywords: string
  category: MemoryCategory
  content: string
}

/** 新建记忆表单的草稿 */
export interface MemoryCreateDraft {
  title: string
  keywords: string
  category: MemoryCategory
  content: string
}

/** 一个记忆大类的展示属性 */
export interface MemoryGroupProps {
  category: MemoryCategory
  /** 该分类下（且命中搜索的）记忆 */
  entries: readonly MemoryEntry[]
  /** 大类是否展开 */
  expanded: boolean
  /** 是否有搜索关键词：空分组的提示文案据此区分「还没记」与「没命中」 */
  searching: boolean
  onToggleCategory: () => void
  /** 当前展开的记忆 id */
  expandedId: number | null
  /** 当前正在行内编辑的草稿 */
  editing: MemoryEditDraft | null
  /** 正在提交的 id：非空时禁用按钮 */
  busy: number | null
  onToggleEntry: (id: number) => void
  onStartEdit: (entry: MemoryEntry) => void
  onCancelEdit: () => void
  onChangeEdit: (patch: Partial<MemoryEditDraft>) => void
  onSaveEdit: () => void
  onDelete: (entry: MemoryEntry) => void
}

/** 新建记忆表单的属性 */
export interface MemoryFormProps {
  /** 表单归属的作用域：由当前标签页决定 */
  scope: MemoryScope
  /** 项目级表单展示的项目名；用户级为 null */
  projectName: string | null
  busy: boolean
  onCreate: (draft: MemoryCreateDraft) => void
  onCancel: () => void
}
