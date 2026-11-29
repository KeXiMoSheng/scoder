/**
 * 关键词检索的公共口径：trim + 小写后整串连续包含。
 *
 * 历史会话标题、模型选择器与模型设置列表共用这一份实现：
 * 以后要改口径（分词、拼音、跳字…）只改这里，三处入口自动保持一致。
 */

/**
 * 把输入框内容归一化成检索用的关键词：去掉首尾空白并转小写。
 * 空串表示“不过滤”，调用方通常据此直接展示完整列表。
 */
export function normalizeKeyword(query: string): string {
  return query.trim().toLowerCase()
}

/**
 * 关键词是否命中任意一个字段：大小写不敏感、必须是连续子串。
 * 多个字段之间是「或」的关系（显示名命中或模型名命中都算命中）。
 * @param fields 参与匹配的字段，如会话标题、模型显示名与模型名
 * @param keyword 已由 normalizeKeyword 处理过的关键词；空串一律命中
 */
export function matchesKeyword(fields: readonly string[], keyword: string): boolean {
  if (keyword.length === 0) {
    return true
  }
  return fields.some((field) => field.toLowerCase().includes(keyword))
}
