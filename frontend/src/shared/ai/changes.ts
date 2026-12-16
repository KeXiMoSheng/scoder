/** 本轮改动清单的聚合规则：主进程重放与渲染进程实时追加共用同一份实现 */
import type { SourcedFileChange, ToolFileChange } from './types'

/**
 * 把一次文件改动并进本轮清单。
 * 同一文件被连续改多次时行数累加；A/M 以本轮首次为准
 * （先新建后修改的文件仍然算本轮新增）。
 * @param previous 已有记录；undefined 表示本轮第一次遇到这个文件
 * @param next 本次改动
 */
export function mergeFileChange(
  previous: ToolFileChange | undefined,
  next: ToolFileChange
): ToolFileChange {
  if (!previous) return next
  return {
    path: next.path,
    added: previous.added + next.added,
    removed: previous.removed + next.removed,
    status: previous.status
  }
}

/**
 * 合并两份改动清单：按路径累加行数，A/M 只要任一侧是新建就保留 A。
 * 同一路径来自多个来源时保留首次出现的来源会话与轮次（通常是更早的改动）。
 * @param previous 已有清单
 * @param next 新增清单
 */
export function mergeChangeFiles(
  previous: readonly SourcedFileChange[],
  next: readonly SourcedFileChange[]
): SourcedFileChange[] {
  const byPath = new Map<string, SourcedFileChange>()
  for (const file of [...previous, ...next]) {
    const existing = byPath.get(file.path)
    if (existing === undefined) {
      byPath.set(file.path, { ...file })
      continue
    }
    byPath.set(file.path, {
      ...existing,
      added: existing.added + file.added,
      removed: existing.removed + file.removed,
      status: existing.status === 'A' || file.status === 'A' ? 'A' : 'M'
    })
  }
  return [...byPath.values()]
}
