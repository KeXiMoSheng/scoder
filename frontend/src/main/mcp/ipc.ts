import { BrowserWindow, ipcMain } from 'electron'
import { MCP_CHANNELS } from '../../shared/mcp/events'
import type {
  McpProbeResult,
  McpServerConfig,
  McpServerInput,
  McpServerView
} from '../../shared/mcp/types'
import { createMcpServer, deleteMcpServer, setMcpServerEnabled, updateMcpServer } from '../db'
import { mcpManager } from './manager'

/**
 * 注册 MCP 相关通道。
 * 这一层只做两件事：接收参数、把落库后的配置交给管理器重新对齐；
 * 校验在仓储层，连接与工具在管理器与连接层，确认框在渲染进程的应用内对话框。
 */
export function registerMcpHandlers(): void {
  ipcMain.handle(MCP_CHANNELS.list, (): McpServerView[] => mcpManager.list())

  ipcMain.handle(
    MCP_CHANNELS.create,
    async (_event, input: McpServerInput): Promise<McpServerConfig> => {
      const created = createMcpServer(input)
      await mcpManager.refresh()
      return created
    }
  )

  ipcMain.handle(
    MCP_CHANNELS.update,
    async (_event, id: number, input: McpServerInput): Promise<McpServerConfig> => {
      const updated = updateMcpServer(id, input)
      await mcpManager.refresh()
      return updated
    }
  )

  // 删除前的确认在渲染进程用应用内对话框完成，这里只删配置并重建连接
  ipcMain.handle(MCP_CHANNELS.delete, async (_event, id: number): Promise<boolean> => {
    const deleted = deleteMcpServer(id)
    await mcpManager.refresh()
    return deleted
  })

  ipcMain.handle(
    MCP_CHANNELS.setEnabled,
    async (_event, id: number, enabled: boolean): Promise<McpServerConfig> => {
      const saved = setMcpServerEnabled(id, enabled)
      await mcpManager.refresh()
      return saved
    }
  )

  ipcMain.handle(MCP_CHANNELS.probe, (_event, id: number): Promise<McpProbeResult> => {
    return mcpManager.probe(id)
  })

  ipcMain.handle(MCP_CHANNELS.restart, async (_event, id: number): Promise<void> => {
    await mcpManager.restart(id)
  })

  // 状态推送：设置面板可能开着多个窗口，逐个推送；关闭中的窗口跳过
  mcpManager.onChange((view) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue
      window.webContents.send(MCP_CHANNELS.status, view)
    }
  })
}
