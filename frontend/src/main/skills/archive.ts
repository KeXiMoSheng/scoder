/**
 * 技能包导入：把用户选的 ZIP 拆成一个个技能目录，装进工作区或用户级的技能根。
 *
 * 一个技能包里可以有一个技能，也可以有多个（每个技能是含 SKILL.md 的目录）：
 * - 整包只在根上有 SKILL.md：整包就是一个技能，资源文件照原样保留；
 * - 若干子目录各自带 SKILL.md：每个目录是一个技能，目录名（或 frontmatter 的 name）即技能名。
 *
 * 这里不弹窗、不碰 Electron：解析与落盘都是纯函数 + fs，
 * 便于用脚本单独验证边界情况（越界路径、体积上限、重名、覆盖）。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isSkillName, parseSkillMarkdown } from '../ai/skills/discover'
import { readZipArchive, readZipEntry, readZipEntryText, type ZipArchive } from '../archive/zip'
import type { ZipEntry } from '../archive/zip'

/** 技能包导入的体积与数量上限：技能是文本，超出这个量级几乎一定是选错了文件 */
export const SKILL_IMPORT_LIMITS = {
  /** 压缩包文件本身的上限 */
  maxArchiveBytes: 50 * 1024 * 1024,
  /** 解压后全部条目体积上限（防压缩炸弹） */
  maxUncompressedBytes: 100 * 1024 * 1024,
  /** 单个技能包内的文件数量上限 */
  maxFiles: 500,
  /**
   * 单个文件解压后的上限。
   * 技能里常带演示图 / 截图（示例技能就有 5.5 MB 的 hero.gif），因此按 read_image 的
   * 20 MB 源文件上限对齐，而不是按文本文件的量级压到几 MB。
   */
  maxFileBytes: 20 * 1024 * 1024
} as const

/** 技能入口文件名：与 discover.ts 保持一致 */
const BUNDLE_ENTRY = 'SKILL.md'

/** 一个待落盘的技能：名字、摘要与相对技能目录的文件内容 */
export interface SkillBundle {
  /** 技能名（frontmatter 的 name 优先，缺省取目录名 / 压缩包名并规范化） */
  name: string
  /** 一句话摘要：确认框里据此让用户核对要装的是哪些技能 */
  description: string
  /** 相对技能目录的路径（已规范化，`/` 分隔）→ 文件内容 */
  files: Map<string, Buffer>
}

/** 一次落盘的结果：新建与覆盖分开报，界面据此给出准确提示 */
export interface SkillInstallOutcome {
  /** 新建的技能名 */
  imported: string[]
  /** 覆盖了同名已有技能的技能名 */
  replaced: string[]
}

/**
 * 解析技能包。
 * @param buffer 压缩包字节
 * @param fallbackName 包内只有根级 SKILL.md 且没写 name 时用的名字（通常是压缩包文件名）
 * @param limits 体积与数量上限；测试可以传入更小的值
 * @returns 按技能名去重后的技能清单（顺序与包内目录一致）
 * @throws 压缩包损坏、没有 SKILL.md、技能名不合法、缺 description、路径越界或超过上限
 */
export function readSkillBundles(
  buffer: Buffer,
  fallbackName: string,
  limits: typeof SKILL_IMPORT_LIMITS = SKILL_IMPORT_LIMITS
): SkillBundle[] {
  const archive = readZipArchive(buffer, limits.maxUncompressedBytes)
  const entries = collectEntries(archive)
  if (entries.size === 0) {
    throw new Error('压缩包里没有可用的文件')
  }
  if (entries.size > limits.maxFiles) {
    throw new Error(`压缩包内文件过多（超过 ${limits.maxFiles} 个）`)
  }

  // 根上有 SKILL.md 时整包按一个技能解释：这是「单技能资源包」的常见形态
  const dirs = entries.has(BUNDLE_ENTRY)
    ? ['']
    : [
        ...new Set(
          [...entries.keys()]
            .filter((path) => path.endsWith(`/${BUNDLE_ENTRY}`))
            .map((path) => path.slice(0, -BUNDLE_ENTRY.length - 1))
        )
      ].sort((left, right) => left.localeCompare(right))
  if (dirs.length === 0) {
    throw new Error(`压缩包里没有 ${BUNDLE_ENTRY}：技能包需要每个技能目录里放一份指令文件`)
  }

  const bundles: SkillBundle[] = []
  const names = new Set<string>()
  for (const dir of dirs) {
    const bundle = readBundle(archive, entries, dir, fallbackName, limits)
    if (names.has(bundle.name)) {
      throw new Error(`压缩包里有两个同名技能：${bundle.name}`)
    }
    names.add(bundle.name)
    bundles.push(bundle)
  }
  return bundles
}

/**
 * 把技能包装进技能根目录：每个技能写到 `<root>/<名字>/`，同名技能整体覆盖。
 * 先写进同目录下的临时子目录再换入，中途失败不会留下半个技能。
 * @param bundles 已解析的技能
 * @param root 技能根目录（工作区的 .scoder/skills 或用户级同名目录）
 * @returns 新建与覆盖的技能名
 */
export async function installSkillBundles(
  bundles: readonly SkillBundle[],
  root: string
): Promise<SkillInstallOutcome> {
  await mkdir(root, { recursive: true })
  const imported: string[] = []
  const replaced: string[] = []
  for (const bundle of bundles) {
    const dest = join(root, bundle.name)
    const existed = (await statOf(dest)) !== undefined
    // 临时目录以点开头：discover.ts 不把隐藏项当技能，导入过程中也不会被扫到
    const staging = join(root, `.import-${bundle.name}-${randomUUID()}`)
    await mkdir(staging, { recursive: true })
    try {
      for (const [path, data] of bundle.files) {
        const file = join(staging, ...path.split('/'))
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, data)
      }
      await rm(dest, { recursive: true, force: true })
      await rename(staging, dest)
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    if (existed) replaced.push(bundle.name)
    else imported.push(bundle.name)
  }
  return { imported, replaced }
}

/** 读出一个技能目录：入口文件的 frontmatter + 目录下全部文件 */
function readBundle(
  archive: ZipArchive,
  entries: ReadonlyMap<string, ZipEntry>,
  dir: string,
  fallbackName: string,
  limits: typeof SKILL_IMPORT_LIMITS
): SkillBundle {
  const entryPath = dir === '' ? BUNDLE_ENTRY : `${dir}/${BUNDLE_ENTRY}`
  const entry = entries.get(entryPath)
  if (entry === undefined) {
    throw new Error(`压缩包里缺少技能入口文件：${entryPath}`)
  }
  const parsed = parseSkillMarkdown(readZipEntryText(archive, entry, limits.maxFileBytes))
  if (parsed === undefined) {
    throw new Error(`技能文件没有可用的 frontmatter：${entryPath}`)
  }
  const description = (parsed.fields.description ?? '').replace(/\s+/g, ' ').trim()
  if (description.length === 0) {
    throw new Error(`技能缺少 description：${entryPath}`)
  }
  const fallback = dir === '' ? fallbackName : dir.slice(dir.lastIndexOf('/') + 1)
  const name = parsed.fields.name ?? fallbackSkillName(fallback)
  if (!isSkillName(name)) {
    throw new Error(`技能名不合法（要求小写字母、数字与连字符）：${entryPath} → ${name}`)
  }

  const files = new Map<string, Buffer>()
  const prefix = dir === '' ? '' : `${dir}/`
  for (const [path, candidate] of entries) {
    if (!path.startsWith(prefix)) continue
    files.set(path.slice(prefix.length), readZipEntry(archive, candidate, limits.maxFileBytes))
  }
  return { name, description, files }
}

/** 条目名规范化：丢掉目录项与 macOS 垃圾，越界路径直接拒绝 */
function collectEntries(archive: ZipArchive): Map<string, ZipEntry> {
  const entries = new Map<string, ZipEntry>()
  for (const entry of archive.entries.values()) {
    const path = normalizeEntryPath(entry.name)
    if (path === null) continue
    if (entries.has(path)) {
      throw new Error(`压缩包里有两个同名文件：${path}`)
    }
    entries.set(path, entry)
  }
  // 同一个路径既当文件又当目录（`a` 与 `a/b`）在磁盘上无法共存：
  // 在这里就给一句能看懂的报错，而不是等落盘时抛 EEXIST
  for (const path of entries.keys()) {
    const segments = path.split('/')
    for (let index = 1; index < segments.length; index += 1) {
      const ancestor = segments.slice(0, index).join('/')
      if (entries.has(ancestor)) {
        throw new Error(`压缩包内路径冲突：${ancestor} 既是文件又是目录`)
      }
    }
  }
  return entries
}

/**
 * 规范化一个 ZIP 条目名。
 * @param raw 中央目录里的原始名字
 * @returns 用于落盘的相对路径；目录项与 macOS 打包垃圾返回 null
 * @throws 路径越界（`..`）、含盘符/替代数据流（`:`）或含 NUL
 */
function normalizeEntryPath(raw: string): string | null {
  // 目录项以 / 结尾：它既不是文件、也不是技能资源，必须丢掉。
  // 若不丢，落盘时会先被写成同名的零字节文件，随后写它下面的文件就 EEXIST。
  const path = raw.replace(/\\/g, '/')
  if (path.endsWith('/')) {
    return null
  }
  // 个别 Windows 工具会写反斜杠，统一成正斜杠后逐段校验
  const segments = path.split('/')
  const kept: string[] = []
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      throw new Error(`压缩包内路径越界：${raw}`)
    }
    if (segment.includes(':') || segment.includes('\0')) {
      throw new Error(`压缩包内路径非法：${raw}`)
    }
    // 打包工具与 macOS 附带的垃圾文件不当作技能资源
    if (segment === '__MACOSX' || segment === '.DS_Store' || segment.startsWith('._')) {
      return null
    }
    kept.push(segment)
  }
  return kept.length === 0 ? null : kept.join('/')
}

/** 名字兜底：压缩包名 / 目录名规范成技能名文法 */
function fallbackSkillName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned : 'skill'
}

/** stat 的静默版本：不存在时返回 undefined */
async function statOf(path: string): Promise<Awaited<ReturnType<typeof stat>> | undefined> {
  try {
    return await stat(path)
  } catch {
    return undefined
  }
}
