/** 终端 IPC：渲染进程创建/写入/调整/销毁 pty 会话，主进程把输出与退出事件推回去 */

import { ipcMain } from 'electron'
import { homedir } from 'os'
import { TERMINAL_CHANNELS } from '../../shared/terminal/events'
import type { TerminalCreateResult } from '../../shared/terminal/types'
import type { TerminalService } from './service'

/** 注册终端相关通道；每个窗口首次创建终端时挂上销毁回收 */
export function registerTerminalHandlers(service: TerminalService): void {
  const watchedWindowIds = new Set<number>()

  ipcMain.handle(
    TERMINAL_CHANNELS.create,
    async (
      event,
      cwd: string | null,
      cols: number,
      rows: number
    ): Promise<TerminalCreateResult> => {
      if (
        (cwd !== null && typeof cwd !== 'string') ||
        typeof cols !== 'number' ||
        typeof rows !== 'number'
      ) {
        throw new Error('参数无效')
      }
      if (!watchedWindowIds.has(event.sender.id)) {
        watchedWindowIds.add(event.sender.id)
        event.sender.once('destroyed', () => {
          watchedWindowIds.delete(event.sender.id)
          service.disposeWindow(event.sender.id)
        })
      }
      return service.create({
        cwd: cwd ?? homedir(),
        cols,
        rows,
        owner: 'user',
        windowId: event.sender.id
      })
    }
  )

  // 缺少会话的写入/调整（如销毁竞态）静默忽略，不打断渲染进程
  ipcMain.on(TERMINAL_CHANNELS.write, (_event, id: number, data: string): void => {
    if (typeof id !== 'number' || typeof data !== 'string') {
      return
    }
    service.write(id, data)
  })

  ipcMain.on(TERMINAL_CHANNELS.resize, (_event, id: number, cols: number, rows: number): void => {
    if (typeof id !== 'number' || typeof cols !== 'number' || typeof rows !== 'number') {
      return
    }
    service.resize(id, cols, rows)
  })

  ipcMain.handle(TERMINAL_CHANNELS.dispose, (_event, id: number): void => {
    if (typeof id !== 'number') {
      return
    }
    service.dispose(id)
  })

  // 界面重载后恢复页签：只返回本窗口仍然存活的会话
  ipcMain.handle(TERMINAL_CHANNELS.list, (event) => service.listForWindow(event.sender.id))
}
