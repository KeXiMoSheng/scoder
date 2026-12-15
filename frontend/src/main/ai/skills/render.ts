import type { SkillRecord } from './discover'

/**
 * 技能的模型可见文本：清单（进系统提示）与正文（进 skill 工具结果）两个出口。
 * 两者都只做渲染，不读盘、不校验；发现与校验在 discover.ts 里完成一次。
 */

/** 清单里单条描述的长度上限：摘要塞成整段会把清单变成第二份正文 */
const MAX_CATALOG_DESCRIPTION_CHARS = 500

/**
 * 系统提示里的技能清单：只给名字与用途摘要。
 * 讲清三件事：什么时候用、加载前不要猜正文、一次把相关技能都加载完。
 * @param skills 本轮发现的技能（调用方保证非空）
 */
export function renderSkillCatalog(skills: readonly SkillRecord[]): string {
  return [
    '技能（Skills）的规则：',
    '1. 技能是一组可复用的任务专用指令。用户点名某个技能、或任务明显落在某条描述的范围里时，动手前先用 skill 工具按确切名字加载它的完整说明，然后按说明执行。',
    '2. 这里只有名字与用途摘要：没加载前不要凭摘要推断技能内容，也不要跳过加载直接照自己的经验做。',
    '3. 相关技能一次加载完再开始；已经加载过的技能不必重复加载。',
    '可用技能：',
    ...skills.map((skill) => `- \`${skill.name}\`：${catalogDescription(skill.description)}`)
  ].join('\n')
}

/**
 * 加载后的技能正文：与 deepseek-harness 的 skill_content 同构，
 * 用固定标签把「资源基准」和「要照做的指令」分开，
 * 相对路径一律按 baseDir 解析，读资源只在需要时进行。
 * @param skill 已发现的技能
 */
export function renderSkillContent(skill: SkillRecord): string {
  const lines = [`<skill_content name="${escapeAttr(skill.name)}">`, '<skill_resources>']
  lines.push(`Skill file: ${escapeText(skill.path)}`)
  if (skill.baseDir !== undefined) {
    lines.push(`Base directory for this skill: ${escapeText(skill.baseDir)}`)
    lines.push(
      'Resolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed.'
    )
  }
  lines.push('</skill_resources>', '', '<skill_instructions>')
  if (skill.whenToUse !== undefined) {
    lines.push(`适用时机：${skill.whenToUse}`, '')
  }
  lines.push(skill.content, '</skill_instructions>', '</skill_content>')
  return lines.join('\n')
}

/** 摘要压成一行并按上限截断 */
function catalogDescription(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim()
  if (normalized.length <= MAX_CATALOG_DESCRIPTION_CHARS) return normalized
  return `${normalized.slice(0, MAX_CATALOG_DESCRIPTION_CHARS - 1)}…`
}

/** 标签属性里的技能名转义 */
function escapeAttr(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

/** 嵌进标签里的自由文本转义，避免路径里的尖括号截断框架 */
function escapeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}
