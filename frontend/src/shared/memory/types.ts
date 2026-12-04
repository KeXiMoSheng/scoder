/**
 * 长期记忆的对外类型：主进程、preload 与渲染进程共用。
 *
 * 记忆分两级作用域：用户级（global）对所有工作区生效，项目级（project）只在所属工作区生效。
 * 每条记忆由标题、关键词与正文组成：标题用于列表与检索，关键词用于精确命中，
 * 正文写清背景与结论。两级作用域各有一组固定分类，面板按分类分组展示。
 */

/** 记忆作用域：global 用户级，对所有工作区生效；project 项目级，只在所属工作区生效 */
export type MemoryScope = 'global' | 'project'

/** 记忆分类：用户偏好（用户级），开发规范 / 项目信息 / 经验教训（项目级） */
export type MemoryCategory = 'preference' | 'convention' | 'info' | 'lesson'

/** 记忆来源：user 用户手工添加，agent 模型在对话中写入，auto 每轮结束自动提炼 */
export type MemorySource = 'user' | 'agent' | 'auto'

/** 一个分类的展示信息：面板用它渲染分组标题与说明 */
export interface MemoryCategoryMeta {
  label: string
  /** 一句话说明这一类记什么，显示在分组标题下 */
  description: string
  /** 该分类属于哪一级作用域 */
  scope: MemoryScope
}

/** 分类元信息：图标由渲染进程按分类名挑选，数据层只关心文案与归属 */
export const MEMORY_CATEGORY_META: Record<MemoryCategory, MemoryCategoryMeta> = {
  preference: {
    label: '用户偏好',
    description: '跨工作区通用的个人习惯与回答方式',
    scope: 'global'
  },
  convention: {
    label: '开发规范',
    description: '本项目必须遵守的编码、提交与工具链规范',
    scope: 'project'
  },
  info: {
    label: '项目信息',
    description: '项目结构、技术栈与运行方式等背景信息',
    scope: 'project'
  },
  lesson: {
    label: '经验教训',
    description: '踩过的坑、失败的尝试与最终结论',
    scope: 'project'
  }
}

/** 全部分类 */
export const MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  'preference',
  'convention',
  'info',
  'lesson'
]

/** 全部作用域 */
export const MEMORY_SCOPES: readonly MemoryScope[] = ['global', 'project']

/** 项目级分类（顺序即面板分组顺序） */
export const MEMORY_PROJECT_CATEGORIES: readonly MemoryCategory[] = ['convention', 'info', 'lesson']

/** 用户级分类 */
export const MEMORY_GLOBAL_CATEGORIES: readonly MemoryCategory[] = ['preference']

/** 作用域 → 该作用域允许的分类 */
export function categoriesOf(scope: MemoryScope): readonly MemoryCategory[] {
  return scope === 'global' ? MEMORY_GLOBAL_CATEGORIES : MEMORY_PROJECT_CATEGORIES
}

/** 一条已经落库的记忆 */
export interface MemoryEntry {
  id: number
  scope: MemoryScope
  /** 项目记忆所属的工作区根目录（绝对路径）；用户级记忆为空串 */
  projectPath: string
  category: MemoryCategory
  /** 列表里展示的标题，一句话概括 */
  title: string
  /** 检索关键词，逗号分隔；可以为空 */
  keywords: string
  /** 记忆正文：背景、结论与必要细节 */
  content: string
  source: MemorySource
  /** ISO 时间戳，由数据库生成 */
  createdAt: string
  updatedAt: string
}

/** 新建或修改记忆时提交的字段 */
export interface MemoryInput {
  scope: MemoryScope
  /** scope 为 project 时必填；global 时忽略并落库为空串 */
  projectPath: string
  category: MemoryCategory
  title: string
  keywords: string
  content: string
}

/** 列表查询条件：字段缺省时不参与过滤 */
export interface MemoryFilter {
  scope?: MemoryScope
  /** 只看某个工作区的项目记忆 */
  projectPath?: string
  category?: MemoryCategory
  /** 在标题、关键词与正文里做包含匹配，不区分大小写 */
  query?: string
}

/** 标题长度上限 */
export const MEMORY_TITLE_MAX_CHARS = 60

/** 关键词长度上限（含分隔逗号） */
export const MEMORY_KEYWORDS_MAX_CHARS = 200

/** 一条记忆正文的字符上限 */
export const MEMORY_CONTENT_MAX_CHARS = 2000

/** 系统提示里附带的记忆字符上限：超出部分提示模型用 memory_search 检索 */
export const MEMORY_PROMPT_MAX_CHARS = 4000

/** 作用域的显示名：面板、卡片与系统提示共用 */
export const MEMORY_SCOPE_LABELS: Record<MemoryScope, string> = {
  global: '用户',
  project: '项目'
}

/** 把关键词串拆成数组：中英文逗号与顿号都当分隔符 */
export function splitKeywords(keywords: string): string[] {
  return keywords
    .split(/[,，、]/)
    .map((keyword) => keyword.trim())
    .filter((keyword) => keyword.length > 0)
}
