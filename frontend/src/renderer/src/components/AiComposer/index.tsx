import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowRight, Folder, Loader2, Square, X } from 'lucide-react'
import { DEFAULT_CONTEXT_WINDOW } from '@shared/ai/context'
import { attachmentKey } from '@shared/ai/attachments'
import type { ModelConfig } from '@shared/model-config/types'
import type { SkillView } from '@shared/skills/types'
import AiContextUsage from '../AiContextUsage'
import FileRow from '../FileRow'
import ModelSelector from '../ModelSelector'
import { Textarea } from '../ui/textarea'
import { attachmentLabel, attachmentLineLabel } from '../../lib/aiAttachment'
import { attachmentsFromImages, clipboardImageFiles } from '../../lib/clipboardImage'
import { basename } from '../../lib/filePath'
import { previewSkillDescription } from '../../lib/skillPreview'
import type { ModelCallSettingsValue } from '../ModelCallSettings/types'
import type { AiComposerProps, SkillMenuState } from './types'

/** 光标前是否正好是一个 `/命令名` 片段：只在行首或空白之后触发 */
function skillMenuAt(text: string, caret: number, path: string | null): SkillMenuState | null {
  const before = text.slice(0, caret)
  const match = /(^|\s)\/([a-z0-9-]*)$/.exec(before)
  if (match === null) {
    return null
  }
  const query = match[2] ?? ''
  return { path, query, start: before.length - query.length - 1, end: caret, active: 0 }
}

/** 命令候选的匹配口径：名字或摘要里包含输入片段（大小写不敏感） */
function matchesSkillQuery(view: SkillView, query: string): boolean {
  if (query.length === 0) {
    return true
  }
  const needle = query.toLowerCase()
  return view.name.toLowerCase().includes(needle) || view.description.toLowerCase().includes(needle)
}

/**
 * 发送按钮：绿底方块 + 黑色前进箭头，输入为空或无会话时禁用。
 * 由右侧工具组固定在行尾，左侧留给模型选择器与上下文用量入口。
 */
const SEND_BUTTON_CLASS =
  'inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md border-none bg-[#3fb950] p-0 text-[#0b0f14] transition-[filter] hover:brightness-110 disabled:cursor-default disabled:opacity-40'

/**
 * 停止按钮：生成中用同一位置、同一尺寸替换发送键，避免光标与视线跳动。
 * 用中性色而不是红色——停止是正常操作，不是危险动作。
 */
const STOP_BUTTON_CLASS =
  'inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md border border-line bg-elevated p-0 text-fg transition-colors hover:bg-hover'

/**
 * AI 输入区：多行输入框 + 底部状态栏（左模型选择器、右发送按钮）。
 * Enter 发送、Shift+Enter 换行；输入法组合输入期间的 Enter 不触发发送。
 * 生成中发送键变成停止键，Esc 等价于点击停止（焦点在输入框时）。
 * 输入 `/` 打开技能命令菜单：只列当前工作区已安装且启用的技能，
 * 选中后草稿里落成 `/名字 `，主进程据此在发送时直接下发该技能的正文。
 */
export default function AiComposer({
  disabled = false,
  running = false,
  backgroundRunning = false,
  usage,
  projectPath,
  canCreateSession,
  onCreateSession,
  attachments,
  onRemoveAttachment,
  onAttachAttachment,
  onOpenFile,
  onSend,
  onQueue,
  onSteer,
  onSteerQueued,
  queuedCount = 0,
  restoreDraft,
  onRestoreDraftConsumed,
  onAbort,
  onCompact
}: AiComposerProps): React.JSX.Element {
  const [value, setValue] = useState('')
  // 粘贴被拒绝时的一句话提示：不弹窗，就地说明原因
  const [attachError, setAttachError] = useState<string | null>(null)
  const [models, setModels] = useState<ModelConfig[]>([])
  const [selectedModelId, setSelectedModelId] = useState<number | null>(null)
  // `/` 命令菜单：清单与菜单都记着所属工作区，切项目后旧数据自动失效
  const [skillCache, setSkillCache] = useState<{
    path: string | null
    views: SkillView[]
  } | null>(null)
  const [skillMenuState, setSkillMenu] = useState<SkillMenuState | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  // 模型列表与上次选中的模型都来自本地数据库；任一读取失败都不阻塞输入。
  // 记录的模型已被删除时回落到列表第一个，并把回落结果写回数据库。
  useEffect(() => {
    let active = true
    Promise.all([
      window.api.listModelConfigs(),
      window.api.getSelectedModelConfigId().catch(() => null)
    ])
      .then(([list, saved]) => {
        if (!active) {
          return
        }
        setModels(list)
        const storedValid = saved !== null && list.some((model) => model.id === saved)
        const resolved = storedValid ? saved : (list[0]?.id ?? null)
        setSelectedModelId(resolved)
        if (resolved !== null && resolved !== saved) {
          window.api.saveSelectedModelConfigId(resolved).catch(() => undefined)
        }
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  // 用户切换模型时立即记住选择，下次打开对话框直接恢复
  const handleModelChange = useCallback((id: number): void => {
    setSelectedModelId(id)
    window.api.saveSelectedModelConfigId(id).catch(() => undefined)
  }, [])

  // 切项目后旧清单与旧菜单都不再属于当前工作区：按路径比对直接失效，不必在 effect 里清状态
  const skillViews =
    skillCache !== null && skillCache.path === projectPath ? skillCache.views : null
  const skillMenu =
    skillMenuState !== null && skillMenuState.path === projectPath ? skillMenuState : null

  /**
   * 读取已启用的技能；失败按空清单处理，不阻塞输入。
   * 菜单刚打开时强制刷新一次：设置页可能刚导入或启用了技能，不该等到切项目才可见。
   */
  const loadSkillViews = useCallback(
    (force = false): void => {
      if (!force && skillViews !== null) {
        return
      }
      window.api
        .listSkills(projectPath)
        .then((list) =>
          // 被同名项目技能压住的用户级条目不进菜单：它不会被加载，列出来只会误导
          setSkillCache({
            path: projectPath,
            views: list.filter((view) => view.enabled && view.shadowed !== true)
          })
        )
        .catch(() => setSkillCache({ path: projectPath, views: [] }))
    },
    [projectPath, skillViews]
  )

  /** 选中一个技能：把触发中的 `/片段` 换成 `/名字 `，光标落到其后 */
  const pickSkill = useCallback((menu: SkillMenuState, name: string): void => {
    const insert = `/${name} `
    setValue((current) => `${current.slice(0, menu.start)}${insert}${current.slice(menu.end)}`)
    setSkillMenu(null)
    // 等新值写进 textarea 再定位光标，否则会被重置到末尾
    requestAnimationFrame(() => {
      const textarea = textareaRef.current
      if (textarea === null) {
        return
      }
      const caret = menu.start + insert.length
      textarea.focus()
      textarea.setSelectionRange(caret, caret)
    })
  }, [])

  // 候选按当前输入片段过滤；菜单打开时高亮下标可能超出，用前夹到范围内
  const skillCandidates =
    skillMenu === null || skillViews === null
      ? []
      : skillViews.filter((view) => matchesSkillQuery(view, skillMenu.query))
  const activeSkillIndex =
    skillMenu === null || skillCandidates.length === 0
      ? 0
      : Math.min(skillMenu.active, skillCandidates.length - 1)

  // 保存单个模型的窗口与思考深度：落库后同步本地列表，切回该模型立即生效
  const handleSaveCallSettings = useCallback(
    async (id: number, settings: ModelCallSettingsValue): Promise<void> => {
      const model = models.find((item) => item.id === id)
      if (!model) {
        return
      }
      const saved = await window.api.updateModelConfig(id, {
        providerName: model.providerName,
        baseUrl: model.baseUrl,
        displayName: model.displayName,
        modelName: model.modelName,
        apiKey: model.apiKey,
        contextWindow: settings.contextWindow,
        reasoningEffort: settings.reasoningEffort,
        teamEnabled: settings.teamEnabled
      })
      setModels((previous) => previous.map((item) => (item.id === saved.id ? saved : item)))
    },
    [models]
  )

  const selectedModel = models.find((model) => model.id === selectedModelId) ?? null
  // 用量百分比跟随当前模型配置的窗口：切换模型后不必等下一次调用就能看到新口径
  const displayUsage = usage
    ? {
        usedTokens: usage.usedTokens,
        limitTokens: selectedModel?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
      }
    : null

  // 粘贴的图片与文件、目录、选中行走同一套标签行；图片在发送前还没有可打开的文件
  const imageCount = attachments.filter((attachment) => attachment.kind === 'image').length
  // 只发图片、不写文字也允许；两者都为空才算没内容。
  // 生成中不再禁止发送：Enter 排队等下一轮，Ctrl/Cmd+Enter 插进当前这一轮。
  // 没有可用模型时同样发不了：主进程按 modelConfigId 读密钥
  const hasContent = value.trim().length > 0 || imageCount > 0
  // 生成中默认排队（Enter / 发送键），插话走 Ctrl/Cmd+Enter，与 DSH 的忙碌态口径一致
  const canSubmitWhileRunning = running && (onQueue !== undefined || onSteer !== undefined)
  const canSend =
    hasContent && !disabled && selectedModelId !== null && (!running || canSubmitWhileRunning)

  /** @param mode 空闲时忽略，直接开新一轮；生成中区分排队与插话 */
  const sendNow = useCallback(
    (mode: 'queue' | 'steer'): void => {
      const text = value.trim()
      if ((text.length === 0 && imageCount === 0) || disabled || selectedModelId === null) {
        return
      }
      if (!running) {
        onSend(text, selectedModelId, attachments)
      } else if (mode === 'steer') {
        if (onSteer === undefined) {
          return
        }
        onSteer(text, attachments)
      } else {
        if (onQueue === undefined) {
          return
        }
        onQueue(text, attachments)
      }
      setValue('')
      setAttachError(null)
    },
    [attachments, disabled, imageCount, onQueue, onSend, onSteer, running, selectedModelId, value]
  )

  const submit = useCallback((): void => {
    sendNow('queue')
  }, [sendNow])

  // 未送达的插话被退回：放回草稿而不是无声消失。
  // 只认 id，同一条文本不会在每次渲染时被重复追加。
  const restoredRef = useRef(0)
  useEffect(() => {
    if (restoreDraft === undefined || restoreDraft === null) {
      return
    }
    if (restoredRef.current === restoreDraft.id) {
      return
    }
    restoredRef.current = restoreDraft.id
    setValue((previous) =>
      previous.trim().length === 0 ? restoreDraft.text : `${previous}\n\n${restoreDraft.text}`
    )
    onRestoreDraftConsumed?.()
  }, [onRestoreDraftConsumed, restoreDraft])

  /**
   * 粘贴：剪贴板里有图片就转成附件，没有就交给输入框的默认粘贴。
   * preventDefault 必须同步调用，否则浏览器会先把图片当成文本/文件粘进来。
   */
  const handlePaste = useCallback(
    (event: React.ClipboardEvent<HTMLTextAreaElement>): void => {
      const files = clipboardImageFiles(event.nativeEvent)
      if (files.length === 0) {
        return
      }
      event.preventDefault()
      void attachmentsFromImages(files, imageCount).then(
        (result) => {
          if (result.error !== undefined) {
            setAttachError(result.error)
            return
          }
          setAttachError(null)
          for (const attachment of result.attachments) {
            onAttachAttachment(attachment)
          }
        },
        (error: unknown) => {
          setAttachError(error instanceof Error ? error.message : String(error))
        }
      )
    },
    [imageCount, onAttachAttachment]
  )

  return (
    <div className="shrink-0 border-t border-line p-2">
      {attachments.length > 0 ? (
        <div className="mb-1.5 flex flex-wrap gap-1" aria-label="已附加的上下文">
          {attachments.map((attachment) => {
            const lineLabel = attachmentLineLabel(attachment)
            const content = (
              <>
                <FileRow
                  name={basename(attachment.path)}
                  icon={
                    attachment.kind === 'directory' ? (
                      <Folder className="size-3.5 fill-current text-[#dcb67a]" />
                    ) : undefined
                  }
                  className="gap-1"
                />
                {lineLabel ? (
                  <span className="ml-0.5 shrink-0 text-[10px] text-dim">{lineLabel}</span>
                ) : null}
              </>
            )
            // 目录与还没保存的图片没有可打开的文件：只展示 + 移除，不做跳转
            const openable =
              attachment.kind !== 'directory' &&
              (attachment.kind !== 'image' || attachment.image?.previewPath !== undefined)
            const openTarget =
              attachment.kind === 'image' ? attachment.image?.previewPath : attachment.path
            return (
              <span
                key={attachmentKey(attachment)}
                className="inline-flex h-5 max-w-[220px] items-center rounded-[3px] border border-line bg-elevated pl-1.5 text-[12px] leading-5 text-fg"
              >
                {openable && openTarget !== undefined ? (
                  <button
                    type="button"
                    className="inline-flex min-w-0 cursor-pointer items-center border-none bg-transparent p-0 text-inherit transition-opacity hover:opacity-80"
                    aria-label={`打开 ${basename(attachment.path)}`}
                    title={`打开 ${openTarget}`}
                    onClick={() => onOpenFile(openTarget)}
                  >
                    {content}
                  </button>
                ) : (
                  <span className="min-w-0 truncate" title={attachment.path}>
                    {content}
                  </span>
                )}
                {/* 与编辑器标签的关闭按钮同一套交互：悬停出底色，点击只移除自己 */}
                <button
                  type="button"
                  className="relative ml-0.5 inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[3px] border-none bg-transparent p-0 text-dim transition-colors hover:bg-[color-mix(in_srgb,var(--text)_14%,transparent)] hover:text-fg"
                  aria-label={`移除 ${attachmentLabel(attachment)}`}
                  title="移除"
                  onClick={() => onRemoveAttachment(attachment)}
                >
                  <X className="size-2.5" />
                </button>
              </span>
            )
          })}
        </div>
      ) : null}
      {attachError === null ? null : (
        <p className="m-0 mb-1.5 text-[11px] leading-[1.6] text-danger">{attachError}</p>
      )}
      <div className="relative">
        {skillMenu === null ? null : (
          <div className="absolute bottom-full left-0 z-20 mb-1 w-full overflow-hidden rounded-md border border-line bg-elevated shadow-lg">
            <div className="flex items-center justify-between gap-2 border-b border-line px-2 py-1 text-[10px] text-dim">
              <span>技能命令：插入 /名字 后随消息发送</span>
              <span>↑↓ 选择 · Enter 插入 · Esc 关闭</span>
            </div>
            {skillCandidates.length === 0 ? (
              <p className="m-0 px-2 py-2 text-[11px] leading-[1.6] text-dim">
                {skillViews === null
                  ? '正在读取技能…'
                  : '没有匹配的技能：先在设置页「技能」里导入并启用'}
              </p>
            ) : (
              <div className="max-h-56 overflow-y-auto p-1" role="listbox" aria-label="可用技能">
                {skillCandidates.map((view, index) => (
                  <div
                    key={view.name}
                    role="option"
                    aria-selected={index === activeSkillIndex}
                    className={`flex cursor-pointer items-baseline gap-2 rounded-[3px] px-2 py-1 text-[12px] leading-[1.6] transition-colors ${
                      index === activeSkillIndex ? 'bg-hover text-fg' : 'text-fg hover:bg-hover'
                    }`}
                    title={view.description}
                    // 按下时保住输入框焦点：点候选不该先触发 blur 再抢回来
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setSkillMenu({ ...skillMenu, active: index })}
                    onClick={() => pickSkill(skillMenu, view.name)}
                  >
                    <span className="shrink-0 font-mono">/{view.name}</span>
                    <span className="min-w-0 truncate text-dim">
                      {previewSkillDescription(view.description)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        <Textarea
          ref={textareaRef}
          className="max-h-40 min-h-[64px] resize-none bg-base text-[13px] focus-visible:border-accent-hover"
          placeholder={
            disabled
              ? '先新建一个会话'
              : running
                ? onQueue === undefined
                  ? '正在生成，可点右侧停止'
                  : !hasContent && queuedCount > 0
                    ? `Ctrl/Cmd+Enter 把 ${queuedCount} 条排队消息一起插话发送`
                    : '生成中：Enter 排队，Ctrl/Cmd+Enter 插话，Esc 停止'
                : backgroundRunning
                  ? '子智能体后台运行中：Enter 发送新消息，Esc 停止子智能体'
                  : '输入消息，Enter 发送，Shift+Enter 换行；输入 / 选择技能'
          }
          value={value}
          disabled={disabled}
          onChange={(event) => {
            const next = event.target.value
            setValue(next)
            const menu = skillMenuAt(next, event.target.selectionStart ?? next.length, projectPath)
            setSkillMenu(menu)
            if (menu !== null) {
              // 刚敲下触发词时重新读一次清单，继续输入则用已有缓存过滤
              loadSkillViews(skillMenu === null)
            }
          }}
          onPaste={handlePaste}
          onKeyDown={(event) => {
            // 命令菜单打开时先接管方向键与确认键：Enter 是「插入技能」而不是「发送」
            if (skillMenu !== null) {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                if (skillCandidates.length > 0) {
                  const delta = event.key === 'ArrowDown' ? 1 : -1
                  const active =
                    (activeSkillIndex + delta + skillCandidates.length) % skillCandidates.length
                  setSkillMenu({ ...skillMenu, active })
                }
                return
              }
              if (event.key === 'Enter' || event.key === 'Tab') {
                const picked = skillCandidates[activeSkillIndex]
                if (picked !== undefined && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  pickSkill(skillMenu, picked.name)
                  return
                }
                // 没有候选时让 Enter 继续走原来的发送逻辑
                setSkillMenu(null)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                setSkillMenu(null)
                return
              }
            }
            // 停在心里觉得不对的时候手不用离开键盘：Esc 等价于点停止键
            if (event.key === 'Escape' && (running || backgroundRunning) && onAbort) {
              event.preventDefault()
              onAbort()
              return
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              // 生成中：Ctrl/Cmd+Enter 是插话；空草稿时把排队消息全部插进去
              if (running && (event.ctrlKey || event.metaKey)) {
                if (value.trim().length === 0 && imageCount === 0) {
                  onSteerQueued?.()
                } else {
                  sendNow('steer')
                }
                return
              }
              submit()
            }
          }}
        />
      </div>
      {/* 状态栏：左侧模型选择器，右侧上下文用量与发送键 */}
      <div className="mt-2 flex items-center gap-2">
        {/* 模型选择器：列表单选，行内铅笔按钮在列表左侧展开调用设置浮层 */}
        <ModelSelector
          models={models}
          selectedModelId={selectedModelId}
          onSelect={handleModelChange}
          onUpdateModel={handleSaveCallSettings}
        />
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {!running && backgroundRunning ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-dim">
              <Loader2 className="size-3 animate-spin" />
              子智能体运行中
            </span>
          ) : null}
          <AiContextUsage
            usage={displayUsage}
            canCreate={canCreateSession}
            onCreateSession={onCreateSession}
            onCompact={onCompact}
          />
          {running && onAbort !== undefined ? (
            // 生成中发送键不消失：它现在是「排队发送」，插话走 Ctrl/Cmd+Enter
            onQueue === undefined ? null : (
              <button
                type="button"
                className={SEND_BUTTON_CLASS}
                aria-label="排队发送"
                title="排队发送（Enter）；插话发送（Ctrl/Cmd+Enter）"
                disabled={!canSend}
                onClick={submit}
              >
                <ArrowRight className="size-4" strokeWidth={2.5} />
              </button>
            )
          ) : (
            <button
              type="button"
              className={SEND_BUTTON_CLASS}
              aria-label="发送消息"
              title="发送（Enter）"
              disabled={!canSend}
              onClick={submit}
            >
              <ArrowRight className="size-4" strokeWidth={2.5} />
            </button>
          )}
          {onAbort !== undefined && (running || backgroundRunning) ? (
            <button
              type="button"
              className={STOP_BUTTON_CLASS}
              aria-label={running ? '停止生成' : '停止后台子智能体'}
              title={running ? '停止生成（Esc）' : '停止后台子智能体（Esc）'}
              onClick={onAbort}
            >
              <Square className="size-3 fill-current" strokeWidth={0} />
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
