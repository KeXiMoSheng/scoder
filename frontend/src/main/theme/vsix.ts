/**
 * 读取 .vsix 主题扩展包。
 *
 * .vsix 就是一个 ZIP：扩展清单在 extension/package.json 的 contributes.themes 里，
 * 主题文件则由 path 指向扩展目录内的 JSON/JSONC。
 * ZIP 解析与技能包导入共用 main/archive/zip.ts 的实现；
 * 仅支持 store / deflate 两种压缩方式（VSIX 实际只会出现这两种），不支持加密。
 */
import { posix } from 'path'
import { THEME_IMPORT_LIMITS } from '../../shared/theme/types'
import { parseThemeJsonc, type ThemeSource } from '../../shared/theme/convert'
import { looksLikeZip, readZipArchive, readZipEntryText, type ZipArchive } from '../archive/zip'

const MANIFEST_MAX_BYTES = 5 * 1024 * 1024

// 扩展名不靠谱时也能识别 ZIP：与技能包导入共用同一份判断
export { looksLikeZip }

/** 扩展清单里声明的一套主题 */
export interface VsixThemeRef {
  label: string
  /** 扩展包内的规范化路径（ZIP 条目名） */
  key: string
  uiTheme?: string
}

/** 打开后的扩展包：主题清单 + 供 include 链读取包内文件的来源 */
export interface VsixThemePackage {
  refs: VsixThemeRef[]
  source: ThemeSource
}

/**
 * 解析 .vsix：读出扩展清单，返回其中声明的全部主题。
 * @throws 包结构损坏、没有清单、或清单未声明主题
 */
export function openVsixThemePackage(buffer: Buffer): VsixThemePackage {
  const archive = readZipArchive(buffer, THEME_IMPORT_LIMITS.maxUncompressedBytes)
  const manifestKey = findManifestKey(archive)
  if (!manifestKey) {
    throw new Error('扩展包内找不到 package.json，无法识别主题')
  }
  const manifestEntry = archive.entries.get(manifestKey)
  if (!manifestEntry) {
    throw new Error('扩展包内找不到 package.json，无法识别主题')
  }
  const manifestText = readZipEntryText(archive, manifestEntry, MANIFEST_MAX_BYTES)
  const manifest = parseThemeJsonc(manifestText)
  const refs = readThemeRefs(manifest, manifestKey)
  if (refs.length === 0) {
    throw new Error('扩展包未声明任何 VS Code 主题（contributes.themes）')
  }
  if (refs.length > THEME_IMPORT_LIMITS.maxThemesPerPackage) {
    throw new Error(
      `扩展包声明了 ${refs.length} 套主题，超过单次导入上限 ${THEME_IMPORT_LIMITS.maxThemesPerPackage}`
    )
  }
  return { refs, source: createZipThemeSource(archive) }
}

/** 让 include 能读取包内相对路径：只允许引用已存在的 ZIP 条目 */
function createZipThemeSource(archive: ZipArchive): ThemeSource {
  return {
    resolve: (reference: string, fromKey: string): string => {
      const clean = reference.replace(/\\/g, '/').replace(/^\.\//, '')
      return posix.normalize(posix.join(posix.dirname(fromKey), clean))
    },
    read: (key: string): unknown => {
      const entry = archive.entries.get(key)
      if (!entry) {
        throw new Error(`扩展包内缺少主题文件：${key}`)
      }
      const text = readZipEntryText(archive, entry, THEME_IMPORT_LIMITS.maxThemeFileBytes)
      return parseThemeJsonc(text)
    }
  }
}

/** 清单 contributes.themes 的宽松读取：缺 label 时用文件名兜底 */
function readThemeRefs(manifest: unknown, manifestKey: string): VsixThemeRef[] {
  const record = asRecord(manifest)
  const contributes = asRecord(record?.contributes)
  const themes = Array.isArray(contributes?.themes) ? contributes.themes : []
  const baseDir = posix.dirname(manifestKey)
  const refs: VsixThemeRef[] = []
  for (const item of themes) {
    const definition = asRecord(item)
    const rawPath = typeof definition?.path === 'string' ? definition.path.trim() : ''
    if (rawPath === '') {
      continue
    }
    const key = posix.normalize(posix.join(baseDir, rawPath.replace(/\\/g, '/')))
    if (key.startsWith('../')) {
      throw new Error(`扩展清单中的主题路径越界：${rawPath}`)
    }
    const declaredLabel = typeof definition?.label === 'string' ? definition.label.trim() : ''
    const uiTheme = typeof definition?.uiTheme === 'string' ? definition.uiTheme : undefined
    refs.push({
      label: declaredLabel || basenameWithoutExtension(key),
      key,
      uiTheme
    })
  }
  return refs
}

/** 优先 extension/package.json；找不到时退回任意浅层 package.json */
function findManifestKey(archive: ZipArchive): string | null {
  if (archive.entries.has('extension/package.json')) {
    return 'extension/package.json'
  }
  const candidates = [...archive.entries.keys()]
    .filter((name) => name.endsWith('/package.json'))
    .sort((left, right) => left.split('/').length - right.split('/').length)
  return candidates[0] ?? null
}

function basenameWithoutExtension(filePath: string): string {
  const base = filePath.slice(filePath.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(0, dot) : base
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  return value as Record<string, unknown>
}
