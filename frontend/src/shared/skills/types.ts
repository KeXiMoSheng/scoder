/** 技能子系统的对外类型：设置页与主进程共用的投影 */

/** 技能来源：工作区内的技能优先于用户级同名技能 */
export type SkillSource = 'project' | 'user'

/**
 * 设置页展示的一条技能：发现结果 + 当前启用状态。
 * 只有名字、摘要、来源与路径，不包含正文：列表不需要它，正文只在模型加载时使用。
 */
export interface SkillView {
  /** 技能名，同时也是 skill 工具的参数 */
  name: string
  /** 一句话用途说明（进系统提示的清单） */
  description: string
  /** 可选的额外触发说明 */
  whenToUse?: string
  /** 指令文件绝对路径，供用户核对来源 */
  path: string
  source: SkillSource
  /** 是否出现在系统提示里、能否被 skill 工具加载 */
  enabled: boolean
  /**
   * 同名技能在更优先的来源里也存在：这一条被压住，
   * 不会进入系统提示，也不会出现在输入框的 / 列表里。
   * 只有设置页用来看见「用户级也有一份」这种情况。
   */
  shadowed?: boolean
}

/** 技能包装到哪里：工作区内（跟随项目）或用户级（所有项目都可见） */
export type SkillInstallTarget = 'project' | 'user'

/**
 * 一次技能包导入的结果。
 * 用户取消文件选择或取消选择安装位置时只有 canceled，其余字段按空处理。
 */
export interface SkillImportResult {
  /** 用户取消了文件选择或安装位置选择 */
  canceled: boolean
  /** 实际落盘的技能根；取消时为 null */
  target: SkillInstallTarget | null
  /** 本次新建的技能名 */
  imported: string[]
  /** 覆盖了同名已有技能的技能名 */
  replaced: string[]
  /** 导入后重新发现的完整列表：设置页直接替换，不必再拉一次 */
  skills: SkillView[]
}
