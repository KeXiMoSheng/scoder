import { createAskUserTool } from './ask'

import { createBrowserTools } from './browser'
import { createEditTool } from './edit'
import { createReadImageTool } from './image'
import { createListTool } from './list'
import { createMemoryTools } from './memory'
import { createReadTool } from './read'
import { ToolRegistry } from './registry'
import { createGlobTool, createGrepTool } from './search'
import { createBashTool } from './shell'
import { createTodoTool } from './todo'
import { createWriteTool } from './write'
import { memoryService } from '../../memory/service'

/**
 * 装配工具集：只读的 read / read_image / list / glob / grep，执行命令的 bash，
 * 写入的 write / edit，主动询问用户的 ask_user_question，以及规划用的 todo_write，以及前端自测用的浏览器工具。
 * 长期记忆的 memory_write / memory_search / memory_forget 读写本地记忆库，跨会话生效。
 * 写工具的安全性来自“先读后改”（ctx.observation），而不是审批弹窗；
 * 工作区边界由 fs.resolve 统一保证。
 * bash 只固定了 cwd、超时与输出上限；审批/沙箱/后台任务留作后续扩展点。
 * @returns 已注册全部工具的注册表
 */
export function createToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry()
  registry.register(createReadTool())
  registry.register(createReadImageTool())
  registry.register(createListTool())
  registry.register(createGlobTool())
  registry.register(createGrepTool())
  registry.register(createBashTool())
  registry.register(createWriteTool())
  registry.register(createEditTool())
  registry.register(createAskUserTool())
  registry.register(createTodoTool())
  for (const tool of createMemoryTools(memoryService)) {
    registry.register(tool)
  }
  for (const tool of createBrowserTools()) {
    registry.register(tool)
  }
  return registry
}
