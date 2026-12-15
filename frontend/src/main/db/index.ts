/**
 * 本地数据库入口。
 * 外部（main/index.ts、AI 运行时）只从这里导入，不直接接触连接与 SQL：
 * - connection：打开、关闭、取连接
 * - schema：版本与迁移
 * - model-configs：模型配置仓储
 * - model-selection：对话框选中的模型
 * - model-import-settings：一键导入的连接信息
 * - app-settings：应用设置仓储
 * - terminal-settings：终端设置（PowerShell 7 路径）
 * - git-settings：Git 设置（可执行文件路径）
 * - skill-settings：技能启用偏好（被禁用的技能名）
 * - mcp-servers：MCP 服务端配置
 * - ipc：渲染进程通道
 */
export { closeDatabase, initDatabase } from './connection'
export { DbError } from './errors'
export type { DbErrorCode } from './errors'
export { registerDatabaseHandlers } from './ipc'
export { findModelConfigById, createModelConfigs } from './model-configs'
export { getModelImportForm, saveModelImportForm } from './model-import-settings'
export { getAiRuntimeSettings } from './app-settings'
export { getTerminalSettings } from './terminal-settings'
export { getGitSettings } from './git-settings'
export { getFileSettings } from './file-settings'
export { getDisabledSkills, saveDisabledSkills, setSkillEnabled } from './skill-settings'
export {
  createMcpServer,
  deleteMcpServer,
  findMcpServer,
  listMcpServers,
  setMcpServerEnabled,
  updateMcpServer
} from './mcp-servers'
