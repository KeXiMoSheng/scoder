/** 技能摘要的展示裁剪：列表与命令菜单都只给一眼能扫完的预览 */

/** 预览长度上限：中文按字计，30 个字足够看出这条技能是做什么的 */
const PREVIEW_MAX_CHARS = 30

/**
 * 把技能摘要压成一行并裁剪到 30 个字。
 * 按码点切分，避免把 emoji 或代理对切成半个字符；超出时用省略号收尾。
 * 完整摘要仍由调用方放进 title / tooltip，鼠标悬停能看到全文。
 * @param value 技能 frontmatter 里的 description
 */
export function previewSkillDescription(value: unknown): string {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  const chars = [...text]
  if (chars.length <= PREVIEW_MAX_CHARS) {
    return text
  }
  return `${chars.slice(0, PREVIEW_MAX_CHARS).join('')}…`
}
