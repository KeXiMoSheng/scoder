/**
 * 长期记忆冒烟测试：验证工具行为、作用域隔离、系统提示注入与自动提炼的解析规则。
 *
 * 与 test:question / test:mcp 同样的理由：项目没有前端测试运行器，
 * 用 rolldown 把主进程模块打成 CJS 后直接跑（见 package.json 的 test:memory）。
 * 记忆服务用内存假实现：真实 SQL 层由 better-sqlite3 承担，而它是按 Electron ABI
 * 编译的，纯 Node 下跑不起来；落库路径改由启动应用手动验证。
 */

import { buildSystemPrompt, memorySection } from '../src/main/ai/prompt'
import { createMemoryTools } from '../src/main/ai/tools/memory'
import type { ToolContext, ToolDefinition } from '../src/main/ai/tools/registry'
import { parseCandidates } from '../src/main/memory/extract-parse'
import { parseMemorySettings } from '../src/main/memory/validate'
import type { MemoryService } from '../src/main/memory/service'
import {
  MEMORY_CONTENT_MAX_CHARS,
  MEMORY_TITLE_MAX_CHARS,
  type MemoryEntry,
  type MemoryFilter,
  type MemoryInput
} from '../src/shared/memory/types'

/** 断言失败即退出，避免后续断言给出误导性的连锁错误 */
function assert(condition: boolean, message: string): void {
  if (!condition) {
    console.error(`✗ ${message}`)
    process.exit(1)
  }
  console.log(`✓ ${message}`)
}

/** 执行一次预期失败的调用并取回错误消息；没有失败时返回空串（工具可能在返回 Promise 前同步抛出） */
async function rejection(run: () => Promise<unknown>): Promise<string> {
  try {
    await run()
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** 被测的工作区与另一个无关工作区：用于验证项目记忆不串味 */
const PROJECT = '/workspace/memory-demo'
const OTHER_PROJECT = '/workspace/other'

/** 内存版记忆服务：语义与 SQL 实现一致（同一作用域下标题相同即同一条） */
function fakeService(): MemoryService {
  const rows: MemoryEntry[] = []
  let nextId = 1
  const stamp = '2026-01-01T00:00:00.000Z'

  const find = (input: MemoryInput): MemoryEntry | undefined =>
    rows.find(
      (row) =>
        row.scope === input.scope &&
        row.projectPath === input.projectPath &&
        row.title === input.title
    )

  return {
    list(filter: MemoryFilter = {}) {
      const keyword = filter.query?.toLowerCase()
      return rows.filter((row) => {
        if (filter.scope !== undefined && row.scope !== filter.scope) return false
        if (filter.projectPath !== undefined && row.projectPath !== filter.projectPath) return false
        if (filter.category !== undefined && row.category !== filter.category) return false
        if (keyword === undefined) return true
        return [row.title, row.keywords, row.content].some((field) =>
          field.toLowerCase().includes(keyword)
        )
      })
    },
    create(input: MemoryInput, source: 'user' | 'agent' | 'auto') {
      const existing = find(input)
      if (existing !== undefined) {
        const merged: MemoryEntry = {
          ...existing,
          category: input.category,
          keywords: input.keywords,
          content: input.content,
          source
        }
        rows[rows.indexOf(existing)] = merged
        return merged
      }
      const entry: MemoryEntry = {
        id: nextId,
        scope: input.scope,
        projectPath: input.projectPath,
        category: input.category,
        title: input.title,
        keywords: input.keywords,
        content: input.content,
        source,
        createdAt: stamp,
        updatedAt: stamp
      }
      nextId += 1
      rows.push(entry)
      return entry
    },
    update(id, input) {
      const index = rows.findIndex((row) => row.id === id)
      if (index < 0) throw new Error('记忆不存在，可能已被删除')
      const entry: MemoryEntry = {
        ...rows[index],
        scope: input.scope,
        projectPath: input.projectPath,
        category: input.category,
        title: input.title,
        keywords: input.keywords,
        content: input.content
      }
      rows[index] = entry
      return entry
    },
    remove(id) {
      const index = rows.findIndex((row) => row.id === id)
      if (index < 0) return false
      rows.splice(index, 1)
      return true
    },
    clear(filter) {
      let removed = 0
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const row = rows[index]
        if (row.scope !== filter.scope) continue
        if (filter.projectPath !== undefined && row.projectPath !== filter.projectPath) continue
        rows.splice(index, 1)
        removed += 1
      }
      return removed
    },
    forPrompt(projectPath) {
      return rows.filter(
        (row) =>
          row.scope === 'global' || (row.scope === 'project' && row.projectPath === projectPath)
      )
    }
  }
}

/** 工具执行上下文：记忆工具只读 cwd，其余依赖用占位值 */
function toolContext(cwd: string = PROJECT): ToolContext {
  return {
    cwd,
    sessionId: 'session-memory-smoke',
    callId: 'call-memory-smoke',
    signal: new AbortController().signal
  } as unknown as ToolContext
}

/** 按名字取工具 */
function tool(registry: readonly ToolDefinition[], name: string): ToolDefinition {
  const found = registry.find((item) => item.name === name)
  if (found === undefined) {
    console.error(`✗ 工具未注册：${name}`)
    process.exit(1)
  }
  return found
}

async function main(): Promise<void> {
  const service = fakeService()
  // 另一个项目里的记忆：任何查询与提示词都不该带出来
  service.create(
    {
      scope: 'project',
      projectPath: OTHER_PROJECT,
      category: 'convention',
      title: '另一个项目的构建方式',
      keywords: 'pnpm, 构建',
      content: '另一个项目也用 pnpm 构建'
    },
    'user'
  )
  service.create(
    {
      scope: 'global',
      projectPath: '',
      category: 'preference',
      title: '回答用中文',
      keywords: '语言, 中文',
      content: '回答一律用中文'
    },
    'user'
  )

  const tools = createMemoryTools(service)
  const write = tool(tools, 'memory_write')
  const search = tool(tools, 'memory_search')
  const forget = tool(tools, 'memory_forget')
  const ctx = toolContext()

  // 写入：缺省作用域是项目记忆、缺省分类是项目信息，正文去首尾空白
  const written = await write.execute(
    { title: '本项目用 pnpm', keywords: 'pnpm, 依赖', content: '  依赖统一用 pnpm 管理  ' },
    ctx
  )
  const writtenId = (written.meta as { memoryId: number }).memoryId
  assert(written.text.includes('已记住') && written.text.includes('项目'), '默认写入项目记忆')
  assert(written.text.includes('项目信息'), '默认分类是项目信息')
  assert(!written.text.includes('  '), '写入前去掉首尾空白')

  // 去重：同一作用域下标题相同不会重复落库，命中的还是同一条
  const again = await write.execute(
    { title: '本项目用 pnpm', keywords: 'pnpm', content: '依赖统一用 pnpm 管理，锁定版本' },
    ctx
  )
  assert(again.text.includes(`#${writtenId}`), '重复写入命中同一条记忆')
  assert(
    service.list({ scope: 'project', projectPath: PROJECT }).length === 1,
    '内容相同不重复保存'
  )

  // 全局：分类只能是用户偏好，projectPath 落库为空串
  await write.execute(
    {
      title: '提交信息用中文',
      keywords: 'git, 提交',
      content: '提交信息用中文描述',
      scope: 'global'
    },
    ctx
  )
  const globals = service.list({ scope: 'global' })
  assert(
    globals.every((row) => row.projectPath === ''),
    '用户级记忆不带工作区路径'
  )
  assert(
    globals.some((row) => row.category === 'preference' && row.title === '提交信息用中文'),
    '用户级记忆落到用户偏好分类'
  )

  // 校验：空标题、超长标题、空内容、超长内容、分类越界都被拒绝，错误消息直接可读
  assert(
    (await rejection(() => write.execute({ title: '  ', content: 'x' }, ctx))).includes('标题'),
    '空标题被拒绝'
  )
  assert(
    (
      await rejection(() =>
        write.execute({ title: 'x'.repeat(MEMORY_TITLE_MAX_CHARS + 1), content: 'x' }, ctx)
      )
    ).includes(String(MEMORY_TITLE_MAX_CHARS)),
    '超长标题被拒绝并说明上限'
  )
  assert(
    (await rejection(() => write.execute({ title: '标题', content: ' ' }, ctx))).includes('内容'),
    '空内容被拒绝'
  )
  assert(
    (
      await rejection(() =>
        write.execute({ title: '标题', content: 'x'.repeat(MEMORY_CONTENT_MAX_CHARS + 1) }, ctx)
      )
    ).includes(String(MEMORY_CONTENT_MAX_CHARS)),
    '超长内容被拒绝并说明上限'
  )
  // 全局作用域不接受项目级分类：工具会把它回落到用户偏好，而不是报错中断
  const fallback = await write.execute(
    { title: '全局偏好分类回落', content: '内容', scope: 'global', category: 'convention' },
    ctx
  )
  assert(fallback.text.includes('用户偏好'), '分类越界时回落到该作用域的缺省分类')

  // 检索：标题、关键词与正文都参与匹配，且只返回用户级与当前项目
  const byTitle = await search.execute({ query: 'pnpm' }, ctx)
  assert(byTitle.text.includes('本项目用 pnpm'), '检索命中标题')
  assert(!byTitle.text.includes('另一个项目'), '检索不会泄漏其它项目的记忆')
  const byKeyword = await search.execute({ query: 'git' }, ctx)
  assert(byKeyword.text.includes('提交信息用中文'), '检索命中关键词')
  const byContent = await search.execute({ query: '锁定版本' }, ctx)
  assert(byContent.text.includes('本项目用 pnpm'), '检索命中正文')

  const scoped = await search.execute({ query: '中文', scope: 'project' }, ctx)
  assert(!scoped.text.includes('回答用中文'), '按作用域过滤生效')
  const categoryHits = await search.execute({ category: 'preference' }, ctx)
  assert(categoryHits.text.includes('回答用中文'), '按分类过滤生效')
  const limited = await search.execute({ limit: 1 }, ctx)
  assert(limited.text.split('\n\n').length === 1, 'limit 限制返回条数')

  // 删除：先删一条，再删一次得到“没有找到”
  const target = service.list({ query: '提交信息' })[0]
  const removed = await forget.execute({ id: target.id }, ctx)
  assert(removed.text.includes('已删除'), '删除已有记忆')
  const removedAgain = await forget.execute({ id: target.id }, ctx)
  assert(removedAgain.text.includes('没有找到'), '重复删除给出提示')
  const badId = await rejection(() => forget.execute({ id: 0 }, ctx))
  assert(badId.includes('正整数'), '非法 id 被拒绝')

  // 系统提示：默认开关下只带用户级与当前项目的记忆
  const entries = service.forPrompt(PROJECT)
  const prompt = buildSystemPrompt(
    PROJECT,
    'linux',
    [],
    { vision: false },
    {
      entries,
      autoGenerate: false,
      retrieval: true
    }
  )
  assert(prompt.includes('长期记忆的规则'), '提示词包含记忆规则')
  assert(prompt.includes('回答用中文'), '提示词包含用户级记忆')
  assert(prompt.includes('本项目用 pnpm'), '提示词包含当前项目记忆')
  assert(!prompt.includes('另一个项目'), '提示词不含其它项目的记忆')
  assert(prompt.includes('只有用户明确要求时才写记忆'), '自动生成关闭时收紧写入规则')

  const autoOn = memorySection({ entries, autoGenerate: true, retrieval: true })
  assert(autoOn.includes('自动生成已开启'), '自动生成开启时放宽写入规则')

  const retrievalOff = memorySection({ entries, autoGenerate: false, retrieval: false })
  assert(!retrievalOff.includes('本项目用 pnpm'), '检索关闭时不附带记忆条目')
  assert(retrievalOff.includes('记忆检索已关闭'), '检索关闭时给出说明')

  // 预算：记忆再多也只占固定的字符上限，并提示用 memory_search 检索剩余条目
  const many: MemoryEntry[] = Array.from({ length: 40 }, (_, index) => ({
    id: index + 1,
    scope: 'global' as const,
    projectPath: '',
    category: 'preference' as const,
    title: `第 ${index + 1} 条记忆`,
    keywords: '',
    content: '填'.repeat(300),
    source: 'auto' as const,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }))
  const section = memorySection({ entries: many, autoGenerate: false, retrieval: true })
  assert(section.includes('另有'), '超出预算时提示剩余条数')
  assert(section.length < 4_400, '记忆段落按字符预算截断')

  const empty = memorySection({ entries: [], autoGenerate: false, retrieval: true })
  assert(empty.includes('暂无'), '没有记忆时给出“暂无”')

  // 自动提炼的解析：容忍代码块包裹、丢弃非法条目、标题去重、最多 3 条
  const raw = [
    '```json',
    JSON.stringify([
      {
        scope: 'project',
        category: 'convention',
        title: '提交前先跑 typecheck',
        keywords: 'typecheck, 提交',
        content: '提交前先执行 npm run typecheck'
      },
      {
        scope: 'global',
        category: 'convention',
        title: '回答用中文',
        content: '全局分类越界会被回落'
      },
      { scope: 'project', title: '', content: '没有标题的条目会被丢掉' },
      {
        scope: 'project',
        category: 'lesson',
        title: '另一个项目的构建方式',
        content: '与已有标题重复，应被跳过'
      },
      { scope: 'project', category: 'lesson', title: '教训一', content: '内容一' },
      { scope: 'project', category: 'lesson', title: '教训二', content: '内容二' },
      { scope: 'project', category: 'lesson', title: '教训三', content: '内容三' }
    ]),
    '```'
  ].join('\n')
  const candidates = parseCandidates(raw, PROJECT, ['另一个项目的构建方式'])
  assert(candidates.length === 3, '自动提炼最多保留 3 条')
  assert(candidates[0].title === '提交前先跑 typecheck', '合法条目按顺序保留')
  assert(candidates[0].category === 'convention', '分类保留')
  assert(
    candidates[1].scope === 'global' && candidates[1].category === 'preference',
    '全局分类越界回落到用户偏好'
  )
  assert(
    !candidates.some((candidate) => candidate.title === '另一个项目的构建方式'),
    '与已有标题重复的候选被跳过'
  )
  assert(parseCandidates('not json', PROJECT).length === 0, '非 JSON 输出不产生记忆')

  // 开关校验：两个字段都必须是布尔值
  const settingsOk = parseMemorySettings({ autoGenerate: true, retrieval: false })
  assert(settingsOk.autoGenerate && !settingsOk.retrieval, '开关解析正常')
  const settingsBad = await rejection(async () => parseMemorySettings({ autoGenerate: 'yes' }))
  assert(settingsBad.includes('布尔值'), '开关类型非法时拒绝')

  console.log('\n记忆冒烟测试全部通过')
}

void main()
