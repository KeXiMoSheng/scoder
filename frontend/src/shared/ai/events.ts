/** AI 通道名：主进程与 preload 共用，避免字符串在两处漂移 */

export const AI_CHANNELS = {
  /** 渲染进程 → 主进程：启动一轮对话（invoke，立即返回） */
  send: 'ai:send',
  /** 渲染进程 → 主进程：在一轮对话执行期间排队或插话（invoke，只进收件箱） */
  enqueue: 'ai:enqueue',
  /** 渲染进程 → 主进程：修改一条排队消息（删除 / 插话发送，invoke） */
  updateQueue: 'ai:queue:update',
  /** 渲染进程 → 主进程：中止一轮对话（单向 send） */
  abort: 'ai:abort',
  /** 渲染进程 → 主进程：把粘贴的图片先入库，拿到可打开的预览路径（invoke） */
  stageImage: 'ai:image:stage',
  /** 渲染进程 → 主进程：回应审批请求（单向 send） */
  approval: 'ai:approval',
  /** 渲染进程 → 主进程：回答一次 ask_user_question（invoke） */
  answerQuestion: 'ai:questions:answer',
  /** 主进程 → 渲染进程：流式事件（单向 send） */
  event: 'ai:event',
  /** 渲染进程 → 主进程：列出磁盘上的会话摘要（invoke） */
  listSessions: 'ai:sessions:list',
  /** 渲染进程 → 主进程：删除一个会话日志（invoke） */
  deleteSession: 'ai:sessions:delete',
  /** 渲染进程 → 主进程：批量删除多个会话日志（invoke；确认由渲染进程先做一次） */
  deleteSessions: 'ai:sessions:delete-many',
  /** 渲染进程 → 主进程：保存会话标题（invoke） */
  updateSessionTitle: 'ai:sessions:title',
  /** 渲染进程 → 主进程：导出会话日志到用户选中的目录（invoke） */
  exportSession: 'ai:sessions:export',
  /** 渲染进程 → 主进程：批量导出多个会话日志到同一目录（invoke） */
  exportSessions: 'ai:sessions:export-many',
  /** 渲染进程 → 主进程：读取会话历史消息（invoke） */
  loadMessages: 'ai:sessions:messages',
  /** 渲染进程 → 主进程：手动压缩会话历史（invoke） */
  compactSession: 'ai:sessions:compact',
  /** 渲染进程 → 主进程：读取某轮某文件的改动基线（invoke） */
  readChangeBaseline: 'ai:changes:baseline',
  /** 渲染进程 → 主进程：覆盖某轮某文件的改动基线（invoke，接受改动后调用） */
  saveChangeBaseline: 'ai:changes:baseline-save',
  /** 渲染进程 → 主进程：读取一个会话的全部文件审查进度（invoke） */
  readReviews: 'ai:changes:reviews',
  /** 渲染进程 → 主进程：保存一个文件的审查进度（invoke） */
  saveReview: 'ai:changes:review-save'
} as const
