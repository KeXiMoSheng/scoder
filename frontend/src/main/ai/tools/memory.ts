import {
  MEMORY_CATEGORIES,
  MEMORY_CATEGORY_META,
  MEMORY_SCOPE_LABELS,
  MEMORY_SCOPES,
  categoriesOf,
  type MemoryCategory,
  type MemoryEntry,
  type MemoryScope
} from '../../../shared/memory/types'
import type { MemoryService } from '../../memory/service'
import { parseMemoryId, parseMemoryInput } from '../../memory/validate'
import type { ToolCardView } from '../../../shared/ai/types'
import type { ToolDefinition } from './registry'
import { optionalInteger, optionalString } from './registry'

/** 检索一次最多返回的条数上限：记忆正文较长，再多也不该塞进一次工具结果 */
const SEARCH_LIMIT_MAX = 10

/** 检索默认返回条数 */
const SEARCH_LIMIT_DEFAULT = 5

/** 检索结果里每条记忆附带的正文长度，避免长记忆挤占上下文 */
const SEARCH_CONTENT_PREVIEW_CHARS = 400

/**
 * 长期记忆工具：写入、检索、删除。
 *
 * 与 deepseek-harness 的工具风格一致：失败以文本回灌而不是抛给界面；
 * 卡片只描述“做了什么”，正文就是记忆本身，历史重放时能原样展示。
 * 作用域默认取项目级：模型最容易误记的是本项目规范与背景；跨工作区偏好需要显式声明。
 * @param service 记忆服务（装配时注入真实实现，冒烟测试注入假实现）
 */
export function createMemoryTools(service: MemoryService): ToolDefinition[] {
  return [writeTool(service), searchTool(service), forgetTool(service)]
}

/** memory_write：把值得长期保留的信息写成一条记忆 */
function writeTool(service: MemoryService): ToolDefinition {
  return {
    name: 'memory_write',
    description:
      '把值得长期保留的信息写成一条记忆，跨会话生效。' +
      '用户明确要求「记住……」时应当调用；开启自动生成时，也可以主动记录对话里确认过的偏好、规范、项目背景或踩坑结论。' +
      '一条记忆只讲一件事：title 是一句话概括，content 写清背景与结论，keywords 填便于检索的词。' +
      '不要记录临时任务状态、能从代码直接读到的内容，以及密码、密钥、令牌等敏感信息。' +
      '默认写成本项目记忆（scope=project）；只涉及用户本人、跨工作区通用的偏好才用 scope=global。',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: '一句话概括，列表里展示的就是它；不超过 60 字。'
        },
        content: {
          type: 'string',
          description: '记忆正文：背景、结论与必要细节；不超过 2000 字。'
        },
        keywords: {
          type: 'string',
          description: '检索关键词，逗号分隔（如「pnpm, 提交信息, 构建」）；可为空。'
        },
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
          description:
            'preference（用户偏好，仅限全局）| convention（开发规范）| info（项目信息）| lesson（经验教训）。'
        },
        scope: {
          type: 'string',
          enum: [...MEMORY_SCOPES],
          description: 'project（本项目，默认）| global（用户级，所有工作区生效）。'
        }
      },
      required: ['title', 'content'],
      additionalProperties: false
    },
    execute(args, ctx) {
      const scope = scopeOf(args.scope) ?? 'project'
      const category = categoryOf(args.category, scope) ?? defaultCategoryOf(scope)
      const input = parseMemoryInput({
        scope,
        projectPath: ctx.cwd,
        category,
        title: args.title,
        keywords: args.keywords,
        content: args.content
      })
      const entry = service.create(input, 'agent')
      return Promise.resolve({
        text: `已记住（${MEMORY_SCOPE_LABELS[entry.scope]} · ${MEMORY_CATEGORY_META[entry.category].label}，记忆 #${entry.id}）：${entry.title}`,
        meta: { memoryId: entry.id, scope: entry.scope, category: entry.category }
      })
    },
    presentCall(args) {
      return cardOf('记住一条记忆', titleOf(args.title))
    },
    presentResult(args, outcome) {
      return cardOf('记住一条记忆', titleOf(args.title) ?? outcome.text)
    }
  }
}

/** memory_search：找回没有随提示词附上的记忆 */
function searchTool(service: MemoryService): ToolDefinition {
  return {
    name: 'memory_search',
    description:
      '检索长期记忆：系统提示只附带一部分记忆，需要更多条目、或用户问「你还记得什么」时用它。' +
      '检索范围覆盖标题、关键词与正文，只返回用户级记忆与当前工作区的项目记忆，不会看到其它项目的记忆。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '在标题、关键词与正文里做包含匹配，不区分大小写；为空则列出全部。'
        },
        scope: {
          type: 'string',
          enum: [...MEMORY_SCOPES],
          description: '只看某一级作用域；缺省时用户级与当前项目一起返回。'
        },
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
          description: '只看某一分类；缺省时不限。'
        },
        limit: { type: 'number', description: `最多返回条数，默认 ${SEARCH_LIMIT_DEFAULT}。` }
      },
      additionalProperties: false
    },
    execute(args, ctx) {
      const scope = scopeOf(args.scope)
      const category = categoryOf(args.category, scope)
      const limit = optionalInteger(args, 'limit', SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX)
      const entries = service
        .list({ query: optionalString(args, 'query'), category })
        // 作用域隔离：只允许用户级与当前工作区的项目记忆进入结果
        .filter((entry) => entry.scope === 'global' || entry.projectPath === ctx.cwd)
        .filter((entry) => scope === undefined || entry.scope === scope)
        .slice(0, limit)
      return Promise.resolve({
        text: entries.length === 0 ? '没有找到匹配的记忆。' : entries.map(formatEntry).join('\n\n'),
        meta: { count: entries.length, ids: entries.map((entry) => entry.id) }
      })
    },
    presentCall(args) {
      const query = optionalString(args, 'query')
      return cardOf('检索记忆', query ? `关键词：${query}` : '列出全部记忆')
    },
    presentResult(args, outcome) {
      const query = optionalString(args, 'query')
      return cardOf(`检索记忆${query ? `：${query}` : ''}`, outcome.text)
    }
  }
}

/** memory_forget：用户要求忘掉某条记忆时删除 */
function forgetTool(service: MemoryService): ToolDefinition {
  return {
    name: 'memory_forget',
    description:
      '删除一条长期记忆。用户明确要求忘掉某事时使用：先用 memory_search 找到对应条目的 id，再调用它删除。' +
      '只删用户要求忘掉的那一条，不要批量清理。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'number', description: '记忆 id（来自 memory_search 或系统提示里的编号）。' }
      },
      required: ['id'],
      additionalProperties: false
    },
    execute(args) {
      const id = parseMemoryId(args.id)
      const removed = service.remove(id)
      return Promise.resolve({
        text: removed ? `已删除记忆 #${id}。` : `没有找到记忆 #${id}，可能已被删除。`
      })
    },
    presentCall(args) {
      return cardOf('忘记一条记忆', `#${String(args.id ?? '')}`)
    },
    presentResult(_args, outcome) {
      return cardOf('忘记一条记忆', outcome.text)
    }
  }
}

/** 检索结果里一条记忆的完整展示：标题、分类、关键词与正文预览 */
function formatEntry(entry: MemoryEntry): string {
  const head = `#${entry.id} [${MEMORY_SCOPE_LABELS[entry.scope]} · ${MEMORY_CATEGORY_META[entry.category].label}] ${entry.title}`
  const keywords = entry.keywords.trim()
  const content =
    entry.content.length > SEARCH_CONTENT_PREVIEW_CHARS
      ? `${entry.content.slice(0, SEARCH_CONTENT_PREVIEW_CHARS)}…`
      : entry.content
  return [head, ...(keywords.length > 0 ? [`关键词：${keywords}`] : []), `内容：${content}`].join(
    '\n'
  )
}

/** 组装通用卡片；正文为空时只留标题 */
function cardOf(title: string, body: string | undefined): ToolCardView {
  return body && body.length > 0 ? { kind: 'generic', title, body } : { kind: 'generic', title }
}

/** 模型可能传 null 或空串：读不出标题时交给结果文本兜底 */
function titleOf(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined
}

/** 作用域参数：非法值按缺省处理，真正校验交给 parseMemoryInput */
function scopeOf(raw: unknown): MemoryScope | undefined {
  return typeof raw === 'string' && (MEMORY_SCOPES as readonly string[]).includes(raw)
    ? (raw as MemoryScope)
    : undefined
}

/** 分类参数：必须属于给定作用域，否则返回 undefined 交给缺省值 */
function categoryOf(raw: unknown, scope: MemoryScope | undefined): MemoryCategory | undefined {
  if (typeof raw !== 'string') {
    return undefined
  }
  const allowed = categoriesOf(scope ?? 'project')
  return (allowed as readonly string[]).includes(raw) ? (raw as MemoryCategory) : undefined
}

/** 各作用域缺省分类：项目级先进「项目信息」，用户级只有「用户偏好」 */
function defaultCategoryOf(scope: MemoryScope): MemoryCategory {
  return scope === 'global' ? 'preference' : 'info'
}
