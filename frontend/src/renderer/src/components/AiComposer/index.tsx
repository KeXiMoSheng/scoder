import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowRight, Folder, Square, X } from 'lucide-react'
import { DEFAULT_CONTEXT_WINDOW } from '@shared/ai/context'
import { attachmentKey } from '@shared/ai/attachments'
import type { ModelConfig } from '@shared/model-config/types'
import AiContextUsage from '../AiContextUsage'
import FileRow from '../FileRow'
import ModelSelector from '../ModelSelector'
import { Textarea } from '../ui/textarea'
import { attachmentLabel, attachmentLineLabel } from '../../lib/aiAttachment'
import { attachmentsFromImages, clipboardImageFiles } from '../../lib/clipboardImage'
import { basename } from '../../lib/filePath'
import type { ModelCallSettingsValue } from '../ModelCallSettings/types'
import type { AiComposerProps } from './types'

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
 */
export default function AiComposer({
  disabled = false,
  running = false,
  usage,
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
        reasoningEffort: settings.reasoningEffort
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
      <Textarea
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
              : '输入消息，Enter 发送，Shift+Enter 换行；可直接粘贴图片'
        }
        value={value}
        disabled={disabled}
        onChange={(event) => setValue(event.target.value)}
        onPaste={handlePaste}
        onKeyDown={(event) => {
          // 停在心里觉得不对的时候手不用离开键盘：Esc 等价于点停止键
          if (event.key === 'Escape' && running && onAbort) {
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
          <AiContextUsage
            usage={displayUsage}
            canCreate={canCreateSession}
            onCreateSession={onCreateSession}
            onCompact={onCompact}
          />
          {running && onAbort ? (
            <>
              {/* 生成中发送键不消失：它现在是「排队发送」，插话走 Ctrl/Cmd+Enter */}
              {onQueue === undefined ? null : (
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
              )}
              <button
                type="button"
                className={STOP_BUTTON_CLASS}
                aria-label="停止生成"
                title="停止生成（Esc）"
                onClick={onAbort}
              >
                <Square className="size-3 fill-current" strokeWidth={0} />
              </button>
            </>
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
        </div>
      </div>
    </div>
  )
}
