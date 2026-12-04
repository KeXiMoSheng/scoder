import type { MemoryEntry, MemoryFilter, MemoryInput } from '../../shared/memory/types'
import { requireDatabase } from '../db/connection'
import { clearRows, deleteRow, listRows, promptRows, updateRow, upsertRow } from './sql'

/**
 * 记忆能力：面板 IPC、模型工具与自动提炼共用同一套读写。
 * 接口只暴露调用方真正需要的操作，SQL 与校验留在各自实现里。
 */
export interface MemoryService {
  /** 按条件列出记忆，缺省按更新时间倒序 */
  list: (filter?: MemoryFilter) => MemoryEntry[]
  /** 写入一条记忆（同作用域标题重复时更新原条），source 由调用方声明 */
  create: (input: MemoryInput, source: 'user' | 'agent' | 'auto') => MemoryEntry
  /** 修改一条记忆 */
  update: (id: number, input: MemoryInput) => MemoryEntry
  /** 删除一条记忆；false 表示本来就不存在 */
  remove: (id: number) => boolean
  /** 按条件清空记忆，返回删掉的条数 */
  clear: (filter: MemoryFilter) => number
  /** 进入系统提示的记忆：用户级 + 当前工作区的项目记忆 */
  forPrompt: (projectPath: string) => MemoryEntry[]
}

/**
 * 进程内唯一的记忆服务：数据库连接由 requireDatabase 在每次调用时取，
 * 这样应用启动顺序变化不会让服务持有一个过期连接。
 */
export const memoryService: MemoryService = {
  list: (filter) => listRows(requireDatabase(), filter),
  create: (input, source) => upsertRow(requireDatabase(), input, source),
  update: (id, input) => updateRow(requireDatabase(), id, input),
  remove: (id) => deleteRow(requireDatabase(), id),
  clear: (filter) => clearRows(requireDatabase(), filter),
  forPrompt: (projectPath) => promptRows(requireDatabase(), projectPath)
}
