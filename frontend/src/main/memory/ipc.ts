import { ipcMain } from 'electron'
import { MEMORY_CHANNELS } from '../../shared/memory/events'
import { MEMORY_SETTINGS_CHANNELS } from '../../shared/memory/settings'
import { getMemorySettings, saveMemorySettings } from './settings'
import { parseMemoryFilter, parseMemoryId, parseMemoryInput, parseMemorySettings } from './validate'
import { memoryService } from './service'

/**
 * 注册记忆相关的 IPC 通道。
 * 渲染进程只提交字段与 id，校验、落库与去重都在主进程完成；
 * 需要在数据库初始化之后调用。
 */
export function registerMemoryHandlers(): void {
  ipcMain.handle(MEMORY_CHANNELS.list, (_event, filter: unknown) =>
    memoryService.list(parseMemoryFilter(filter))
  )
  ipcMain.handle(MEMORY_CHANNELS.create, (_event, input: unknown) =>
    memoryService.create(parseMemoryInput(input), 'user')
  )
  ipcMain.handle(MEMORY_CHANNELS.update, (_event, id: unknown, input: unknown) =>
    memoryService.update(parseMemoryId(id), parseMemoryInput(input))
  )
  ipcMain.handle(MEMORY_CHANNELS.delete, (_event, id: unknown) =>
    memoryService.remove(parseMemoryId(id))
  )
  ipcMain.handle(MEMORY_CHANNELS.clear, (_event, filter: unknown) => {
    const parsed = parseMemoryFilter(filter)
    if (parsed.scope === undefined) {
      throw new Error('清空记忆必须指定作用域')
    }
    return memoryService.clear(parsed)
  })
  ipcMain.handle(MEMORY_SETTINGS_CHANNELS.get, () => getMemorySettings())
  ipcMain.handle(MEMORY_SETTINGS_CHANNELS.save, (_event, input: unknown) =>
    saveMemorySettings(parseMemorySettings(input))
  )
}
