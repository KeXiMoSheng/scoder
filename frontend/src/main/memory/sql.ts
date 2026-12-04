import type Database from 'better-sqlite3'
import type {
  MemoryCategory,
  MemoryEntry,
  MemoryFilter,
  MemoryInput,
  MemoryScope,
  MemorySource
} from '../../shared/memory/types'

/** memories 表的一行：列名与 MemoryEntry 一一对应，只把驼峰换成了下划线 */
interface MemoryRow {
  id: number
  scope: string
  project_path: string
  category: string
  title: string
  keywords: string
  content: string
  source: string
  created_at: string
  updated_at: string
}

/** 查询条件的编译结果：WHERE 片段与命名参数 */
interface Where {
  sql: string
  params: Record<string, string>
}

/**
 * 记忆仓储（SQL 层）：只负责读写，不做参数校验。
 * 表里没有会话或消息的外键：记忆独立于会话存在，删会话不影响记忆。
 * @param db 已打开的连接
 */
export function listRows(db: Database.Database, filter: MemoryFilter = {}): MemoryEntry[] {
  const where = compileFilter(filter)
  const rows = db
    .prepare(`SELECT * FROM memories ${where.sql} ORDER BY updated_at DESC, id DESC`)
    .all(where.params) as MemoryRow[]
  return rows.map(toEntry)
}

/**
 * 写入一条记忆：同一作用域下标题相同的记忆视为同一条，更新正文、关键词与分类。
 * 这样模型重复记录同一件事时不会堆出多行重复条目。
 * @param db 已打开的连接
 * @param input 已校验的输入
 * @param source 写入来源
 * @returns 落库后的记忆
 */
export function upsertRow(
  db: Database.Database,
  input: MemoryInput,
  source: MemorySource
): MemoryEntry {
  db.prepare(
    `INSERT INTO memories (scope, project_path, category, title, keywords, content, source)
     VALUES (@scope, @projectPath, @category, @title, @keywords, @content, @source)
     ON CONFLICT(scope, project_path, title) DO UPDATE SET
       category = excluded.category,
       keywords = excluded.keywords,
       content = excluded.content,
       source = excluded.source,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
  ).run({
    scope: input.scope,
    projectPath: input.projectPath,
    category: input.category,
    title: input.title,
    keywords: input.keywords,
    content: input.content,
    source
  })
  const row = db
    .prepare('SELECT * FROM memories WHERE scope = ? AND project_path = ? AND title = ?')
    .get(input.scope, input.projectPath, input.title) as MemoryRow | undefined
  if (!row) {
    throw new Error('记忆写入后未能读回，请重试')
  }
  return toEntry(row)
}

/**
 * 修改一条记忆。
 * @param db 已打开的连接
 * @param id 记忆 id
 * @param input 已校验的新字段
 * @returns 修改后的记忆
 * @throws Error id 不存在，或改完后与另一条记忆标题重复
 */
export function updateRow(db: Database.Database, id: number, input: MemoryInput): MemoryEntry {
  try {
    const result = db
      .prepare(
        `UPDATE memories
         SET scope = @scope, project_path = @projectPath, category = @category,
             title = @title, keywords = @keywords, content = @content,
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = @id`
      )
      .run({
        id,
        scope: input.scope,
        projectPath: input.projectPath,
        category: input.category,
        title: input.title,
        keywords: input.keywords,
        content: input.content
      })
    if (result.changes === 0) {
      throw new Error('记忆不存在，可能已被删除')
    }
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new Error('已存在标题相同的记忆，请先删除重复项', { cause: error })
    }
    throw error
  }
  const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as MemoryRow | undefined
  if (!row) {
    throw new Error('记忆不存在，可能已被删除')
  }
  return toEntry(row)
}

/**
 * 删除一条记忆。
 * @param db 已打开的连接
 * @param id 记忆 id
 * @returns 是否删掉了记录；false 表示本来就不存在
 */
export function deleteRow(db: Database.Database, id: number): boolean {
  return db.prepare('DELETE FROM memories WHERE id = ?').run(id).changes > 0
}

/**
 * 按条件清空记忆：面板「清空全部」按当前标签页的范围调用。
 * 条件里没有作用域时拒绝执行，避免一个空过滤条件把整张表删干净。
 * @param db 已打开的连接
 * @param filter 至少给 scope，或同时给 scope + projectPath
 * @returns 删掉的条数
 */
export function clearRows(db: Database.Database, filter: MemoryFilter): number {
  if (filter.scope === undefined) {
    throw new Error('清空记忆必须指定作用域')
  }
  const where = compileFilter(filter)
  return db.prepare(`DELETE FROM memories ${where.sql}`).run(where.params).changes
}

/**
 * 取进入系统提示的记忆：全部用户级记忆，加上指定工作区的项目记忆。
 * 用户级在前，同类按更新时间倒序，让新近写下的内容更靠近提示词末尾。
 * @param db 已打开的连接
 * @param projectPath 当前工作区根目录
 */
export function promptRows(db: Database.Database, projectPath: string): MemoryEntry[] {
  const rows = db
    .prepare(
      `SELECT * FROM memories
       WHERE scope = 'global' OR (scope = 'project' AND project_path = ?)
       ORDER BY CASE scope WHEN 'global' THEN 0 ELSE 1 END, updated_at DESC, id DESC`
    )
    .all(projectPath) as MemoryRow[]
  return rows.map(toEntry)
}

/** 把过滤条件编译成 WHERE 片段 */
function compileFilter(filter: MemoryFilter): Where {
  const conditions: string[] = []
  const params: Record<string, string> = {}
  if (filter.scope !== undefined) {
    conditions.push('scope = @scope')
    params.scope = filter.scope
  }
  if (filter.projectPath !== undefined) {
    conditions.push('project_path = @projectPath')
    params.projectPath = filter.projectPath
  }
  if (filter.category !== undefined) {
    conditions.push('category = @category')
    params.category = filter.category
  }
  if (filter.query !== undefined && filter.query.length > 0) {
    // LIKE 的通配符按字面处理：用户搜 % 或 _ 时不该扩大匹配范围
    conditions.push(
      "(lower(title) LIKE @query ESCAPE '\\' OR lower(keywords) LIKE @query ESCAPE '\\' OR lower(content) LIKE @query ESCAPE '\\')"
    )
    params.query = `%${escapeLike(filter.query.toLowerCase())}%`
  }
  return {
    sql: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params
  }
}

/** 行 → 对外结构：枚举列按写入时的校验结果收窄，不再重复解析 */
function toEntry(row: MemoryRow): MemoryEntry {
  return {
    id: row.id,
    scope: row.scope as MemoryScope,
    projectPath: row.project_path,
    category: row.category as MemoryCategory,
    title: row.title,
    keywords: row.keywords,
    content: row.content,
    source: row.source as MemorySource,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/** 转义 LIKE 的通配符，使用户输入的 % 与 _ 按字面匹配 */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (match) => `\\${match}`)
}

/** better-sqlite3 的唯一约束冲突：错误码以 SQLITE_CONSTRAINT 开头 */
function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')
}
