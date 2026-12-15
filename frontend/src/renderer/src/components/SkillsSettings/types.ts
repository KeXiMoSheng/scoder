/** SkillsSettings 组件的对外类型定义 */

export interface SkillsSettingsProps {
  /** 当前工作区根目录；没有打开项目时为 null（只列用户级技能） */
  projectPath: string | null
}

/** 这里用到的技能开关忙碌标记：按技能名记录，同一时刻只允许一个在处理 */
export type SkillBusyName = string | null

/** 技能列表的来源标签：全部 / 用户级 / 项目级 */
export type SkillTab = 'all' | 'user' | 'project'
