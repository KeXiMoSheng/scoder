import { useCallback, useEffect, useMemo, useState } from 'react'
import { Plus, Search, Trash2 } from 'lucide-react'
import {
  categoriesOf,
  type MemoryCategory,
  type MemoryEntry,
  type MemoryScope
} from '@shared/memory/types'
import { DEFAULT_MEMORY_SETTINGS, type MemoryRuntimeSettings } from '@shared/memory/settings'
import { extractErrorMessage } from '../../lib/errorMessage'
import { matchesKeyword, normalizeKeyword } from '../../lib/keywordSearch'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Input } from '../ui/input'
import { Skeleton } from '../ui/skeleton'
import { Switch } from '../ui/switch'
import MessageDialog from '../MessageDialog'
import MemoryForm from './MemoryForm'
import MemoryGroup from './MemoryGroup'
import type { ReactNode } from 'react'
import type { MemoryCreateDraft, MemoryEditDraft, MemorySettingsProps } from './types'

/**
 * 设置 → 记忆。
 *
 * 上方两个开关控制「自动生成」与「记忆检索」，改动立即落库，下一轮对话生效。
 * 下方按作用域分标签（用户 / 当前项目），每个作用域再按分类分组：
 * 分组行是「图标 + 名称与说明 + 条目数」，展开后逐条列出标题，
 * 点开某一条才显示「范围 / 关键词 / 内容」，避免一屏铺满长正文。
 * 读写都走 IPC：校验、去重与落库都在主进程完成。
 */
export default function MemorySettings({ projectPath }: MemorySettingsProps): React.JSX.Element {
  const [entries, setEntries] = useState<MemoryEntry[]>([])
  const [settings, setSettings] = useState<MemoryRuntimeSettings>(DEFAULT_MEMORY_SETTINGS)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  /** 正在提交的操作：新建、清空或某条记忆的保存/删除 */
  const [busy, setBusy] = useState<number | 'create' | 'clear' | null>(null)
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [tab, setTab] = useState<MemoryScope>('global')
  const [query, setQuery] = useState('')
  const [expandedCategories, setExpandedCategories] = useState<MemoryCategory[]>([])
  const [expandedId, setExpandedId] = useState<number | null>(null)
  const [editing, setEditing] = useState<MemoryEditDraft | null>(null)
  const [creating, setCreating] = useState(false)
  /** 「清空全部」的确认弹窗：与新建文件、切换编码一样走应用内对话框 */
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)

  // 没有工作区时项目标签页不可用，统一回落到用户级
  const activeTab: MemoryScope = tab === 'project' && projectPath === null ? 'global' : tab
  const projectName = useMemo(() => basenameOf(projectPath), [projectPath])

  const reload = useCallback(async (): Promise<MemoryEntry[]> => {
    const list = await window.api.listMemories()
    setEntries(list)
    return list
  }, [])

  // 首屏：记忆列表与两个开关并行读取
  useEffect(() => {
    let active = true
    Promise.all([window.api.listMemories(), window.api.getMemorySettings()])
      .then(([list, loaded]) => {
        if (!active) {
          return
        }
        setEntries(list)
        setSettings(loaded)
      })
      .catch((reason) => {
        if (active) {
          setError(extractErrorMessage(reason))
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false)
        }
      })
    return () => {
      active = false
    }
  }, [])

  /** 切换开关：先乐观更新，保存失败时回滚并说明原因 */
  const toggleSetting = useCallback(
    async (key: keyof MemoryRuntimeSettings, value: boolean): Promise<void> => {
      const previous = settings
      const next = { ...settings, [key]: value }
      setSettings(next)
      setSettingsBusy(true)
      setError(null)
      try {
        setSettings(await window.api.saveMemorySettings(next))
      } catch (reason) {
        setSettings(previous)
        setError(extractErrorMessage(reason))
      } finally {
        setSettingsBusy(false)
      }
    },
    [settings]
  )

  /** 当前标签页范围内的记忆：项目级只认当前工作区，其它项目的不串味 */
  const scopedEntries = useMemo(
    () =>
      entries.filter(
        (entry) =>
          entry.scope === activeTab && (activeTab === 'global' || entry.projectPath === projectPath)
      ),
    [entries, activeTab, projectPath]
  )

  /** 搜索口径与全应用一致：trim + 小写后整串连续包含，命中标题、关键词或正文 */
  const keyword = normalizeKeyword(query)
  const filteredEntries = useMemo(
    () =>
      scopedEntries.filter((entry) =>
        matchesKeyword([entry.title, entry.keywords, entry.content], keyword)
      ),
    [scopedEntries, keyword]
  )

  /** 按分类分组：分组顺序与作用域的分类定义一致，空分类也保留（显示 0） */
  const groups = useMemo(
    () =>
      categoriesOf(activeTab).map((category) => ({
        category,
        entries: filteredEntries.filter((entry) => entry.category === category)
      })),
    [activeTab, filteredEntries]
  )

  const toggleCategory = useCallback((category: MemoryCategory): void => {
    setExpandedCategories((prev) =>
      prev.includes(category) ? prev.filter((item) => item !== category) : [...prev, category]
    )
  }, [])

  const createMemory = useCallback(
    async (draft: MemoryCreateDraft): Promise<void> => {
      const title = draft.title.trim()
      const content = draft.content.trim()
      if (title.length === 0) {
        setError('记忆标题不能为空')
        return
      }
      if (content.length === 0) {
        setError('记忆内容不能为空')
        return
      }
      setBusy('create')
      setError(null)
      try {
        await window.api.createMemory({
          scope: activeTab,
          projectPath: activeTab === 'project' ? (projectPath ?? '') : '',
          category: draft.category,
          title,
          keywords: draft.keywords,
          content
        })
        setCreating(false)
        setExpandedCategories((prev) =>
          prev.includes(draft.category) ? prev : [...prev, draft.category]
        )
        await reload()
      } catch (reason) {
        setError(extractErrorMessage(reason))
      } finally {
        setBusy(null)
      }
    },
    [activeTab, projectPath, reload]
  )

  const saveEditing = useCallback(async (): Promise<void> => {
    if (editing === null) {
      return
    }
    const target = entries.find((entry) => entry.id === editing.id)
    if (target === undefined) {
      setError('记忆不存在，可能已被删除')
      setEditing(null)
      return
    }
    setBusy(editing.id)
    setError(null)
    try {
      await window.api.updateMemory(editing.id, {
        scope: target.scope,
        projectPath: target.projectPath,
        category: editing.category,
        title: editing.title,
        keywords: editing.keywords,
        content: editing.content
      })
      setEditing(null)
      await reload()
    } catch (reason) {
      setError(extractErrorMessage(reason))
    } finally {
      setBusy(null)
    }
  }, [editing, entries, reload])

  const removeEntry = useCallback(
    async (entry: MemoryEntry): Promise<void> => {
      setBusy(entry.id)
      setError(null)
      try {
        await window.api.deleteMemory(entry.id)
        if (expandedId === entry.id) {
          setExpandedId(null)
        }
        await reload()
      } catch (reason) {
        setError(extractErrorMessage(reason))
      } finally {
        setBusy(null)
      }
    },
    [expandedId, reload]
  )

  /** 清空当前标签页的记忆：只在确认弹窗点「清空」后执行 */
  const clearCurrent = useCallback(async (): Promise<void> => {
    setBusy('clear')
    setError(null)
    try {
      await window.api.clearMemories({
        scope: activeTab,
        ...(activeTab === 'project' && projectPath !== null ? { projectPath } : {})
      })
      setExpandedId(null)
      setEditing(null)
      await reload()
    } catch (reason) {
      setError(extractErrorMessage(reason))
    } finally {
      setBusy(null)
    }
  }, [activeTab, projectPath, reload])

  if (loading) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
        <Skeleton className="h-16 rounded-xl" />
        <Skeleton className="h-24 rounded-xl" />
        <Skeleton className="h-80 rounded-xl" />
      </div>
    )
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
      <div>
        <h1 className="text-lg font-semibold text-fg">记忆</h1>
        <p className="mt-1 text-sm leading-[1.6] text-dim">
          记忆可以帮助 scoder
          理解当前项目的上下文。开启自动生成后，每轮对话结束会提炼值得长期保留的内容；
          开启记忆检索后，已保存的记忆随每条消息进入系统提示，模型不必再问一遍。
        </p>
      </div>

      {error !== null ? (
        <div className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">
          {error}
        </div>
      ) : null}

      <Card className="gap-0 py-0">
        <SwitchRow
          title="开启自动生成"
          description="根据聊天内容自动学习你的偏好与项目规范，每轮会多一次模型调用"
          checked={settings.autoGenerate}
          disabled={settingsBusy}
          onChange={(value) => void toggleSetting('autoGenerate', value)}
        />
      </Card>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-fg">检索</h2>
        <Card className="gap-0 py-0">
          <SwitchRow
            title="开启记忆检索"
            description="自动检索相关记忆以提供更精准的回答"
            checked={settings.retrieval}
            disabled={settingsBusy}
            onChange={(value) => void toggleSetting('retrieval', value)}
          />
        </Card>
      </section>

      <div className="flex items-center gap-2">
        <h2 className="text-sm font-medium text-fg">记忆列表</h2>
        <span className="text-xs text-dim">
          {scopedEntries.length} 条{keyword.length > 0 ? `，命中 ${filteredEntries.length} 条` : ''}
        </span>
        <div className="ml-auto flex items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={busy !== null}
            onClick={() => setCreating((prev) => !prev)}
          >
            <Plus />
            新建
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={busy !== null || scopedEntries.length === 0}
            onClick={() => setClearConfirmOpen(true)}
          >
            <Trash2 />
            清空全部
          </Button>
        </div>
      </div>

      <div className="flex items-end gap-4 border-b border-line">
        <TabButton active={activeTab === 'global'} onClick={() => setTab('global')}>
          用户
        </TabButton>
        {projectPath !== null ? (
          <TabButton active={activeTab === 'project'} onClick={() => setTab('project')}>
            {projectName}
          </TabButton>
        ) : null}
      </div>

      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-dim" />
        <Input
          value={query}
          className="pl-8"
          placeholder="搜索记忆…"
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      {creating ? (
        <MemoryForm
          key={`${activeTab}:${projectPath ?? ''}`}
          scope={activeTab}
          projectName={projectName}
          busy={busy !== null}
          onCreate={(draft) => void createMemory(draft)}
          onCancel={() => setCreating(false)}
        />
      ) : null}

      <div className="flex flex-col gap-2">
        {groups.map((group) => (
          <MemoryGroup
            key={group.category}
            category={group.category}
            entries={group.entries}
            expanded={expandedCategories.includes(group.category)}
            searching={keyword.length > 0}
            onToggleCategory={() => toggleCategory(group.category)}
            expandedId={expandedId}
            editing={editing}
            busy={typeof busy === 'number' ? busy : null}
            onToggleEntry={(id) => {
              setExpandedId((prev) => (prev === id ? null : id))
              setEditing(null)
            }}
            onStartEdit={(entry) => {
              setExpandedId(entry.id)
              setEditing({
                id: entry.id,
                title: entry.title,
                keywords: entry.keywords,
                category: entry.category,
                content: entry.content
              })
            }}
            onCancelEdit={() => setEditing(null)}
            onChangeEdit={(patch) =>
              setEditing((prev) => (prev === null ? prev : { ...prev, ...patch }))
            }
            onSaveEdit={() => void saveEditing()}
            onDelete={(entry) => void removeEntry(entry)}
          />
        ))}
      </div>

      {keyword.length > 0 && filteredEntries.length === 0 ? (
        <p className="text-sm text-dim">没有匹配「{query.trim()}」的记忆。</p>
      ) : null}

      {clearConfirmOpen ? (
        <MessageDialog
          title="清空记忆"
          message={
            activeTab === 'global'
              ? `将清空用户级的全部 ${scopedEntries.length} 条记忆，清空后无法恢复。`
              : `将清空「${projectName ?? '当前项目'}」的全部 ${scopedEntries.length} 条记忆，清空后无法恢复。`
          }
          actions={[
            { label: '取消', onClick: () => setClearConfirmOpen(false) },
            {
              label: '清空',
              primary: true,
              onClick: () => {
                setClearConfirmOpen(false)
                void clearCurrent()
              }
            }
          ]}
          onClose={() => setClearConfirmOpen(false)}
        />
      ) : null}
    </div>
  )
}

/** 一行开关：标题与说明在左，Switch 在右 */
function SwitchRow({
  title,
  description,
  checked,
  disabled,
  onChange
}: {
  title: string
  description: string
  checked: boolean
  disabled: boolean
  onChange: (value: boolean) => void
}): React.JSX.Element {
  return (
    <div className="flex items-center gap-4 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-fg">{title}</p>
        <p className="mt-0.5 text-xs leading-[1.6] text-dim">{description}</p>
      </div>
      <Switch checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </div>
  )
}

/** 作用域标签页：选中项带下划线，与记忆列表的分隔线对齐 */
function TabButton({
  active,
  onClick,
  children
}: {
  active: boolean
  onClick: () => void
  children: ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        active
          ? '-mb-px border-b-2 border-link pb-2 text-sm font-medium text-fg'
          : '-mb-px border-b-2 border-transparent pb-2 text-sm text-dim transition-colors hover:text-fg'
      }
    >
      {children}
    </button>
  )
}

/** 从工作区绝对路径取项目名：标签页上展示，取不到时回落到整条路径 */
function basenameOf(projectPath: string | null): string | null {
  if (projectPath === null) {
    return null
  }
  const parts = projectPath.split(/[\\/]/).filter((part) => part.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : projectPath
}
