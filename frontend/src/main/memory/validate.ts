import {
  MEMORY_CATEGORIES,
  MEMORY_CATEGORY_META,
  MEMORY_CONTENT_MAX_CHARS,
  MEMORY_KEYWORDS_MAX_CHARS,
  MEMORY_SCOPES,
  MEMORY_TITLE_MAX_CHARS,
  categoriesOf,
  type MemoryCategory,
  type MemoryFilter,
  type MemoryInput,
  type MemoryScope
} from '../../shared/memory/types'
import type { MemoryRuntimeSettings } from '../../shared/memory/settings'

/**
 * 记忆参数的校验：面板提交、模型工具与自动提炼共用同一口径。
 *
 * 渲染进程与模型给出的字段一律视为不可信：作用域必须是枚举值，分类必须属于该作用域，
 * 标题与正文去空白后非空且有长度上限，关键词允许为空。
 * @param raw 待校验的输入
 * @returns 可直接落库的输入
 * @throws Error 任一字段非法；消息直接展示给用户或模型
 */
export function parseMemoryInput(raw: unknown): MemoryInput {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('记忆参数必须是对象')
  }
  const record = raw as Record<string, unknown>
  const scope = parseScope(record.scope)
  const category = parseCategory(record.category, scope)
  const title = parseTitle(record.title)
  const content = parseContent(record.content)
  const keywords = parseKeywords(record.keywords)
  const projectPath = scope === 'global' ? '' : parseProjectPath(record.projectPath)
  return { scope, projectPath, category, title, keywords, content }
}

/**
 * 校验标题：一句话概括，去首尾空白、压缩连续空白。
 * @param raw 待校验的标题
 */
export function parseTitle(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : ''
  if (text.length === 0) {
    throw new Error('记忆标题必须是非空字符串')
  }
  if (text.length > MEMORY_TITLE_MAX_CHARS) {
    throw new Error(`记忆标题最多 ${MEMORY_TITLE_MAX_CHARS} 个字符`)
  }
  return text
}

/**
 * 校验关键词串：允许为空；逗号分隔，超出上限时拒绝而不是静默裁剪。
 * @param raw 待校验的关键词串
 */
export function parseKeywords(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length > MEMORY_KEYWORDS_MAX_CHARS) {
    throw new Error(`关键词最多 ${MEMORY_KEYWORDS_MAX_CHARS} 个字符，请精简`)
  }
  return text
}

/**
 * 校验记忆正文：去首尾空白后必须非空，且不超过 {@link MEMORY_CONTENT_MAX_CHARS}。
 * @param raw 待校验的内容
 * @returns 规范化的正文
 */
export function parseContent(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length === 0) {
    throw new Error('记忆内容必须是非空字符串')
  }
  if (text.length > MEMORY_CONTENT_MAX_CHARS) {
    throw new Error(`记忆内容最多 ${MEMORY_CONTENT_MAX_CHARS} 个字符，请拆成多条`)
  }
  return text
}

/**
 * 校验列表查询条件：缺省字段不参与过滤，非法字段直接拒绝。
 * @param raw 渲染进程提交的过滤条件
 */
export function parseMemoryFilter(raw: unknown): MemoryFilter {
  if (raw === undefined || raw === null) {
    return {}
  }
  if (typeof raw !== 'object') {
    throw new Error('记忆过滤条件必须是对象')
  }
  const record = raw as Record<string, unknown>
  const filter: MemoryFilter = {}
  if (record.scope !== undefined) {
    filter.scope = parseScope(record.scope)
  }
  if (record.category !== undefined) {
    const scope = filter.scope
    filter.category = parseCategory(record.category, scope)
  }
  if (record.projectPath !== undefined) {
    filter.projectPath = parseProjectPath(record.projectPath)
  }
  if (record.query !== undefined) {
    filter.query = typeof record.query === 'string' ? record.query.trim() : ''
  }
  return filter
}

/**
 * 校验记忆 id：面板与工具按 id 修改、删除时使用。
 * @param raw 待校验的 id
 */
export function parseMemoryId(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw new Error('记忆 id 必须是正整数')
  }
  return raw
}

/**
 * 校验记忆开关：两个字段都必须是布尔值，缺一不可。
 * @param raw 渲染进程提交的开关
 */
export function parseMemorySettings(raw: unknown): MemoryRuntimeSettings {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('记忆开关必须是对象')
  }
  const record = raw as Record<string, unknown>
  if (typeof record.autoGenerate !== 'boolean' || typeof record.retrieval !== 'boolean') {
    throw new Error('记忆开关的 autoGenerate 与 retrieval 必须是布尔值')
  }
  return { autoGenerate: record.autoGenerate, retrieval: record.retrieval }
}

/** 校验作用域枚举 */
function parseScope(raw: unknown): MemoryScope {
  if (typeof raw === 'string' && (MEMORY_SCOPES as readonly string[]).includes(raw)) {
    return raw as MemoryScope
  }
  throw new Error(`记忆作用域必须是 ${MEMORY_SCOPES.join(' / ')}`)
}

/** 校验分类枚举，并确认它属于该作用域（未指定作用域时接受全部分类） */
function parseCategory(raw: unknown, scope: MemoryScope | undefined): MemoryCategory {
  const allowed = scope === undefined ? MEMORY_CATEGORIES : categoriesOf(scope)
  if (typeof raw === 'string' && (allowed as readonly string[]).includes(raw)) {
    return raw as MemoryCategory
  }
  const labels = allowed.map((category) => MEMORY_CATEGORY_META[category].label).join(' / ')
  throw new Error(
    scope === 'global' ? `用户级记忆的分类必须是 ${labels}` : `记忆分类必须是 ${labels}`
  )
}

/** 校验项目记忆的工作区路径 */
function parseProjectPath(raw: unknown): string {
  const path = typeof raw === 'string' ? raw.trim() : ''
  if (path.length === 0) {
    throw new Error('项目记忆必须指定所属工作区')
  }
  return path
}
