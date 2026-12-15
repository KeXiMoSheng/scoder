/**
 * 读取 ZIP 压缩包的公共实现：只用 Node 自带的 zlib 解析中央目录，不引入额外依赖。
 *
 * 主题扩展包（.vsix）与技能包都走这里：两端都只需要「列出条目 + 按条目解压」，
 * 差别只在体积上限与业务校验，因此上限由调用方传入。
 * 仅支持 store / deflate 两种压缩方式（实际的 VSIX 与技能包只会出现这两种），不支持加密与 ZIP64。
 */

import { inflateRawSync } from 'zlib'

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50
const LOCAL_HEADER_SIGNATURE = 0x04034b50
const ZIP64_SENTINEL = 0xffffffff

/** 中央目录里的一条记录（字段含义见 ZIP 规范） */
export interface ZipEntry {
  name: string
  flags: number
  method: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

/** 已解析的压缩包：原始字节 + 按条目名索引的中央目录 */
export interface ZipArchive {
  buffer: Buffer
  entries: Map<string, ZipEntry>
}

/** ZIP 本地文件头（PK\x03\x04）：扩展名不靠谱时也能识别 */
export function looksLikeZip(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.readUInt32LE(0) === LOCAL_HEADER_SIGNATURE
}

/**
 * 解析压缩包的中央目录。
 * @param buffer 压缩包字节
 * @param maxUncompressedBytes 全部条目解压后的体积上限（防压缩炸弹）
 * @throws 不是合法 ZIP、用了 ZIP64、中央目录损坏或解压体积超限
 */
export function readZipArchive(buffer: Buffer, maxUncompressedBytes: number): ZipArchive {
  if (buffer.length < 22) {
    throw new Error('压缩包内容不完整')
  }
  const eocd = findEndOfCentralDirectory(buffer)
  const totalEntries = buffer.readUInt16LE(eocd + 10)
  const centralSize = buffer.readUInt32LE(eocd + 12)
  const centralOffset = buffer.readUInt32LE(eocd + 16)
  if (centralOffset === ZIP64_SENTINEL || centralSize === ZIP64_SENTINEL) {
    throw new Error('暂不支持 ZIP64 格式的压缩包')
  }
  if (centralOffset + centralSize > buffer.length) {
    throw new Error('压缩包中央目录损坏')
  }

  const entries = new Map<string, ZipEntry>()
  let offset = centralOffset
  let totalUncompressed = 0
  for (let index = 0; index < totalEntries; index += 1) {
    if (
      offset + 46 > buffer.length ||
      buffer.readUInt32LE(offset) !== CENTRAL_DIRECTORY_SIGNATURE
    ) {
      throw new Error('压缩包中央目录损坏')
    }
    const flags = buffer.readUInt16LE(offset + 8)
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const uncompressedSize = buffer.readUInt32LE(offset + 24)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localHeaderOffset = buffer.readUInt32LE(offset + 42)
    const nameStart = offset + 46
    const nameEnd = nameStart + nameLength
    if (nameEnd > buffer.length) {
      throw new Error('压缩包中央目录损坏')
    }
    const name = buffer.toString('utf8', nameStart, nameEnd)
    entries.set(name, { name, flags, method, compressedSize, uncompressedSize, localHeaderOffset })
    totalUncompressed += uncompressedSize
    offset = nameEnd + extraLength + commentLength
  }
  if (totalUncompressed > maxUncompressedBytes) {
    throw new Error(`压缩包解压后体积超过上限（${formatBytes(maxUncompressedBytes)}），已停止读取`)
  }
  return { buffer, entries }
}

/** 倒序查找 EOCD（ZIP 注释最长 65535 字节） */
function findEndOfCentralDirectory(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 22 - 0xffff)
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      return offset
    }
  }
  throw new Error('不是有效的 ZIP 文件（未找到中央目录）')
}

/**
 * 读取单个条目并按需解压。
 * @param archive 已解析的压缩包
 * @param entry 目标条目
 * @param maxOutputLength 单条目解压后的上限，防止压缩炸弹
 * @throws 条目加密、损坏、压缩方式不支持或超过上限
 */
export function readZipEntry(
  archive: ZipArchive,
  entry: ZipEntry,
  maxOutputLength: number
): Buffer {
  if ((entry.flags & 0x1) !== 0) {
    throw new Error('不支持加密的压缩包条目')
  }
  const local = entry.localHeaderOffset
  if (
    local + 30 > archive.buffer.length ||
    archive.buffer.readUInt32LE(local) !== LOCAL_HEADER_SIGNATURE
  ) {
    throw new Error(`压缩包条目损坏：${entry.name}`)
  }
  const nameLength = archive.buffer.readUInt16LE(local + 26)
  const extraLength = archive.buffer.readUInt16LE(local + 28)
  const dataStart = local + 30 + nameLength + extraLength
  const dataEnd = dataStart + entry.compressedSize
  if (dataEnd > archive.buffer.length) {
    throw new Error(`压缩包条目损坏：${entry.name}`)
  }
  if (entry.uncompressedSize > maxOutputLength) {
    throw new Error(`压缩包条目体积超过上限（${formatBytes(maxOutputLength)}）：${entry.name}`)
  }
  const data = archive.buffer.subarray(dataStart, dataEnd)
  if (entry.method === 0) {
    if (data.length > maxOutputLength) {
      throw new Error(`压缩包条目体积超过上限（${formatBytes(maxOutputLength)}）：${entry.name}`)
    }
    return data
  }
  if (entry.method === 8) {
    return inflateRawSync(data, { maxOutputLength })
  }
  throw new Error(`不支持的压缩方式（${entry.method}）：${entry.name}`)
}

/** 读取条目文本（按 UTF-8 解码；主题文件与 SKILL.md 都是 UTF-8） */
export function readZipEntryText(
  archive: ZipArchive,
  entry: ZipEntry,
  maxOutputLength: number
): string {
  return readZipEntry(archive, entry, maxOutputLength).toString('utf8')
}

/** 把字节上限写成日志/报错里好读的单位：MB 保留一位小数，下方退回 KB */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}
