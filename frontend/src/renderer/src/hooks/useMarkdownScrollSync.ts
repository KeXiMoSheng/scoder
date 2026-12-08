import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { monaco } from '../lib/monaco'

/**
 * Markdown 分栏预览的滚动同步。
 *
 * 两侧不是按「滚动比例」对齐：预览正文里的块元素带着 markdown-it 的源码行号
 * （lib/markdown.ts 写入的 data-md-source-line），这里按「源码行」做双向换算，
 * 图片、代码块、长表格把某一侧撑高时也不会越滚越偏。
 */

/** 滚动锚点：预览里的元素从源码第 line 行开始，纵向位置为 top（相对正文起点，px） */
interface ScrollAnchor {
  line: number
  top: number
}

interface MarkdownScrollSyncOptions {
  /** Monaco 编辑器实例：编辑器只创建一次，切到分栏时已经就绪 */
  editor: RefObject<monaco.editor.IStandaloneCodeEditor | null>
  /** 预览的滚动容器（MarkdownPreview 根节点） */
  preview: RefObject<HTMLDivElement | null>
  /** 是否同步：只有分栏、两侧同时可见时才开启 */
  enabled: boolean
  /** 预览内容版本：击键或切换文件后重新对齐，同时让锚点缓存失效 */
  revision: string
}

/** 锚点缓存：布局签名变化（内容、宽度、总高度）后重新测量 */
interface AnchorCache {
  revision: string
  width: number
  height: number
  anchors: ScrollAnchor[]
}

/** 程序滚动后的一小段时间里忽略另一侧的回声事件，避免两侧来回推动 */
const ECHO_WINDOW_MS = 100
/** 位置误差阈值（px）：小于它就不必再写滚动位置 */
const EPSILON = 0.5

/** 测量预览里的源码行锚点：块元素位置换算成相对正文起点的纵向偏移 */
function measureAnchors(container: HTMLElement): ScrollAnchor[] {
  // 容器的视口坐标 + 当前滚动量 = 正文起点的视口坐标，与当前滚动位置无关
  const origin = container.getBoundingClientRect().top - container.scrollTop
  const anchors: ScrollAnchor[] = []
  for (const element of container.querySelectorAll<HTMLElement>('[data-md-source-line]')) {
    const parsed = Number.parseInt(element.dataset.mdSourceLine ?? '', 10)
    if (!Number.isInteger(parsed) || parsed < 1) {
      continue
    }
    const rect = element.getBoundingClientRect()
    // display:none 的元素测量结果是全零（不在正文流里），插值会被它带偏，直接跳过
    if (rect.width === 0 && rect.height === 0) {
      continue
    }
    anchors.push({ line: parsed, top: rect.top - origin })
  }
  anchors.sort((left, right) => left.line - right.line || left.top - right.top)
  return anchors
}

/**
 * 源码行 → 预览正文里的纵向位置。
 * 落在两个锚点之间时按行数线性插值：空行、被折叠的块没有自己的锚点，
 * 仍能落在相邻块之间的合理位置。
 */
function topForLine(anchors: ScrollAnchor[], line: number): number | null {
  if (anchors.length === 0) {
    return null
  }
  if (line <= anchors[0].line) {
    return anchors[0].top
  }
  let previous = anchors[0]
  for (let index = 1; index < anchors.length; index += 1) {
    const next = anchors[index]
    // 同一行可能有嵌套锚点（li 与 li > p）：保留靠后的一个，从更精确的位置开始插值
    if (next.line <= previous.line) {
      previous = next
      continue
    }
    if (line < next.line) {
      const ratio = (line - previous.line) / (next.line - previous.line)
      return previous.top + (next.top - previous.top) * ratio
    }
    previous = next
  }
  return previous.top
}

/** 预览正文里的纵向位置 → 源码行，是 topForLine 的反向换算 */
function lineForTop(anchors: ScrollAnchor[], top: number): number | null {
  if (anchors.length === 0) {
    return null
  }
  if (top <= anchors[0].top) {
    return anchors[0].line
  }
  for (let index = 1; index < anchors.length; index += 1) {
    const previous = anchors[index - 1]
    const next = anchors[index]
    if (next.top <= previous.top) {
      continue
    }
    if (top < next.top) {
      const ratio = (top - previous.top) / (next.top - previous.top)
      return previous.line + (next.line - previous.line) * ratio
    }
  }
  return anchors[anchors.length - 1].line
}

export function useMarkdownScrollSync({
  editor,
  preview,
  enabled,
  revision
}: MarkdownScrollSyncOptions): void {
  const cacheRef = useRef<AnchorCache | null>(null)
  // 两侧各自的程序滚动抑制窗口：写 scrollTop 会触发自己的 scroll 事件，不能把它当成用户操作
  const previewQuietUntilRef = useRef(0)
  const editorQuietUntilRef = useRef(0)

  useEffect(() => {
    if (!enabled) {
      return
    }
    const instance = editor.current
    const container = preview.current
    if (!instance || !container) {
      return
    }

    /** 取当前可用的锚点：缓存命中时只做一次布局读取 */
    const anchorsNow = (): ScrollAnchor[] => {
      const width = container.clientWidth
      const height = container.scrollHeight
      const cached = cacheRef.current
      if (
        cached !== null &&
        cached.revision === revision &&
        cached.width === width &&
        cached.height === height
      ) {
        return cached.anchors
      }
      const anchors = measureAnchors(container)
      cacheRef.current = { revision, width, height, anchors }
      return anchors
    }

    /** 编辑器顶部的源码行（1 起）：分栏时两侧窗口高度不同，取可见区上边界对齐 */
    const topLine = (): number => {
      const ranges = instance.getVisibleRanges()
      return ranges.length > 0 ? ranges[0].startLineNumber : 1
    }

    /** 编辑器当前是否已经顶到/底到头：两端的对齐不受行数插值影响 */
    const atEditorTop = (): boolean => instance.getScrollTop() <= EPSILON
    const atEditorBottom = (): boolean => {
      const max = Math.max(0, instance.getScrollHeight() - instance.getLayoutInfo().height)
      return instance.getScrollTop() >= max - EPSILON
    }
    /** 编辑器内容不足一屏时没有可对齐的行范围：不要用「顶/底」把预览拽回去 */
    const editorScrollable = (): boolean =>
      instance.getScrollHeight() > instance.getLayoutInfo().height + EPSILON

    const scrollPreviewTo = (top: number): void => {
      const max = Math.max(0, container.scrollHeight - container.clientHeight)
      const target = Math.min(Math.max(0, top), max)
      if (Math.abs(container.scrollTop - target) < EPSILON) {
        return
      }
      // 先记抑制窗口再写：某些环境下 scroll 事件会在赋值过程中同步派发
      previewQuietUntilRef.current = Date.now() + ECHO_WINDOW_MS
      container.scrollTop = target
    }

    const scrollEditorTo = (line: number): void => {
      const model = instance.getModel()
      if (!model) {
        return
      }
      const lineNumber = Math.min(Math.max(1, Math.round(line)), model.getLineCount())
      const target = instance.getTopForLineNumber(lineNumber)
      if (Math.abs(instance.getScrollTop() - target) < EPSILON) {
        return
      }
      editorQuietUntilRef.current = Date.now() + ECHO_WINDOW_MS
      instance.setScrollTop(target)
    }

    /** 编辑器滚动 → 预览滚动 */
    const syncFromEditor = (): void => {
      if (!editorScrollable()) {
        return
      }
      // 顶到底时直接对齐到底，避免最后几行因锚点不足而停在中途
      if (atEditorTop()) {
        scrollPreviewTo(0)
        return
      }
      if (atEditorBottom()) {
        scrollPreviewTo(Number.POSITIVE_INFINITY)
        return
      }
      const top = topForLine(anchorsNow(), topLine())
      if (top !== null) {
        scrollPreviewTo(top)
      }
    }

    /** 预览滚动 → 编辑器滚动 */
    const syncFromPreview = (): void => {
      if (container.scrollTop <= EPSILON) {
        scrollEditorTo(1)
        return
      }
      const previewMax = Math.max(0, container.scrollHeight - container.clientHeight)
      if (container.scrollTop >= previewMax - EPSILON) {
        scrollEditorTo(instance.getModel()?.getLineCount() ?? 1)
        return
      }
      const line = lineForTop(anchorsNow(), container.scrollTop)
      if (line !== null) {
        scrollEditorTo(line)
      }
    }

    const handlePreviewScroll = (): void => {
      if (Date.now() < previewQuietUntilRef.current) {
        return
      }
      syncFromPreview()
    }

    const disposable = instance.onDidScrollChange((event) => {
      if (!event.scrollTopChanged || Date.now() < editorQuietUntilRef.current) {
        return
      }
      syncFromEditor()
    })

    // 图片解码完成后正文高度变化：按编辑器当前行重新对齐一次。
    // load 不冒泡，但可以在这个容器上捕获到内部 <img> 的加载事件。
    const handlePreviewLoad = (): void => syncFromEditor()

    container.addEventListener('scroll', handlePreviewScroll, { passive: true })
    container.addEventListener('load', handlePreviewLoad, true)

    // 切到分栏或内容刚更新：让浏览器先完成一次排版，再从编辑器对齐预览
    const frame = requestAnimationFrame(syncFromEditor)

    return () => {
      cancelAnimationFrame(frame)
      disposable.dispose()
      container.removeEventListener('scroll', handlePreviewScroll)
      container.removeEventListener('load', handlePreviewLoad, true)
    }
  }, [editor, preview, enabled, revision])
}
