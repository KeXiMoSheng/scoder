/**
 * 常驻终端的输出清洗与“命令结束”提示符标记。
 *
 * 交互式 shell 不会在命令结束时关闭管道，所以需要一种不打断用户体验的完成信号。
 * scoder agent 的 shell 在启动时注入一段提示符逻辑：每次回到提示符前，
 * 通过 OSC 转义（\x1b]1337;Scoder;<退出码>\x07）输出一个完成标记。
 * OSC 被终端解释器吞掉，用户看不到任何标记文本；主进程在原始输出里解析它。
 *
 * 这样：
 * - 命令前后不需要额外打印任何东西，终端里不会再出现 `__SCODER_TERM_…` 噪音；
 * - 命令结束、交互式程序退出、语法错误回到提示符，都会自然产生标记；
 * - 命令本身按用户输入的样子回显，输出清洗只需要去掉回显。
 *
 * 标记里的退出码来自 shell 的 `$?` / `$LASTEXITCODE`。
 * 本文件不依赖 Electron / node-pty，供主进程与冒烟测试共用。
 */

/** 普通 CSI 转义（颜色、光标移动等） */
// eslint-disable-next-line no-control-regex -- ANSI 转义本来就带控制字符
const CSI_SEQUENCE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
/** OSC 转义（设置标题、超链接、完成标记等），以 BEL 或 ST 结束 */
// eslint-disable-next-line no-control-regex -- OSC 转义同样带控制字符
const OSC_SEQUENCE = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g

/**
 * 去掉 ANSI 转义，只保留可读文本。
 * 交互式 shell 默认带颜色与光标控制，直接回灌给模型全是噪声。
 */
export function stripAnsi(text: string): string {
  return text.replace(OSC_SEQUENCE, '').replace(CSI_SEQUENCE, '')
}

/**
 * 统一终端换行：pty 输出是 \r\n，进度条还会用单独的 \r 回车覆盖。
 * 统一成 \n 后模型才能按行阅读。
 */
export function normalizeOutput(raw: string): string {
  return stripAnsi(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/** 完成标记的前缀：后面跟退出码与 BEL */
const PROMPT_MARKER_PREFIX = '\u001b]1337;Scoder;'

/**
 * bash 的 PROMPT_COMMAND：每次显示提示符前把上一条命令的退出码写成 OSC 标记。
 * 注意这是注入给 bash 的环境变量值，不是终端里输入的命令，因此不会回显。
 */
export function agentPromptCommand(): string {
  return `printf '\\033]1337;Scoder;%s\\007' "$?"`
}

/** 提示符里完成标记的识别结果 */
export interface PromptMarker {
  /** 标记在原始输出里的起始下标 */
  index: number
  /** 上一条命令的退出码 */
  exitCode: number
}

/**
 * 在原始输出里找提示符完成标记。
 * 多块数据可能把标记拆开：调用方把最近一段输出拼成小尾巴再扫描。
 * @param raw 原始输出（可含 \r\n 与 ANSI）
 * @param from 起始扫描位置
 */
export function findPromptMarker(raw: string, from = 0): PromptMarker | null {
  const pattern = new RegExp(`${escapeRegExp(PROMPT_MARKER_PREFIX)}(\\d+)\\u0007`, 'g')
  pattern.lastIndex = from
  const matched = pattern.exec(raw)
  if (!matched) {
    return null
  }
  return {
    index: matched.index,
    exitCode: Number.parseInt(matched[1], 10)
  }
}

/**
 * 把一段命令输出整理成模型可读的文本：
 * 去 ANSI、统一换行、丢掉提示符完成标记之后的内容（新提示符），
 * 再去掉开头被 pty 回显的命令本身。
 * @param raw 本次命令开始以来的原始输出
 * @param command 命令原文（用于去掉回显）
 */
export function cleanCommandOutput(raw: string, command: string): string {
  const marker = findPromptMarker(raw)
  const text = normalizeOutput(marker === null ? raw : raw.slice(0, marker.index))
  return tidy(stripCommandEcho(text, command))
}

/** 增量读取的清洗：没有具体命令可对照，只去转义与行尾空白 */
export function cleanTerminalText(raw: string): string {
  return tidy(normalizeOutput(raw))
}

/**
 * 去掉输出开头 pty 回显的命令本身。
 * 单行命令直接整行去掉；多行命令的回显里会夹着 shell 的续行提示符（> / >>）
 * 与空行，按命令行的顺序逐行消费，全部对上才丢弃，避免误删真正的输出。
 * 命令太长被折行时匹配不到，原样保留。
 */
function stripCommandEcho(text: string, command: string): string {
  const normalized = normalizeOutput(command).replace(/\n+$/, '')
  if (normalized.length === 0) {
    return text
  }
  const commandLines = normalized.split('\n')
  // 回显前可能有上一轮的提示符（极少数竞态），在开头一小段里找命令起点
  const at = text.indexOf(commandLines[0])
  if (at < 0 || at > 256) {
    return text
  }
  const lines = text.slice(at).split('\n')
  let commandIndex = 0
  let lineIndex = 0
  while (lineIndex < lines.length && commandIndex < commandLines.length) {
    const line = lines[lineIndex].replace(/^(?:>|>>) /, '').trimEnd()
    if (line.length === 0) {
      lineIndex += 1
      continue
    }
    if (line === commandLines[commandIndex]) {
      lineIndex += 1
      commandIndex += 1
      continue
    }
    break
  }
  if (commandIndex < commandLines.length) {
    return text.slice(at)
  }
  // 多行命令被包进复合命令时，回显末尾还有一行关闭括号
  while (lineIndex < lines.length) {
    const line = lines[lineIndex].replace(/^(?:>|>>) /, '').trim()
    if (line.length === 0 || line === '}' || line === '};') {
      lineIndex += 1
      continue
    }
    break
  }
  return lines.slice(lineIndex).join('\n')
}

/** 去掉行尾空白与首尾空行；行首缩进可能是输出本身，保留 */
function tidy(text: string): string {
  return text
    .replace(/^\n+/, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n+$/, '')
}

/** 只取末尾一段字符，用于给模型回灌时的长度上限 */
export function tailText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) {
    return { text, truncated: false }
  }
  return { text: text.slice(text.length - max), truncated: true }
}

/**
 * 追加一块输出并保留末尾：长日志只留最后一段。
 * @param current 当前已保留的文本
 * @param chunk 新到的一块
 * @param max 保留上限（字符数）
 */
export function appendCapped(
  current: string,
  chunk: string,
  max: number
): { text: string; truncated: boolean } {
  const next = current + chunk
  if (next.length <= max) {
    return { text: next, truncated: false }
  }
  return { text: next.slice(next.length - max), truncated: true }
}

/** 正则转义：标记前缀里含控制字符，仍然按通用规则处理 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
