import { DEFAULT_MEMORY_SETTINGS, type MemoryRuntimeSettings } from '../../shared/memory/settings'
import { requireDatabase } from '../db/connection'

/** 应用设置表里的键：一个键存一份 JSON，新增字段时靠默认值合并 */
const MEMORY_SETTINGS_KEY = 'memory.settings'

/**
 * 读取记忆开关。
 * 没存过、内容损坏或字段不是布尔值时回退默认值：开关坏了不该让对话起不来。
 */
export function getMemorySettings(): MemoryRuntimeSettings {
  const row = requireDatabase()
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(MEMORY_SETTINGS_KEY) as { value: string } | undefined
  if (!row) {
    return { ...DEFAULT_MEMORY_SETTINGS }
  }
  try {
    return coerce(JSON.parse(row.value))
  } catch (error) {
    console.warn('记忆开关无法解析，已使用默认值', error)
    return { ...DEFAULT_MEMORY_SETTINGS }
  }
}

/**
 * 保存记忆开关：整份替换，不做部分写入。
 * 校验由调用方（IPC）先做，这里只负责落库。
 * @param settings 已校验的开关
 */
export function saveMemorySettings(settings: MemoryRuntimeSettings): MemoryRuntimeSettings {
  requireDatabase()
    .prepare(
      `INSERT INTO app_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
    )
    .run(MEMORY_SETTINGS_KEY, JSON.stringify(settings))
  return { ...settings }
}

/** 宽松解析：逐字段回退默认值，缺字段或类型不对都不影响另一项 */
function coerce(input: unknown): MemoryRuntimeSettings {
  if (typeof input !== 'object' || input === null) {
    return { ...DEFAULT_MEMORY_SETTINGS }
  }
  const record = input as Record<string, unknown>
  return {
    autoGenerate:
      typeof record.autoGenerate === 'boolean'
        ? record.autoGenerate
        : DEFAULT_MEMORY_SETTINGS.autoGenerate,
    retrieval:
      typeof record.retrieval === 'boolean' ? record.retrieval : DEFAULT_MEMORY_SETTINGS.retrieval
  }
}
