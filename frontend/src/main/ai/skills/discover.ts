import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { SkillSource } from '../../../shared/skills/types'

// 来源类型与设置页共用一份定义：主进程的发现结果直接投影成 SkillView
export type { SkillSource }

/**
 * 技能发现：把磁盘上的 SKILL.md 收成一份可用的技能清单。
 *
 * 对齐 deepseek-harness 的 skill-filesystem，但只保留一条通路：
 * 扫描两个固定根 → 解析 frontmatter → 按名字去重（项目优先）→ 正文随清单一起读好。
 * 没有 provider 注册表、没有分层 scope、没有 watcher：清单每轮现扫一次，
 * 改了技能文件下一条消息就生效（见 loop/agentLoop.ts）。
 */

/** 技能名文法：小写字母、数字与连字符，与 deepseek-harness 一致 */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * 技能名是否合法：导入技能包、保存启用偏好都要先过这一关，
 * 与发现阶段共用同一份文法，避免「能发现」与「能导入」两套口径。
 * @param name 待校验的技能名
 */
export function isSkillName(name: string): boolean {
  return SKILL_NAME.test(name)
}

/** 目录型技能的入口文件名：<名字>/SKILL.md */
const BUNDLE_ENTRY = 'SKILL.md'

/**
 * 单个技能正文的字符上限。
 * 技能正文会整段进入工具结果并留在历史里，超大文件会挤掉会话真正需要的内容；
 * 超限时截断并留下说明，而不是整条丢弃。
 */
const MAX_BODY_CHARS = 64 * 1024

/** 一个已发现的技能：正文在发现时就读好，工具按名字直接取用 */
export interface SkillRecord {
  /** 技能名，同时是加载时使用的唯一标识 */
  name: string
  /** 一句话用途说明，进系统提示的清单 */
  description: string
  /** 可选的额外触发说明，只在加载后的正文头部出现 */
  whenToUse?: string
  /** 指令正文（已去掉 frontmatter） */
  content: string
  /** 指令文件绝对路径，便于用户核对来源 */
  path: string
  /** 目录型技能的资源基准目录；扁平 .md 技能没有 */
  baseDir?: string
  source: SkillSource
}

/** 一个待扫描的技能根 */
interface SkillRoot {
  path: string
  source: SkillSource
}

/** frontmatter 的解析结果：只收字符串字段，其余 YAML 一律不解释 */
interface SkillFrontmatter {
  fields: Record<string, string>
  body: string
}

/**
 * 技能根：工作区内优先，用户级兜底。
 * 工作区就是 scoder 打开的项目根，不需要再向上找 .git；
 * 没有打开项目时（设置页里查看技能）只扫用户级根。
 * @param cwd 工作区根目录；null 表示当前没有项目
 * @param home 用户主目录（用户级技能的基准）；冒烟测试据此注入临时目录
 */
export function skillRoots(cwd: string | null, home: string = homedir()): SkillRoot[] {
  return [
    ...(cwd === null ? [] : [{ path: join(cwd, '.scoder', 'skills'), source: 'project' as const }]),
    { path: join(home, '.scoder', 'skills'), source: 'user' }
  ]
}

/**
 * 一条发现结果：设置页要按来源分标签，因此把被同名技能压住的那份也带出来。
 * 默认的发现口径（{@link discoverSkills}）只保留优先的那份；
 * 设置页用这份完整清单显示「全部 / 用户级 / 项目级」，并标出被覆盖的条目。
 */
export interface SkillListEntry {
  record: SkillRecord
  /** 同名技能在更优先的根里也存在：这条不会进入系统提示，skill 工具也加载不到 */
  shadowed: boolean
}

/**
 * 发现当前工作区与用户级的全部技能（含被同名项目技能覆盖的用户级条目）。
 * 同名技能按根的顺序先到先得：项目内的定义压过用户级定义（并留一条警告）。
 * @param cwd 工作区根目录；null 表示当前没有项目
 * @param home 用户主目录（用户级技能的基准）
 * @returns 按名字排序、同名的优先那份在前
 */
export async function discoverSkillEntries(
  cwd: string | null,
  home: string = homedir()
): Promise<SkillListEntry[]> {
  const found = new Map<string, SkillRecord>()
  const entries: SkillListEntry[] = []
  for (const root of skillRoots(cwd, home)) {
    for (const record of await scanRoot(root)) {
      const existing = found.get(record.name)
      if (existing !== undefined) {
        console.warn(`技能重名，已忽略低优先级的一份：${record.path}（保留 ${existing.path}）`)
        entries.push({ record, shadowed: true })
        continue
      }
      found.set(record.name, record)
      entries.push({ record, shadowed: false })
    }
  }
  return entries.sort(
    (left, right) =>
      left.record.name.localeCompare(right.record.name) ||
      Number(left.shadowed) - Number(right.shadowed)
  )
}

/**
 * 发现当前工作区可用的技能。
 * 同名技能按根的顺序先到先得：项目内的定义压过用户级定义（并留一条警告）。
 * 这里只做发现，不管启用/禁用：禁用名单是用户偏好（见 db/skill-settings.ts），
 * 由调用方用 {@link selectEnabledSkills} 过滤——设置页要能看到被禁用的条目。
 * @param cwd 工作区根目录；null 表示当前没有项目
 * @param home 用户主目录（用户级技能的基准）
 * @returns 按名字排序的技能清单；两个根都不存在时返回空数组
 */
export async function discoverSkills(
  cwd: string | null,
  home: string = homedir()
): Promise<SkillRecord[]> {
  const entries = await discoverSkillEntries(cwd, home)
  return entries.filter((entry) => !entry.shadowed).map((entry) => entry.record)
}

/**
 * 按用户的禁用名单过滤技能：名单里的名字不进系统提示，也加载不到。
 * 名单里多出来的名字（技能已删除）自然不产生影响。
 * @param skills 已发现的技能
 * @param disabled 被禁用的技能名
 */
export function selectEnabledSkills(
  skills: readonly SkillRecord[],
  disabled: Iterable<string>
): SkillRecord[] {
  const off = new Set(disabled)
  return skills.filter((skill) => !off.has(skill.name))
}

/** 扫描一个根下的直接子项：目录包与扁平 .md，不递归 */
async function scanRoot(root: SkillRoot): Promise<SkillRecord[]> {
  let names: string[]
  try {
    names = await readdir(root.path)
  } catch {
    // 没有这个目录是常态：用户没建技能时不该刷日志
    return []
  }
  const records: SkillRecord[] = []
  for (const name of names.sort((left, right) => left.localeCompare(right))) {
    // 隐藏项不当作技能：给 .gitignore、编辑器临时目录留出位置
    if (name.startsWith('.')) continue
    const record = await readEntry(root, name)
    if (record !== undefined) records.push(record)
  }
  return records
}

/** 读取根下的一个子项：目录按 <名字>/SKILL.md 解释，文件按 <名字>.md 解释 */
async function readEntry(root: SkillRoot, entryName: string): Promise<SkillRecord | undefined> {
  const entryPath = join(root.path, entryName)
  const info = await statOf(entryPath)
  if (info === undefined) return undefined
  if (info.isDirectory()) {
    const file = join(entryPath, BUNDLE_ENTRY)
    const fileInfo = await statOf(file)
    if (fileInfo?.isFile() !== true) return undefined
    return await readSkillFile(file, root.source, entryName, entryPath)
  }
  if (!info.isFile() || !entryName.toLowerCase().endsWith('.md')) return undefined
  return await readSkillFile(entryPath, root.source, entryName.slice(0, -'.md'.length), undefined)
}

/**
 * 读取并校验一个技能文件。
 * @param file 指令文件绝对路径
 * @param source 技能来源
 * @param fallbackName frontmatter 没写 name 时用的名字（目录名或去掉 .md 的文件名）
 * @param baseDir 目录型技能的资源基准目录
 */
async function readSkillFile(
  file: string,
  source: SkillSource,
  fallbackName: string,
  baseDir: string | undefined
): Promise<SkillRecord | undefined> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    console.warn(`技能文件读取失败，已跳过：${file}`, error)
    return undefined
  }
  const parsed = parseSkillMarkdown(raw)
  if (parsed === undefined) {
    console.warn(`技能文件没有可用的 frontmatter，已跳过：${file}`)
    return undefined
  }
  const name = parsed.fields.name ?? fallbackName
  if (!isSkillName(name)) {
    console.warn(`技能名不合法（要求小写字母、数字与连字符），已跳过：${file} → ${name}`)
    return undefined
  }
  const description = normalizeLine(parsed.fields.description ?? '')
  if (description.length === 0) {
    console.warn(`技能缺少 description，已跳过：${file}`)
    return undefined
  }
  const whenToUse = normalizeLine(parsed.fields.whenToUse ?? '')
  return {
    name,
    description,
    ...(whenToUse.length > 0 ? { whenToUse } : {}),
    content: capBody(parsed.body, file),
    path: file,
    ...(baseDir !== undefined ? { baseDir } : {}),
    source
  }
}

/**
 * 解析技能文件：首行 `---` 起、`---` 行止的 frontmatter 加正文。
 * 只支持真正会用到的子集：`key: value`、引号包裹的值、`|` / `>` 块标量；
 * 其它 YAML 语法（嵌套映射、列表、锚点）不解释，对应的键按缺失处理。
 * @param raw 文件原文
 * @returns 字段表与正文；没有 frontmatter 或没有收尾的 `---` 时返回 undefined
 */
export function parseSkillMarkdown(raw: string): SkillFrontmatter | undefined {
  const lines = raw.split('\n').map((line) => line.replace(/\r$/, ''))
  if (lines[0]?.trim() !== '---') return undefined
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end < 0) return undefined

  const fields: Record<string, string> = {}
  let key: string | undefined
  /** plain：单行或跨行的普通值；literal（|）：保留换行；folded（>）：换行折成空格 */
  let style: 'plain' | 'literal' | 'folded' = 'plain'
  let collected: string[] = []

  /** 收下当前键积累的值；空值视为没写 */
  const commit = (): void => {
    if (key === undefined) return
    const text = collected.join(style === 'literal' ? '\n' : ' ')
    const value = text.trim()
    if (value.length > 0) fields[key] = style === 'plain' ? unquote(value) : value
  }

  for (let index = 1; index < end; index += 1) {
    const line = lines[index]
    if (line.trim().length === 0) {
      // 块标量里的空行有意义；普通值里的空行只是分隔
      if (key !== undefined && style !== 'plain') collected.push('')
      continue
    }
    if (/^\s/.test(line)) {
      // 缩进行是当前键的续行（块标量或跨行普通值）
      if (key !== undefined) collected.push(line.replace(/^\s+/, ''))
      continue
    }
    if (line.startsWith('#')) continue
    const separator = line.indexOf(':')
    if (separator <= 0) continue
    commit()
    key = line.slice(0, separator).trim()
    const inline = line.slice(separator + 1).trim()
    collected = []
    // 块标量可以带 chomping 指示符（`>-` / `|+` 等）：它只影响结尾换行，
    // 解释方式不变；不认的话整串 `>-` 会被当成正文开头。
    const block = /^([|>])[+-]?$/.exec(inline)
    style = block === null ? 'plain' : block[1] === '|' ? 'literal' : 'folded'
    if (style === 'plain' && inline.length > 0) collected.push(inline)
  }
  commit()
  return {
    fields,
    body: lines
      .slice(end + 1)
      .join('\n')
      .trim()
  }
}

/** 去掉普通值外层成对的引号；技能里偶尔会写 name: "my-skill" */
function unquote(value: string): string {
  const first = value[0]
  const last = value[value.length - 1]
  if (value.length >= 2 && (first === '"' || first === "'") && last === first) {
    return value.slice(1, -1)
  }
  return value
}

/** 摘要类字段压成一行：换行与多余空白都换成单个空格 */
function normalizeLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** 正文超限时截断，并留一句明确的说明（截断比整条丢弃更有用） */
function capBody(body: string, file: string): string {
  if (body.length <= MAX_BODY_CHARS) return body
  console.warn(`技能正文超过 ${MAX_BODY_CHARS} 字符，已截断：${file}`)
  return `${body.slice(0, MAX_BODY_CHARS)}\n\n（技能正文超过 ${MAX_BODY_CHARS} 字符，已截断）`
}

/** stat 的静默版本：不存在或不可读都当作没有这个子项 */
async function statOf(path: string): Promise<Awaited<ReturnType<typeof stat>> | undefined> {
  try {
    return await stat(path)
  } catch {
    return undefined
  }
}
