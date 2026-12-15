import { renderSkillContent } from '../skills/render'
import type { ToolDefinition } from './registry'
import { requireString, sectionText } from './registry'

/**
 * skill 工具：按名字加载技能的完整说明。
 *
 * 与 deepseek-harness 的 skill 工具同构：模型先在系统提示里看到一份清单（名字 + 摘要），
 * 命中后再用这个工具换取正文。清单与正文同源——都取自本轮发现的结果（ctx.skills），
 * 因此「提示里列出的技能」和「这里能加载到的技能」不会分叉，工具也不需要再扫一次磁盘。
 */
export function createSkillTool(): ToolDefinition {
  return {
    name: 'skill',
    description:
      '加载一个技能的完整说明。用户点名某个技能、或任务明显符合系统提示里某个技能的描述时，' +
      '在动手前按系统提示「可用技能」里的确切名字调用它，然后按加载到的说明执行。' +
      '只接受清单里出现过的名字；清单里没有的技能无从加载。',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: '技能名，必须与系统提示「可用技能」里列出的名字完全一致。'
        }
      },
      required: ['name'],
      additionalProperties: false
    },
    async execute(args, ctx) {
      const name = requireString(args, 'name')
      const skill = ctx.skills.find((candidate) => candidate.name === name)
      if (skill === undefined) {
        throw new Error(`未知技能：${name}（${availableNames(ctx.skills)}）`)
      }
      return {
        text: renderSkillContent(skill),
        meta: { name: skill.name, path: skill.path, source: skill.source }
      }
    },
    presentCall(args) {
      return { kind: 'generic', title: `加载技能 ${optionalName(args) ?? ''}`.trim() }
    },
    presentResult(args, outcome) {
      return {
        kind: 'generic',
        title: `加载技能 ${optionalName(args) ?? ''}`.trim(),
        // 卡片只展示指令本身；<skill_resources> 是给模型解析相对路径用的
        body: sectionText(outcome.text, 'skill_instructions')
      }
    }
  }
}

/** 参数还没流完时名字可能是空的，卡片标题不能因此挂一个 undefined */
function optionalName(args: Record<string, unknown>): string | undefined {
  const value = args.name
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** 失败信息里列出当前可加载的名字，让模型下一步能自己纠正 */
function availableNames(skills: readonly { name: string }[]): string {
  if (skills.length === 0) return '当前没有可用技能'
  return `可用：${skills.map((skill) => skill.name).join('、')}`
}
