import { BrowserWindow, dialog, ipcMain, type OpenDialogOptions } from 'electron'
import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { SKILL_CHANNELS } from '../../shared/skills/events'
import type { SkillImportResult, SkillView } from '../../shared/skills/types'
import { discoverSkillEntries, isSkillName, skillRoots } from '../ai/skills/discover'
import { getDisabledSkills, saveDisabledSkills, setSkillEnabled } from '../db'
import { installSkillBundles, readSkillBundles, SKILL_IMPORT_LIMITS } from './archive'
import { removeSkillFiles } from './remove'

/**
 * 技能通道：设置页看到哪些技能、哪些被停用，以及导入技能包。
 *
 * 发现复用 AI 那一份（ai/skills/discover.ts），所以设置页列出的条目
 * 与模型能加载的条目永远同源；差别只在于这里要显示被停用的那些，
 * 因此过滤发生在投影阶段，而不是 discoverSkills。
 * 导入的解压与落盘在 archive.ts，这里只负责窗口交互与目的地选择。
 */
export function registerSkillHandlers(): void {
  ipcMain.handle(SKILL_CHANNELS.list, (_event, cwd: unknown): Promise<SkillView[]> =>
    listViews(normalizeCwd(cwd))
  )

  ipcMain.handle(
    SKILL_CHANNELS.setEnabled,
    (_event, cwd: unknown, name: string, enabled: boolean): Promise<SkillView[]> => {
      // 落库失败（名字非法 / 库未就绪）直接抛给渲染进程展示，列表保持不变
      setSkillEnabled(name, enabled)
      return listViews(normalizeCwd(cwd))
    }
  )

  // 删除技能：确认框在渲染进程（与「记忆」同一套应用内对话框），这里只删磁盘文件
  ipcMain.handle(
    SKILL_CHANNELS.delete,
    async (_event, cwd: unknown, name: unknown, source: unknown): Promise<SkillView[]> => {
      const project = normalizeCwd(cwd)
      if (typeof name !== 'string' || !isSkillName(name)) {
        throw new Error('技能名无效')
      }
      if (source !== 'project' && source !== 'user') {
        throw new Error('技能来源无效')
      }
      await removeSkillFiles(project, { name, source })
      // 禁用名单里残留的名字顺手清掉：以后再装同名技能不至于一装就是停用状态
      const disabled = getDisabledSkills()
      if (disabled.includes(name)) {
        saveDisabledSkills(disabled.filter((item) => item !== name))
      }
      return listViews(project)
    }
  )

  // 导入技能包：安装位置由设置页的下拉菜单先选好，这里只弹文件选择框、解压落盘并重新发现
  ipcMain.handle(
    SKILL_CHANNELS.importArchive,
    async (event, cwd: unknown, target: unknown): Promise<SkillImportResult> => {
      const project = normalizeCwd(cwd)
      if (target !== 'project' && target !== 'user') {
        throw new Error('安装位置无效')
      }
      if (target === 'project' && project === null) {
        throw new Error('当前没有打开项目，无法导入到项目技能')
      }
      const window = BrowserWindow.fromWebContents(event.sender)
      const file = await pickArchive(window)
      if (file === null) {
        return canceledImport()
      }
      const info = await stat(file)
      if (!info.isFile()) {
        throw new Error('请选择技能压缩包文件')
      }
      if (info.size > SKILL_IMPORT_LIMITS.maxArchiveBytes) {
        throw new Error(
          `技能包超过 ${Math.round(SKILL_IMPORT_LIMITS.maxArchiveBytes / 1024 / 1024)} MB，已拒绝导入`
        )
      }
      // 先解析再落盘：包里的技能名与摘要先校验一遍，坏包在这里就退回
      const bundles = readSkillBundles(await readFile(file), basename(file))
      const root = skillRoots(project).find((candidate) => candidate.source === target)
      if (root === undefined) {
        throw new Error('当前没有打开项目，无法导入到项目技能')
      }
      const outcome = await installSkillBundles(bundles, root.path)
      return {
        canceled: false,
        target,
        imported: outcome.imported,
        replaced: outcome.replaced,
        skills: await listViews(project)
      }
    }
  )
}

/** 取消时的空结果：与成功结果同形，渲染进程只判一个字段 */
function canceledImport(): SkillImportResult {
  return { canceled: true, target: null, imported: [], replaced: [], skills: [] }
}

/** 选压缩包：只收 .zip，扩展名不对时仍允许「所有文件」兜底（内部会再校验） */
async function pickArchive(window: BrowserWindow | null): Promise<string | null> {
  const options: OpenDialogOptions = {
    title: '导入技能包',
    buttonLabel: '导入',
    properties: ['openFile'],
    filters: [
      { name: '技能压缩包', extensions: ['zip'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  }
  const selected = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options)
  const file = selected.filePaths[0]
  return selected.canceled || file === undefined ? null : file
}

/** 发现 + 启用状态投影；顺序沿用发现结果的按名字排序 */
async function listViews(cwd: string | null): Promise<SkillView[]> {
  const disabled = new Set(getDisabledSkills())
  // 按来源完整列：被项目内同名技能压住的用户级条目也要能看到（shadowed）
  const entries = await discoverSkillEntries(cwd)
  return entries.map(({ record, shadowed }) => ({
    name: record.name,
    description: record.description,
    ...(record.whenToUse !== undefined ? { whenToUse: record.whenToUse } : {}),
    path: record.path,
    source: record.source,
    enabled: !disabled.has(record.name),
    ...(shadowed ? { shadowed: true } : {})
  }))
}

/** 渲染进程没打开项目时传 null；其它非法值当作“没有工作区”，只列用户级技能 */
function normalizeCwd(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}
