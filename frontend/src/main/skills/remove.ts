/**
 * 删除技能：把设置页选中那一条在磁盘上的文件删掉。
 *
 * 删除是不可恢复操作，因此这里不认渲染进程传来的路径：
 * 只按「名字 + 来源」重新发现一遍，拿到磁盘上真实的那份再删；
 * 并且只允许删技能根目录的直接子项（目录型的技能目录或扁平 `.md` 文件）。
 */
import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, relative } from 'node:path'
import { discoverSkillEntries, skillRoots } from '../ai/skills/discover'
import type { SkillSource } from '../../shared/skills/types'

/** 待删除技能在磁盘上的位置 */
export interface SkillLocation {
  /** 目录型技能是技能目录，扁平技能是指令文件本身 */
  path: string
  /** true 表示要连同整个目录一起删 */
  bundle: boolean
}

/**
 * 定位一个技能在磁盘上的真实文件。
 * @param cwd 工作区根目录；null 表示没有项目
 * @param target 技能名与来源（项目 / 用户级）
 * @param home 用户主目录；冒烟测试据此注入临时目录
 * @returns 要删除的路径与形态
 * @throws 没有这个来源的技能根、找不到该技能，或发现结果指向技能根之外
 */
export async function locateSkillFiles(
  cwd: string | null,
  target: { name: string; source: SkillSource },
  home: string = homedir()
): Promise<SkillLocation> {
  const root = skillRoots(cwd, home).find((candidate) => candidate.source === target.source)
  if (root === undefined) {
    throw new Error('当前没有打开项目，项目级技能不存在')
  }
  const entries = await discoverSkillEntries(cwd, home)
  const entry = entries.find(
    (candidate) =>
      candidate.record.name === target.name && candidate.record.source === target.source
  )
  if (entry === undefined) {
    throw new Error(`没有找到技能：${target.name}`)
  }
  const bundle = entry.record.baseDir !== undefined
  const path = bundle ? (entry.record.baseDir as string) : entry.record.path
  assertDirectChild(root.path, path)
  return { path, bundle }
}

/**
 * 删除一个技能：目录型整体删除，扁平技能只删那一个 `.md`。
 * @returns 实际删掉的路径与形态
 * @throws 定位失败或文件不存在（force: false，避免把「已经删了」说成删除成功）
 */
export async function removeSkillFiles(
  cwd: string | null,
  target: { name: string; source: SkillSource },
  home: string = homedir()
): Promise<SkillLocation> {
  const location = await locateSkillFiles(cwd, target, home)
  await rm(location.path, { recursive: location.bundle, force: false })
  return location
}

/** 只允许技能根的直接子项：`..`、绝对路径或更深一层的路径一律拒绝 */
function assertDirectChild(root: string, path: string): void {
  const rest = relative(root, path)
  if (rest.length === 0 || rest.startsWith('..') || isAbsolute(rest) || basename(rest) !== rest) {
    throw new Error(`拒绝删除技能根之外的文件：${path}`)
  }
}
