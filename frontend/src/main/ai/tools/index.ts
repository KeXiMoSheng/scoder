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
import { createSkillTool } from './skill'
import { createSubagentTool } from './subagent'
import { createTodoTool } from './todo'
import { createTerminalTools } from './terminal'
import { createWriteTool } from './write'
import { memoryService } from '../../memory/service'
import { createSubagentRunner } from '../subagents/runtime'

/**
 * 装配工具集：只读的 read / read_image / list / glob / grep，执行命令的 bash，
 * 写入的 write / edit，主动询问用户的 ask_user_question，规划用的 todo_write，
 * 按需加载任务指令的 skill，以及前端自测用的浏览器工具。
 * 长期记忆的 memory_write / memory_search / memory_forget 读写本地记忆库，跨会话生效。
 * 常驻终端 terminal_* 在命令行面板里的同一个 shell 中执行命令，不设超时，适合长期运行的服务。
 * 委派工具 subagent 把一件可以独立完成的任务交给后台子智能体，立即返回激活信息，
 * 完成后由通知把最终答复交回父会话；子级拿到的是这份注册表的副本，按深度隐藏委派工具与 ask_user_question。
 * 写工具的安全性来自“先读后改”（ctx.observation），而不是审批弹窗；
 * 工作区边界由 fs.resolve 统一保证。
 * bash 只固定了 cwd、超时与输出上限；审批/沙箱留作后续扩展点，后台长任务走常驻终端。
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
  for (const tool of createTerminalTools()) {
    registry.register(tool)
  }
  registry.register(createWriteTool())
  registry.register(createEditTool())
  registry.register(createAskUserTool())
  registry.register(createTodoTool())
  for (const tool of createMemoryTools(memoryService)) {
    registry.register(tool)
  }
  registry.register(createSkillTool())
  for (const tool of createBrowserTools()) {
    registry.register(tool)
  }
  // 放在最后注册：子智能体的工具清单是这份注册表的副本，先装齐再交给它
  registry.register(createSubagentTool({ run: createSubagentRunner(registry) }))
  return registry
}
