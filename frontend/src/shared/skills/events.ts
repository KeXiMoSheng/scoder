/**
 * 技能通道：设置页列出磁盘上发现的技能，并读写启用偏好。
 * 发现与落库都在主进程，渲染进程只拿名字、摘要、来源与启用状态。
 */
export const SKILL_CHANNELS = {
  /** 列出当前工作区（含用户级）可发现的技能及其启用状态 */
  list: 'skills:list',
  /** 启用/禁用单个技能，返回更新后的完整列表 */
  setEnabled: 'skills:setEnabled',
  /** 导入一个技能压缩包：选文件、选安装位置、解压落盘，返回更新后的完整列表 */
  importArchive: 'skills:importArchive',
  /** 删除一个技能（删磁盘文件，先弹确认框），返回更新后的完整列表或取消 */
  delete: 'skills:delete'
} as const
