/** ImageLightbox 组件的对外类型定义 */

export interface ImageLightboxProps {
  /** 图片地址：Markdown 预览里 resolve 过的 scoder-file:// / data: 地址 */
  src: string
  /** 图片描述（Markdown 的 alt）：用作查看器的无障碍标签 */
  alt: string
  /** 关闭查看器 */
  onClose: () => void
}
