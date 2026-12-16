import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Pencil, Search, X } from 'lucide-react'
import { formatContextWindow } from '@shared/ai/context'
import type { ModelConfig } from '@shared/model-config/types'
import { matchesKeyword, normalizeKeyword } from '../../lib/keywordSearch'
import { cn } from '../../lib/utils'
import { CallSettingsFields } from '../ModelCallSettings'
import { Button } from '../ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import type { ModelSelectorProps } from './types'

/** 模型列表的高度上限：模型再多也只在列表内滚动，不占满屏幕 */
const LIST_MAX_HEIGHT = 'min(20rem,var(--radix-popover-content-available-height))'

/** 模型行右侧摘要：消耗倍率 窗口 · 思考深度（倍率由一键导入提供，缺失时只显示后两项） */
function callSummary(model: ModelConfig): string {
  const usage = `${formatContextWindow(model.contextWindow)} · ${model.reasoningEffort}`
  return model.credits ? `${model.credits} ${usage}` : usage
}

/**
 * 模型选择器：带搜索的单选列表。
 * 列表限制高度并独立滚动，搜索框固定在列表上方；每行右侧的铅笔按钮打开该模型的
 * 调用设置，浮层悬空在模型列表左侧，不占位、不挤压列表。
 */
export default function ModelSelector({
  models,
  selectedModelId,
  onSelect,
  onUpdateModel
}: ModelSelectorProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  // 键盘与鼠标共用的高亮行；Enter 选中它，鼠标划过时跟随
  const [highlighted, setHighlighted] = useState(0)
  const [settingsModelId, setSettingsModelId] = useState<number | null>(null)
  // 设置浮层 Portal 在 body：Popover 判定「点击/焦点在外部」时要放行它，否则一操作设置整个列表就关了
  const settingsContentRef = useRef<HTMLDivElement>(null)
  // 模型列表本体：用来把设置浮层的右边缘对齐到列表左边缘
  const contentRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const [settingsOffset, setSettingsOffset] = useState(0)
  const listboxId = useId()

  const selectedModel = models.find((model) => model.id === selectedModelId) ?? null

  // 检索口径来自 lib/keywordSearch：与历史会话、模型设置共用同一份实现
  const keyword = normalizeKeyword(query)
  const visibleModels = useMemo(
    () =>
      keyword.length === 0
        ? models
        : models.filter((model) => matchesKeyword([model.displayName, model.modelName], keyword)),
    [keyword, models]
  )
  // 过滤后列表可能变短：高亮行收敛到最后一个可见项，避免指向不存在的行
  const activeIndex =
    visibleModels.length === 0 ? -1 : Math.min(highlighted, visibleModels.length - 1)
  const activeModel = activeIndex >= 0 ? visibleModels[activeIndex] : undefined

  // side="left" 时浮层右边缘距锚点左边缘的偏移：锚点到列表左边缘的距离再加 6px，
  // 让浮层右边缘与列表左边缘之间留出一道缝
  const measureSettingsAnchor = (trigger: HTMLElement): void => {
    const contentRect = contentRef.current?.getBoundingClientRect()
    if (!contentRect) {
      return
    }
    const triggerRect = trigger.getBoundingClientRect()
    setSettingsOffset(Math.max(0, Math.round(triggerRect.left - contentRect.left) + 6))
  }

  const handleOpenChange = (next: boolean): void => {
    setOpen(next)
    if (!next) {
      setSettingsModelId(null)
      setQuery('')
      return
    }
    // 打开时把高亮落在当前模型上，滚动也跟着它走
    const index = models.findIndex((model) => model.id === selectedModelId)
    setHighlighted(index >= 0 ? index : 0)
  }

  const handleSelect = (id: number): void => {
    onSelect(id)
    handleOpenChange(false)
  }

  // 高亮行始终留在可视区内：打开时定位到当前模型，方向键移动时跟随滚动。
  // 浮层内容经 Portal 延迟一帧挂载，等到下一帧再量位置，首次打开也能滚到位。
  useEffect(() => {
    if (!open) {
      return
    }
    const frame = requestAnimationFrame(() => {
      const item = listRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
      item?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [open, keyword, activeIndex])

  const moveHighlight = (step: -1 | 1): void => {
    if (visibleModels.length === 0) {
      return
    }
    setHighlighted((current) => {
      const base = Math.min(current, visibleModels.length - 1)
      return (base + step + visibleModels.length) % visibleModels.length
    })
  }

  /** 搜索词变化：回到第一条结果，并收掉可能还开着的调用设置浮层 */
  const changeQuery = (value: string): void => {
    setQuery(value)
    setHighlighted(0)
    setSettingsModelId(null)
  }

  const isInsideSettings = (target: EventTarget | null): boolean =>
    target instanceof Node && settingsContentRef.current?.contains(target) === true

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-w-0 max-w-full justify-between gap-2 bg-transparent px-2 text-xs font-normal text-fg hover:bg-hover hover:text-fg data-[state=open]:bg-hover"
          aria-label="选择模型"
          disabled={models.length === 0}
          title={
            selectedModel
              ? `${selectedModel.displayName}（${callSummary(selectedModel)}）`
              : '尚未配置模型，请到「设置 → 模型」中添加'
          }
        >
          <span className="truncate">{selectedModel?.displayName ?? '未配置模型'}</span>
          <ChevronDown className="size-3.5 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        side="top"
        align="start"
        sideOffset={6}
        className="flex w-72 flex-col overflow-hidden p-0"
        style={{ maxHeight: LIST_MAX_HEIGHT }}
        onPointerDownOutside={(event) => {
          if (isInsideSettings(event.target)) {
            event.preventDefault()
          }
        }}
        onFocusOutside={(event) => {
          if (isInsideSettings(event.target)) {
            event.preventDefault()
          }
        }}
      >
        {/* 搜索框固定在顶部：列表再长也只在下方滚动，输入时不会跟着跑 */}
        <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-2">
          <Search className="size-3.5 shrink-0 text-dim" aria-hidden="true" />
          <input
            ref={searchRef}
            autoFocus
            role="combobox"
            aria-label="搜索模型"
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={listboxId}
            aria-activedescendant={activeModel ? `${listboxId}-${activeModel.id}` : undefined}
            value={query}
            onChange={(event) => changeQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                moveHighlight(1)
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                moveHighlight(-1)
              } else if (event.key === 'Enter') {
                event.preventDefault()
                if (activeModel) {
                  handleSelect(activeModel.id)
                }
              }
            }}
            placeholder="搜索模型…"
            spellCheck={false}
            autoComplete="off"
            className="h-8 min-w-0 flex-1 bg-transparent font-[inherit] text-[12px] text-fg outline-none placeholder:text-dim"
          />
          {query.length > 0 ? (
            <button
              type="button"
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[3px] border-none bg-transparent p-0 text-dim transition-colors hover:bg-hover hover:text-fg"
              aria-label="清空搜索"
              title="清空搜索"
              onClick={() => {
                changeQuery('')
                searchRef.current?.focus()
              }}
            >
              <X className="size-3" />
            </button>
          ) : null}
        </div>
        <div
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label="模型"
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1"
        >
          {models.length === 0 ? (
            <p className="m-0 px-2 py-3 text-center text-[11px] text-dim">
              尚未配置模型，请到「设置 → 模型」中添加
            </p>
          ) : visibleModels.length === 0 ? (
            <p className="m-0 px-2 py-6 text-center text-[11px] text-dim">
              没有匹配「{query.trim()}」的模型
            </p>
          ) : (
            visibleModels.map((model, index) => {
              const selected = model.id === selectedModelId
              const active = index === activeIndex
              return (
                <div
                  key={model.id}
                  className={cn(
                    'flex items-center gap-0.5 rounded-[3px] pr-0.5 transition-colors',
                    // 选中行用主题链接色的淡底 + 左侧色条，与普通高亮的灰底区分
                    selected &&
                      'bg-[color-mix(in_srgb,var(--link)_14%,transparent)] shadow-[inset_2px_0_0_0_var(--link)]'
                  )}
                  onMouseEnter={() => setHighlighted(index)}
                >
                  <button
                    type="button"
                    id={`${listboxId}-${model.id}`}
                    role="option"
                    aria-selected={selected}
                    data-index={index}
                    className={cn(
                      'flex min-w-0 flex-1 cursor-default items-center gap-1.5 rounded-[3px] py-1.5 pr-1 pl-1.5 text-left transition-colors',
                      active && 'bg-[color-mix(in_srgb,var(--link)_20%,transparent)]'
                    )}
                    onClick={() => handleSelect(model.id)}
                    onFocus={() => setHighlighted(index)}
                  >
                    {/* 固定宽度占位：无论是否选中，文字都从同一列开始 */}
                    <span className="flex size-3.5 shrink-0 items-center justify-center">
                      {selected ? <Check className="size-3.5 text-link" /> : null}
                    </span>
                    <span className="truncate text-[12px] text-fg">{model.displayName}</span>
                    <span className="ml-auto shrink-0 text-[10px] tabular-nums text-dim">
                      {callSummary(model)}
                    </span>
                  </button>
                  {/* 行内编辑按钮：点击后在列表左侧悬空展开该模型的调用设置 */}
                  <DropdownMenu
                    open={settingsModelId === model.id}
                    onOpenChange={(next) => setSettingsModelId(next ? model.id : null)}
                    modal={false}
                  >
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        onClick={(event) => measureSettingsAnchor(event.currentTarget)}
                        className="inline-flex size-6 shrink-0 cursor-default items-center justify-center rounded-[3px] border-none bg-transparent p-0 text-dim transition-colors hover:bg-hover hover:text-fg focus-visible:bg-hover focus-visible:text-fg data-[state=open]:bg-hover data-[state=open]:text-fg"
                        aria-label={`编辑 ${model.displayName} 的调用设置`}
                        title="上下文窗口、思考深度与智能体团队协作"
                      >
                        <Pencil className="size-3" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      ref={settingsContentRef}
                      side="left"
                      align="start"
                      sideOffset={settingsOffset}
                      className="w-48"
                      // modal={false} 的菜单不拦焦点外移：鼠标划过模型列表时列表项会抢走焦点，
                      // 这里兜住，浮层只由点击外部或再点铅笔来关闭
                      onFocusOutside={(event) => event.preventDefault()}
                    >
                      <CallSettingsFields key={model.id} model={model} onSave={onUpdateModel} />
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              )
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
