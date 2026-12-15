/**
 * 子智能体可见的工具清单：在父级注册表之上复制一份受限视图。
 *
 * 与 deepseek-harness 的 child composition 取舍不同：这里不重挂工具、不做按 preset 的组装，
 * 只在委派边界上做两件必须做的事——
 * 1. 隐藏 ask_user_question：子智能体没有自己的界面会话，询问没人能答；
 * 2. 到深度上限时隐藏 subagent：模型看不到就不会为一个注定失败的调用付费。
 *
 * 深度在一次子智能体执行期间是固定的，因此这里直接复制定义、不做动态过滤；
 * 复制的是同一批 ToolDefinition（它们本身无状态），执行路径与父级完全一致。
 */
import { ToolRegistry } from '../tools/registry'
import { SUBAGENT_TOOL_NAME } from './task'

/** 子智能体永远拿不到的工具：需要面向用户的交互通道 */
const CHILD_HIDDEN_TOOLS: ReadonlySet<string> = new Set(['ask_user_question'])

/**
 * 为一次子智能体执行构建工具注册表。
 * @param parent 父级使用的注册表（含内置工具与当前已连接的 MCP 工具）
 * @param depth 这个子智能体自己的委派深度
 * @param maxDepth 允许的最大委派深度
 * @returns 只含允许工具的新注册表
 */
export function createChildRegistry(
  parent: ToolRegistry,
  depth: number,
  maxDepth: number
): ToolRegistry {
  const child = new ToolRegistry()
  for (const tool of parent.list()) {
    if (CHILD_HIDDEN_TOOLS.has(tool.name)) {
      continue
    }
    if (tool.name === SUBAGENT_TOOL_NAME && depth >= maxDepth) {
      continue
    }
    child.register(tool)
  }
  return child
}
