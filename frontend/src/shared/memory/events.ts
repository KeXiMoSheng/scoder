/** 记忆通道名：主进程与 preload 共用，避免字符串在两处漂移 */

export const MEMORY_CHANNELS = {
  /** 渲染进程 → 主进程：按条件列出记忆（invoke） */
  list: 'memory:list',
  /** 渲染进程 → 主进程：新建一条记忆（invoke） */
  create: 'memory:create',
  /** 渲染进程 → 主进程：修改一条记忆（invoke） */
  update: 'memory:update',
  /** 渲染进程 → 主进程：删除一条记忆（invoke） */
  delete: 'memory:delete',
  /** 渲染进程 → 主进程：按作用域清空记忆（invoke） */
  clear: 'memory:clear'
} as const
