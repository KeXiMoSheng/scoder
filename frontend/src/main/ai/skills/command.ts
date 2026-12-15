import type { SkillRecord } from './discover'
import { renderSkillContent } from './render'

/**
 * 输入框里的技能命令：消息开头写 `/名字`，这条消息就点名要那个技能。
 *
 * 与 deepseek-harness 的 `/` 口径一致：选中的技能落成纯文本 `/名字 ` 进草稿，
 * 真正「加载正文」由主进程在组装请求时完成——模型看到的技能正文来自磁盘上那份，
 * 而不是渲染进程传来的文本，也不依赖模型是否愿意调 skill 工具。
 * 命令只认消息最前面的连续几个；正文里出现的 `/路径` 不会被误当命令。
 * 正文随本轮请求下发，不落盘：会话日志里保留的是用户真正敲的 `/名字 …`。
 */

/** 命令名文法：与技能名一致（小写字母、数字与连字符） */
const COMMAND_TOKEN = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)$/

/** 一条消息开头解析出的技能命令 */
export interface SkillCommandMatch {
  /** 命中且当前可用的技能（按出现顺序去重） */
  invoked: SkillRecord[]
  /** 形状像命令、但没有对应可用技能的名字（不含斜杠） */
  unknown: string[]
}

/**
 * 解析消息开头的 `/名字` 命令。
 * 连续的命令之间以空白分隔；碰到第一个不是命令的词就停止。
 * @param prompt 用户输入的消息正文
 * @param skills 本轮可用的技能（已按启用偏好过滤）
 * @returns 命中的技能与未知的名字
 */
export function parseSkillCommands(
  prompt: string,
  skills: readonly SkillRecord[]
): SkillCommandMatch {
  const invoked: SkillRecord[] = []
  const unknown: string[] = []
  const text = prompt.trimStart()
  if (!text.startsWith('/')) {
    return { invoked, unknown }
  }
  const byName = new Map(skills.map((skill) => [skill.name, skill]))
  const seen = new Set<string>()
  for (const token of text.split(/\s+/)) {
    const match = COMMAND_TOKEN.exec(token)
    if (match === null) {
      break
    }
    const name = match[1] as string
    if (seen.has(name)) {
      continue
    }
    seen.add(name)
    const skill = byName.get(name)
    if (skill === undefined) {
      unknown.push(name)
      continue
    }
    invoked.push(skill)
  }
  return { invoked, unknown }
}

/**
 * 未知命令的一句话说明：列出当前可用的技能名，用户与模型都能据此纠正。
 * @param unknown 写了但没有对应技能的名字
 * @param skills 本轮可用的技能
 */
export function unknownSkillMessage(
  unknown: readonly string[],
  skills: readonly SkillRecord[]
): string {
  const available =
    skills.length === 0
      ? '当前没有可用技能'
      : `可用：${skills.map((skill) => skill.name).join('、')}`
  return `未找到技能：${unknown.map((name) => `/${name}`).join('、')}（${available}）`
}

/**
 * 命中技能的正文：多条技能拼成一条，作为本轮用户消息之前的额外内容下发给模型。
 * 用的是与 skill 工具同一个 {@link renderSkillContent}，两条通路的正文格式不会分叉。
 * @param invoked 本轮命中的技能
 * @returns 要插入的文本；没有技能时为 undefined
 */
export function renderSkillInstructions(invoked: readonly SkillRecord[]): string | undefined {
  if (invoked.length === 0) {
    return undefined
  }
  return invoked.map((skill) => renderSkillContent(skill)).join('\n\n')
}
