import { ChevronDown, ChevronRight, Folder, Gavel, PencilRuler, UserRound } from 'lucide-react'
import {
  MEMORY_CATEGORY_META,
  MEMORY_CONTENT_MAX_CHARS,
  MEMORY_KEYWORDS_MAX_CHARS,
  MEMORY_TITLE_MAX_CHARS,
  categoriesOf,
  splitKeywords,
  type MemoryCategory,
  type MemoryEntry,
  type MemoryScope
} from '@shared/memory/types'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Textarea } from '../ui/textarea'
import type { ChangeEvent } from 'react'
import type { ReactNode } from 'react'
import type { MemoryEditDraft, MemoryGroupProps } from './types'

/** 分类图标：开发规范用尺子、项目信息用文件夹、经验教训用法槌，用户偏好用用户 */
const CATEGORY_ICONS: Record<MemoryCategory, typeof Folder> = {
  preference: UserRound,
  convention: PencilRuler,
  info: Folder,
  lesson: Gavel
}

/** 来源文案：面板里告诉用户这条是怎么来的 */
const SOURCE_LABELS: Record<MemoryEntry['source'], string> = {
  user: '手工添加',
  agent: '来自对话',
  auto: '自动生成'
}

/**
 * 记忆大类：左侧图标、中间名称与说明、右侧条目数。
 * 点击展开该类下的记忆行；再点某一行展开「范围 / 关键词 / 内容」面板。
 */
export default function MemoryGroup({
  category,
  entries,
  expanded,
  searching,
  onToggleCategory,
  expandedId,
  editing,
  busy,
  onToggleEntry,
  onStartEdit,
  onCancelEdit,
  onChangeEdit,
  onSaveEdit,
  onDelete
}: MemoryGroupProps): React.JSX.Element {
  const meta = MEMORY_CATEGORY_META[category]
  const Icon = CATEGORY_ICONS[category]
  const Chevron = expanded ? ChevronDown : ChevronRight

  return (
    <div className="flex flex-col">
      <button
        type="button"
        className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left transition-colors hover:bg-hover/60"
        onClick={onToggleCategory}
        aria-expanded={expanded}
      >
        <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-hover/70 text-muted-foreground">
          <Icon className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium">{meta.label}</span>
          <span className="block truncate text-xs text-muted-foreground">{meta.description}</span>
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">{entries.length}</span>
        <Chevron className="size-4 shrink-0 text-muted-foreground" />
      </button>

      {expanded ? (
        entries.length === 0 ? (
          <p className="px-2 py-2 pl-11 text-xs text-muted-foreground">
            {searching ? '这一类没有匹配的记忆。' : '这一类还没有记忆。'}
          </p>
        ) : (
          <ul className="flex flex-col gap-1 pt-1 pl-9">
            {entries.map((entry) => {
              const open = expandedId === entry.id
              const RowChevron = open ? ChevronDown : ChevronRight
              const isEditing = editing !== null && editing.id === entry.id
              return (
                <li key={entry.id} className="rounded-md bg-hover/40">
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-selection/50"
                    onClick={() => onToggleEntry(entry.id)}
                    aria-expanded={open}
                  >
                    <RowChevron className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate text-sm">{entry.title}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {SOURCE_LABELS[entry.source]}
                    </span>
                  </button>

                  {open ? (
                    <div className="flex flex-col gap-3 border-t border-line px-2 py-2">
                      {isEditing ? (
                        <EditForm
                          draft={editing}
                          scope={entry.scope}
                          busy={busy !== null}
                          onChange={onChangeEdit}
                          onCancel={onCancelEdit}
                          onSave={onSaveEdit}
                        />
                      ) : (
                        <>
                          <DetailRow label="范围">
                            {entry.scope === 'global' ? '用户（所有工作区）' : entry.projectPath}
                          </DetailRow>
                          <DetailRow label="关键词">
                            {entry.keywords.trim().length > 0 ? (
                              <span className="flex flex-wrap gap-1">
                                {splitKeywords(entry.keywords).map((keyword) => (
                                  <span
                                    key={keyword}
                                    className="rounded border border-line px-1.5 py-0.5 text-xs text-muted-foreground"
                                  >
                                    {keyword}
                                  </span>
                                ))}
                              </span>
                            ) : (
                              '—'
                            )}
                          </DetailRow>
                          <DetailRow label="内容">
                            <span className="break-words whitespace-pre-wrap">{entry.content}</span>
                          </DetailRow>
                          <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={busy !== null}
                              onClick={() => onStartEdit(entry)}
                            >
                              编辑
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={busy !== null}
                              onClick={() => onDelete(entry)}
                            >
                              删除
                            </Button>
                          </div>
                        </>
                      )}
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )
      ) : null}
    </div>
  )
}

/** 详情面板的一行：左侧固定标签，右侧内容 */
function DetailRow({ label, children }: { label: string; children: ReactNode }): React.JSX.Element {
  return (
    <div className="flex gap-3 text-sm">
      <span className="w-12 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1">{children}</span>
    </div>
  )
}

/** 行内编辑：标题、关键词、分类与正文，保存后回到详情面板 */
function EditForm({
  draft,
  scope,
  busy,
  onChange,
  onCancel,
  onSave
}: {
  draft: MemoryEditDraft
  scope: MemoryScope
  busy: boolean
  onChange: (patch: Partial<MemoryEditDraft>) => void
  onCancel: () => void
  onSave: () => void
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-2">
      <Input
        value={draft.title}
        maxLength={MEMORY_TITLE_MAX_CHARS}
        placeholder="标题"
        onChange={(event: ChangeEvent<HTMLInputElement>) => onChange({ title: event.target.value })}
      />
      <Input
        value={draft.keywords}
        maxLength={MEMORY_KEYWORDS_MAX_CHARS}
        placeholder="关键词，逗号分隔"
        onChange={(event: ChangeEvent<HTMLInputElement>) =>
          onChange({ keywords: event.target.value })
        }
      />
      <Select
        value={draft.category}
        onValueChange={(value: string) => onChange({ category: value as MemoryCategory })}
      >
        <SelectTrigger className="w-40" size="sm">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {categoriesOf(scope).map((category) => (
            <SelectItem key={category} value={category}>
              {MEMORY_CATEGORY_META[category].label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Textarea
        value={draft.content}
        maxLength={MEMORY_CONTENT_MAX_CHARS}
        placeholder="内容：背景与结论"
        onChange={(event: ChangeEvent<HTMLTextAreaElement>) =>
          onChange({ content: event.target.value })
        }
      />
      <div className="flex items-center gap-1">
        <Button type="button" size="xs" disabled={busy} onClick={onSave}>
          保存
        </Button>
        <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={onCancel}>
          取消
        </Button>
      </div>
    </div>
  )
}
