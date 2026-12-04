/**
 * 记忆的运行开关：面板上的两个 Switch 就对应这两个字段。
 *
 * - autoGenerate：每轮对话结束后自动提炼记忆（会多一次模型调用）
 * - retrieval：把已保存的记忆随每条请求注入系统提示
 */

/** 记忆开关 */
export interface MemoryRuntimeSettings {
  /** 开启自动生成：每轮结束后根据聊天内容自动提炼记忆 */
  autoGenerate: boolean
  /** 开启记忆检索：把记忆随请求注入系统提示，供模型自动使用 */
  retrieval: boolean
}

/** 缺省值：自动生成默认关闭（省一次模型调用），检索默认开启 */
export const DEFAULT_MEMORY_SETTINGS: MemoryRuntimeSettings = {
  autoGenerate: false,
  retrieval: true
}

/** 记忆开关的 IPC 通道 */
export const MEMORY_SETTINGS_CHANNELS = {
  /** 渲染进程 → 主进程：读取开关（invoke） */
  get: 'memory:settings:get',
  /** 渲染进程 → 主进程：保存开关（invoke） */
  save: 'memory:settings:save'
} as const
