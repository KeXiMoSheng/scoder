import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import ImageZoom from '../ImageZoom'
import type { ImageLightboxProps } from './types'

/**
 * 图片放大查看器：Markdown 预览里点图片时盖在整个窗口上打开，
 * 复用 ImageZoom 的滚轮缩放、拖动平移与双击复位，关闭后回到原阅读位置。
 *
 * 挂到 body 上而不是预览容器内：预览区有 overflow 与层叠上下文，
 * 留在原地会被窗格边界裁掉，也可能被 AI 边栏之类的浮层盖住。
 */
export default function ImageLightbox({
  src,
  alt,
  onClose
}: ImageLightboxProps): React.JSX.Element {
  // Esc 关闭：捕获阶段阻断传播，避免同时触发下层弹层的关闭逻辑（与 MessageDialog 一致）
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [onClose])

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={alt ? `查看图片：${alt}` : '查看图片'}
      className="fixed inset-0 z-[120] flex bg-[color-mix(in_srgb,var(--bg)_88%,black)] p-2"
      onMouseDown={(event) => {
        // 只点遮罩本身（不是图片与工具栏所在的查看器）时关闭
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      {/* 查看器铺满遮罩，背景透出遮罩色：图片贴边时也有明显的「浮在窗口上」观感 */}
      <ImageZoom src={src} alt={alt} className="bg-transparent" />
      <button
        type="button"
        aria-label="关闭图片预览"
        title="关闭图片预览（Esc）"
        onClick={onClose}
        className="absolute top-3 right-3 z-10 flex size-7 cursor-pointer items-center justify-center rounded-md border border-line bg-elevated/95 text-dim shadow-sm backdrop-blur transition-colors hover:bg-hover hover:text-fg"
      >
        <X className="size-4" />
      </button>
    </div>,
    document.body
  )
}
