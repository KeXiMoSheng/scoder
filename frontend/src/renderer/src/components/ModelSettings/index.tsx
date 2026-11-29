import { useCallback, useEffect, useMemo, useState } from 'react'
import { Download, Plus, Search, Trash2, X } from 'lucide-react'
import { extractErrorMessage } from '../../lib/errorMessage'
import { matchesKeyword, normalizeKeyword } from '../../lib/keywordSearch'
import ModelConfigCard from '../ModelConfigCard'
import ModelConfigForm from '../ModelConfigForm'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Skeleton } from '../ui/skeleton'
import type { ModelConfig, ModelConfigInput } from '@shared/model-config/types'
import type { ModelEditorState, ModelSettingsProps } from './types'

/** 列表加载骨架数量：与默认窗口下可见的卡片列数一致 */
const SKELETON_COUNT = 3

/** 模型设置分区：模型卡片列表 + 新建/编辑表单 */
export default function ModelSettings({ onOpenImport }: ModelSettingsProps): React.JSX.Element {
  const [configs, setConfigs] = useState<ModelConfig[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [editor, setEditor] = useState<ModelEditorState>(null)
  const [deletingAll, setDeletingAll] = useState(false)
  const [query, setQuery] = useState('')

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
      }
      setEditor(null)
      setError(null)
    },
    [editor]
  )

  const handleDelete = useCallback(async (config: ModelConfig): Promise<void> => {
    setError(null)
    try {
      const deleted = await window.api.deleteModelConfig(config.id)
      if (deleted) {
        setConfigs((prev) => prev.filter((item) => item.id !== config.id))
      }
    } catch (reason) {
      setError(extractErrorMessage(reason))
    }
  }, [])

  /** 一键删除全部模型：确认框由主进程弹出，取消时保留当前列表 */
  const handleDeleteAll = useCallback(async (): Promise<void> => {
    if (deletingAll) {
      return
    }
    setError(null)
    setDeletingAll(true)
    try {
      if (await window.api.deleteAllModelConfigs()) {
        setConfigs([])
      }
    } catch (reason) {
      setError(extractErrorMessage(reason))
    } finally {
      setDeletingAll(false)
    }
  }, [deletingAll])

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
              onChange={(event) => setQuery(event.target.value)}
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
                onClick={() => setQuery('')}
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
          <Button type="button" variant="outline" onClick={() => setQuery('')}>
            <X />
            清空搜索
          </Button>
        </div>
      ) : (
        <div className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
          {visibleConfigs.map((config) => (
            <ModelConfigCard
              key={config.id}
              config={config}
              onEdit={(target) => setEditor({ mode: 'edit', config: target })}
              onDelete={handleDelete}
            />
          ))}
        </div>
      )}
    </div>
  )
}
