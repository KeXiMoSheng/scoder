import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Download, Plus, Search, Trash2, X } from 'lucide-react'
import { extractErrorMessage } from '../../lib/errorMessage'
import { matchesKeyword, normalizeKeyword } from '../../lib/keywordSearch'
import { useConfirm } from '../ConfirmDialog/context'
import ModelConfigCard from '../ModelConfigCard'
import ModelConfigForm from '../ModelConfigForm'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import {
  Pagination,
  PaginationContent,
  PaginationEllipsis,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious
} from '../ui/pagination'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Skeleton } from '../ui/skeleton'
import type { ModelConfig, ModelConfigInput } from '@shared/model-config/types'
import type { ModelEditorState, ModelSettingsProps } from './types'

/** 列表加载骨架数量：与默认窗口下可见的卡片列数一致 */
const SKELETON_COUNT = 3

/** 每页模型数的可选区间 */
const PAGE_SIZE_OPTIONS = [3, 6, 9] as const

/** 默认每页模型数：三列布局下正好三行 */
const DEFAULT_PAGE_SIZE = 9

/** 每页数量是界面偏好，跟主题一样存在 localStorage */
const PAGE_SIZE_STORAGE_KEY = 'scoder.modelPageSize'

/** 读取上次选择的每页数量；不可用或不是合法档位时用默认值 */
function readStoredPageSize(): number {
  try {
    const stored = Number(window.localStorage.getItem(PAGE_SIZE_STORAGE_KEY))
    return (PAGE_SIZE_OPTIONS as readonly number[]).includes(stored) ? stored : DEFAULT_PAGE_SIZE
  } catch {
    return DEFAULT_PAGE_SIZE
  }
}

/** 保存每页数量；localStorage 不可用时只影响下次打开 */
function storePageSize(value: number): void {
  try {
    window.localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(value))
  } catch {
    // 忽略存储失败，当前会话仍然使用刚选的值
  }
}

/** 分页窗口的一项：页码，或页码之间的省略号 */
type PageEntry = number | 'gap'

/** 页码窗口：总页数不多时全列，多时保留首尾与当前页附近的页码 */
function pageWindow(current: number, total: number): PageEntry[] {
  if (total <= 7) {
    return Array.from({ length: total }, (_, index) => index + 1)
  }
  const pages = new Set<number>([1, total, current - 1, current, current + 1])
  const sorted = [...pages]
    .filter((page) => page >= 1 && page <= total)
    .sort((left, right) => left - right)
  const entries: PageEntry[] = []
  for (let index = 0; index < sorted.length; index += 1) {
    const page = sorted[index]!
    const previous = sorted[index - 1]
    if (previous !== undefined && page - previous > 1) {
      entries.push('gap')
    }
    entries.push(page)
  }
  return entries
}

/** 模型设置分区：模型卡片列表 + 新建/编辑表单 */
export default function ModelSettings({ onOpenImport }: ModelSettingsProps): React.JSX.Element {
  const [configs, setConfigs] = useState<ModelConfig[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [editor, setEditor] = useState<ModelEditorState>(null)
  const [deletingAll, setDeletingAll] = useState(false)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(readStoredPageSize)
  // 翻页后把列表顶部滚进视野，避免页码在底部、新一页却在上方看不见
  const listRef = useRef<HTMLDivElement>(null)
  const confirm = useConfirm()

  // 检索口径来自 lib/keywordSearch：与历史会话、模型选择器共用同一份实现
  const keyword = normalizeKeyword(query)
  // 搜索同时匹配显示名与模型名；为空时原样展示全部配置
  const visibleConfigs = useMemo(() => {
    if (keyword.length === 0) {
      return configs
    }
    return configs.filter((config) =>
      matchesKeyword([config.displayName, config.modelName], keyword)
    )
  }, [configs, keyword])

  const pageCount = Math.max(1, Math.ceil(visibleConfigs.length / pageSize))
  const currentPage = Math.min(page, pageCount)
  const pageConfigs = visibleConfigs.slice((currentPage - 1) * pageSize, currentPage * pageSize)
  // 有模型就保留分页条：搜索把结果缩到一页时也不会突然消失
  const showPagination = !loading && visibleConfigs.length > 0

  const goToPage = (next: number): void => {
    const target = Math.min(Math.max(1, next), pageCount)
    if (target === currentPage) {
      return
    }
    setPage(target)
    listRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }

  const changePageSize = (value: string): void => {
    const next = Number(value)
    if (!(PAGE_SIZE_OPTIONS as readonly number[]).includes(next) || next === pageSize) {
      return
    }
    setPageSize(next)
    setPage(1)
    storePageSize(next)
    listRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }

  /** 首屏加载：在异步回调中更新状态，避免 effect 内同步触发级联渲染 */
  useEffect(() => {
    let active = true
    window.api
      .listModelConfigs()
      .then((list) => {
        if (active) {
          setConfigs(list)
        }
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

  /** 加载失败后的重试入口（由点击事件触发） */
  const reloadConfigs = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      setConfigs(await window.api.listModelConfigs())
      setPage(1)
    } catch (reason) {
      setError(extractErrorMessage(reason))
    } finally {
      setLoading(false)
    }
  }, [])

  /** 保存表单：出错时抛出，由表单展示具体原因 */
  const handleSubmit = useCallback(
    async (input: ModelConfigInput): Promise<void> => {
      if (editor?.mode === 'edit') {
        const saved = await window.api.updateModelConfig(editor.config.id, input)
        setConfigs((prev) => prev.map((item) => (item.id === saved.id ? saved : item)))
      } else {
        const created = await window.api.createModelConfig(input)
        setConfigs((prev) => [created, ...prev])
        setPage(1)
      }
      setEditor(null)
      setError(null)
    },
    [editor]
  )

  const handleDelete = useCallback(
    async (config: ModelConfig): Promise<void> => {
      const choice = await confirm({
        title: '删除模型',
        message: `确定要删除模型「${config.displayName}」吗？`,
        detail: '删除后无法恢复，与之相关的本地数据不会一并删除。',
        actions: [
          { label: '取消', value: 'cancel' },
          { label: '删除', value: 'delete', primary: true }
        ]
      })
      if (choice !== 'delete') {
        return
      }
      setError(null)
      try {
        await window.api.deleteModelConfig(config.id)
        // 删掉的如果是当前页最后一条，页码要收敛到新的最后一页
        const remainingVisible = visibleConfigs.filter((item) => item.id !== config.id)
        setConfigs((prev) => prev.filter((item) => item.id !== config.id))
        const nextPageCount = Math.max(1, Math.ceil(remainingVisible.length / pageSize))
        setPage((prev) => Math.min(prev, nextPageCount))
      } catch (reason) {
        setError(extractErrorMessage(reason))
      }
    },
    [confirm, pageSize, visibleConfigs]
  )

  /** 一键删除全部模型：先经应用内对话框确认，取消时保留当前列表 */
  const handleDeleteAll = useCallback(async (): Promise<void> => {
    if (deletingAll) {
      return
    }
    const choice = await confirm({
      title: '删除模型',
      message: `确定要删除全部 ${configs.length} 个模型配置吗？`,
      detail: '删除后无法恢复，与之相关的本地数据不会一并删除。',
      actions: [
        { label: '取消', value: 'cancel' },
        { label: '全部删除', value: 'delete-all', primary: true }
      ]
    })
    if (choice !== 'delete-all') {
      return
    }
    setError(null)
    setDeletingAll(true)
    try {
      await window.api.deleteAllModelConfigs()
      setConfigs([])
      setPage(1)
    } catch (reason) {
      setError(extractErrorMessage(reason))
    } finally {
      setDeletingAll(false)
    }
  }, [configs.length, confirm, deletingAll])

  if (editor) {
    return (
      <ModelConfigForm
        key={editor.mode === 'edit' ? editor.config.id : 'create'}
        initial={editor.mode === 'edit' ? editor.config : null}
        onSubmit={handleSubmit}
        onCancel={() => setEditor(null)}
      />
    )
  }

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold text-fg">模型</h1>
          <p className="mt-1 leading-[1.6] text-dim">
            管理 AI 对话使用的模型供应商、模型与 API Key。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {configs.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              className="text-danger hover:bg-danger hover:text-accent-fg"
              onClick={() => void handleDeleteAll()}
              disabled={deletingAll}
            >
              <Trash2 />
              {deletingAll ? '删除中…' : '删除全部'}
            </Button>
          ) : null}
          <Button type="button" variant="outline" onClick={onOpenImport}>
            <Download />
            一键导入
          </Button>
          <Button type="button" onClick={() => setEditor({ mode: 'create' })}>
            <Plus />
            添加模型
          </Button>
        </div>
      </div>

      {error ? (
        <div className="flex items-center justify-between gap-3 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
          <span className="min-w-0 flex-1 leading-[1.6]">{error}</span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="shrink-0"
            onClick={() => void reloadConfigs()}
          >
            重试
          </Button>
        </div>
      ) : null}

      {!loading && configs.length > 0 ? (
        <div className="flex items-center gap-3">
          <div className="relative w-full max-w-xs">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-dim"
              aria-hidden="true"
            />
            <Input
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setPage(1)
              }}
              placeholder="按模型名称搜索…"
              aria-label="按模型名称搜索"
              autoComplete="off"
              spellCheck={false}
              className="h-8 pr-8 pl-8 text-[12px]"
            />
            {query.length > 0 ? (
              <button
                type="button"
                className="absolute top-1/2 right-1 inline-flex size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[3px] border-none bg-transparent p-0 text-dim transition-colors hover:bg-hover hover:text-fg"
                aria-label="清空搜索"
                title="清空搜索"
                onClick={() => {
                  setQuery('')
                  setPage(1)
                }}
              >
                <X className="size-3" />
              </button>
            ) : null}
          </div>
          {keyword.length > 0 ? (
            <span className="shrink-0 text-[11px] text-dim">
              找到 {visibleConfigs.length} 个模型
            </span>
          ) : null}
        </div>
      ) : null}

      {loading ? (
        <div className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: SKELETON_COUNT }, (_, index) => (
            <Skeleton key={index} className="h-36 rounded-xl" />
          ))}
        </div>
      ) : configs.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-line px-6 py-12 text-center">
          <p className="text-fg">还没有配置模型</p>
          <p className="max-w-sm leading-[1.6] text-dim">
            添加一个模型后，即可在 AI 对话中选择并使用它。
          </p>
          <Button type="button" variant="outline" onClick={() => setEditor({ mode: 'create' })}>
            <Plus />
            添加模型
          </Button>
        </div>
      ) : visibleConfigs.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-line px-6 py-12 text-center">
          <p className="text-fg">没有匹配「{query.trim()}」的模型</p>
          <p className="max-w-sm leading-[1.6] text-dim">
            试试其他关键词，或清空搜索查看全部模型。
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setQuery('')
              setPage(1)
            }}
          >
            <X />
            清空搜索
          </Button>
        </div>
      ) : (
        <div ref={listRef} className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
          {pageConfigs.map((config) => (
            <ModelConfigCard
              key={config.id}
              config={config}
              onEdit={(target) => setEditor({ mode: 'edit', config: target })}
              onDelete={handleDelete}
            />
          ))}
        </div>
      )}
      {showPagination ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-dim" aria-live="polite">
              第 {currentPage} / {pageCount} 页 · 共 {visibleConfigs.length} 个模型
            </span>
            <span className="text-[11px] text-dim">每页</span>
            <Select value={String(pageSize)} onValueChange={changePageSize}>
              <SelectTrigger size="sm" className="w-16 px-2 text-[11px]" aria-label="每页模型数">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="min-w-[5rem]">
                {PAGE_SIZE_OPTIONS.map((option) => (
                  <SelectItem key={option} value={String(option)} className="text-[12px]">
                    {option}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span className="text-[11px] text-dim">个</span>
          </div>
          <Pagination className="mx-0 w-auto justify-end" aria-label="模型分页">
            <PaginationContent>
              <PaginationItem>
                <PaginationPrevious
                  text="上一页"
                  disabled={currentPage === 1}
                  onClick={() => goToPage(currentPage - 1)}
                />
              </PaginationItem>
              {pageWindow(currentPage, pageCount).map((entry, index) =>
                entry === 'gap' ? (
                  <PaginationItem key={`gap-${index}`}>
                    <PaginationEllipsis />
                  </PaginationItem>
                ) : (
                  <PaginationItem key={entry}>
                    <PaginationLink
                      isActive={entry === currentPage}
                      aria-label={`第 ${entry} 页`}
                      onClick={() => goToPage(entry)}
                    >
                      {entry}
                    </PaginationLink>
                  </PaginationItem>
                )
              )}
              <PaginationItem>
                <PaginationNext
                  text="下一页"
                  disabled={currentPage === pageCount}
                  onClick={() => goToPage(currentPage + 1)}
                />
              </PaginationItem>
            </PaginationContent>
          </Pagination>
        </div>
      ) : null}
    </div>
  )
}
