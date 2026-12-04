/**
 * 文件相关的设置：设置页可调，主进程读取目录与打开文件时使用。
 * 默认值同时给主进程兜底与渲染进程表单初值，避免两处维护两套数字。
 */

/** 设置页可调的文件设置 */
export interface FileSettings {
  /** 编辑器打开普通文本文件的体积上限（MB）；超过则先提示 */
  maxEditorFileMegabytes: number
  /**
   * 文件树里不显示的条目名，英文逗号分隔。名字精确匹配、区分大小写，不支持通配符与路径；
   * 同时作用于文件与目录。空串表示任何条目都显示。
   */
  hiddenEntries: string
}

/** 默认值：文件大小上限与接入设置前一致，不显示的条目取版本库元数据与 macOS 目录垃圾 */
export const DEFAULT_FILE_SETTINGS: FileSettings = {
  maxEditorFileMegabytes: 1024,
  hiddenEntries: '.git,.svn,.hg,CVS,.DS_Store'
}

/** 表单允许的取值范围：只设下限，上限不设（按需配置，实际受进程内存约束） */
export const FILE_SETTINGS_LIMITS = {
  maxEditorFileMegabytes: { min: 1 }
} as const

/** 设置读写通道：数据落在主进程 SQLite 的 app_settings 表 */
export const FILE_SETTINGS_CHANNELS = {
  get: 'fileSettings:get',
  save: 'fileSettings:save'
} as const

/**
 * 解析「不显示的条目」设置：英文逗号分隔，去掉两侧空白与空项，按首次出现的顺序去重。
 * @param value 设置里的原始文本
 * @returns 条目名列表
 */
export function parseHiddenEntries(value: string): string[] {
  const seen = new Set<string>()
  const names: string[] = []
  for (const raw of value.split(',')) {
    const name = raw.trim()
    if (name === '' || seen.has(name)) {
      continue
    }
    seen.add(name)
    names.push(name)
  }
  return names
}

/**
 * 归一化「不显示的条目」设置：与 {@link parseHiddenEntries} 同一套解析，再用英文逗号拼回。
 * @param value 用户输入的原始文本
 * @returns 落库与回填输入框用的文本
 */
export function normalizeHiddenEntries(value: string): string {
  return parseHiddenEntries(value).join(',')
}

/** MB → 字节：主进程按字节做体积判断，界面只展示 MB */
export function megabytesToBytes(megabytes: number): number {
  return megabytes * 1024 * 1024
}

/**
 * V8 单字符串最大长度（0x1fffffe8），一次性 getValue/toString 越过它必然抛
 * ERR_STRING_TOO_LONG。编辑器载入已改为流式增量灌入、不受此限；
 * 保存时用它作为切换「一次性写入 / snapshot 流式写入」的阈值。
 */
export const MAX_EDITOR_TEXT_BYTES = 0x1fffffe8
