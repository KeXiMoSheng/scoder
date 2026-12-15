import { requireDatabase } from './connection'
import { DbError } from './errors'
import { isSkillName } from '../ai/skills/discover'

/**
 * 技能启用偏好：存的是**被禁用**的技能名，其余一律按启用处理。
 *
 * 存禁用名单而不是启用名单：技能来自磁盘，新增的技能默认就该可用，
 * 只有用户明确关掉的才需要记住；技能被删掉后名单里多出的名字自然失效。
 */

/** 设置表里的键：被禁用的技能名（JSON 字符串数组） */
const DISABLED_SKILLS_KEY = 'skills.disabled'

/** 名单长度上限：防止异常数据把设置行撑大；远超实际技能数量 */
const MAX_DISABLED_SKILLS = 1_000

/**
 * 读取被禁用的技能名。
 * 没存过、内容损坏或字段不合法时一律回退空名单：设置存坏了不该让技能全部消失。
 */
export function getDisabledSkills(): string[] {
  const row = requireDatabase()
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(DISABLED_SKILLS_KEY) as { value: string } | undefined
  if (!row) {
    return []
  }
  try {
    return coerceNames(JSON.parse(row.value))
  } catch (error) {
    console.warn('技能启用设置无法解析，已按全部启用处理', error)
    return []
  }
}

/**
 * 启用/禁用单个技能，返回更新后的禁用名单。
 * 名单整份读写：顺序无关，写入时按名字排序，便于核对与比对。
 * @param name 技能名
 * @param enabled true 表示从禁用名单里移除
 * @throws DbError 技能名非法
 */
export function setSkillEnabled(name: string, enabled: boolean): string[] {
  if (!isSkillName(name)) {
    throw new DbError('技能名无效', 'INVALID_ARGUMENT')
  }
  const next = new Set(getDisabledSkills())
  if (enabled) {
    next.delete(name)
  } else {
    next.add(name)
  }
  return saveDisabledSkills([...next])
}

/**
 * 整份保存禁用名单。
 * 非法元素直接丢弃而不是报错：名单会随技能增删长期存在，
 * 容忍陈旧或手改坏的数据比拒绝保存更有用。
 * @throws DbError 入参不是数组
 */
export function saveDisabledSkills(names: readonly string[]): string[] {
  if (!Array.isArray(names)) {
    throw new DbError('技能启用设置无效', 'INVALID_ARGUMENT')
  }
  const kept = coerceNames(names).slice(0, MAX_DISABLED_SKILLS)
  requireDatabase()
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`
    )
    .run(DISABLED_SKILLS_KEY, JSON.stringify(kept))
  return kept
}

/** 读盘与写入共用的清洗：只保留合法技能名，去重并排序 */
function coerceNames(input: unknown): string[] {
  if (!Array.isArray(input)) {
    return []
  }
  const kept = input.filter(
    (value): value is string => typeof value === 'string' && isSkillName(value)
  )
  return [...new Set(kept)].sort((left, right) => left.localeCompare(right))
}
