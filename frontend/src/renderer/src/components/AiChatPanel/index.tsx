import { useCallback, useState } from 'react'
import { Bot, ChevronDown, Loader2 } from 'lucide-react'
import type { AiAttachment } from '@shared/ai/types'
import AiComposer from '../AiComposer'
import AiMessageList from '../AiMessageList'
import AiQueueDock from '../AiQueueDock'
import AiSubagentList from '../AiSubagentList'
import SessionChangesPanel from '../SessionChangesPanel'
import SubagentChatView from '../SubagentChatView'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../ui/sheet'
import { useAiChat } from '../../hooks/useAiChat'
import type { AiChatPanelProps } from './types'

/**
 * 一个会话的对话区：消息列表 + 输入区。
 *
 * 由父级用 `key={sessionId}` 挂载：切换会话时整体重建，
 * 历史载入与实时事件都天然只作用于当前会话，无需在组件内重置状态。
 */
export default function AiChatPanel({
  sessionId,
  cwd,
  disabled,
  emptyHint,
  onUserSend,
  onCreateSession,
  attachments,
  onRemoveAttachment,
  onAttachAttachment,
  onAttachmentsSent,
  onOpenFile,
  onOpenChange,
  reviewsVersion
}: AiChatPanelProps): React.JSX.Element {
  const {
    messages,
    running,
    subagents,
    error,
    usage,
    send,
    enqueue,
    pending,
    steerQueued,
    removeQueued,
    restoreDraft,
    consumeRestoreDraft,
    answerQuestion,
    abort,
    compact
  } = useAiChat(sessionId, cwd)
  /** AI 面板自身作为抽屉的覆盖范围：抽屉只盖住面板，不铺满整个应用窗口 */
  const [panelElement, setPanelElement] = useState<HTMLDivElement | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [selectedSubagentId, setSelectedSubagentId] = useState<string | null>(null)
  const selectedSubagent =
    selectedSubagentId === null
      ? null
      : (subagents.find((subagent) => subagent.sessionId === selectedSubagentId) ?? null)
  const subagentsRunning = subagents.filter((subagent) => subagent.status === 'running').length

  /** 打开顶部子智能体抽屉：只弹出列表，当前查看项保持不变 */
  const openSubagentDrawer = useCallback((): void => {
    setDrawerOpen(true)
  }, [])

  /** 在顶部抽屉里选一项：把主会话面板切到主智能体或对应子智能体，并收起抽屉 */
  const handleSelectSubagent = useCallback((id: string | null): void => {
    setSelectedSubagentId(id)
    setDrawerOpen(false)
  }, [])
  // 队列条只列排队的消息；插话直接以气泡出现在对话末尾
  const queued = pending.filter((item) => item.mode === 'queue')
  const pendingSteers = pending.filter((item) => item.mode === 'steer')

  const handleSend = useCallback(
    (text: string, modelConfigId: number, attachments: readonly AiAttachment[]): void => {
      onUserSend(text)
      send(text, modelConfigId, attachments)
      onAttachmentsSent()
    },
    [onAttachmentsSent, onUserSend, send]
  )

  /** 生成中排队：等这一轮结束后作为独立的一轮发送 */
  const handleQueue = useCallback(
    (text: string, attachments: readonly AiAttachment[]): void => {
      onUserSend(text)
      enqueue(text, attachments, 'queue')
      onAttachmentsSent()
    },
    [enqueue, onAttachmentsSent, onUserSend]
  )

  /** 生成中插话：并进当前这一轮，不新开一轮、不打断已经流出的内容 */
  const handleSteer = useCallback(
    (text: string, attachments: readonly AiAttachment[]): void => {
      onUserSend(text)
      enqueue(text, attachments, 'steer')
      onAttachmentsSent()
    },
    [enqueue, onAttachmentsSent, onUserSend]
  )

  /** 空草稿时 Cmd/Ctrl+Enter：把所有排队消息一次插进当前这一轮 */
  const handleSteerQueued = useCallback((): void => {
    void steerQueued()
  }, [steerQueued])

  return (
    <div ref={setPanelElement} className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {selectedSubagent !== null ? (
          <SubagentChatView
            key={selectedSubagent.sessionId}
            info={selectedSubagent}
            cwd={cwd}
            onBack={() => setSelectedSubagentId(null)}
            onSwitch={openSubagentDrawer}
            onOpenFile={onOpenFile}
          />
        ) : (
          <>
            {subagents.length > 0 ? (
              <button
                type="button"
                className="flex h-8 w-full shrink-0 cursor-pointer items-center gap-1.5 border-b border-line px-2 text-left text-[11px] text-dim transition-colors hover:bg-hover/40 hover:text-fg"
                aria-label={`查看子智能体，共 ${subagents.length} 个`}
                title="从顶部展开子智能体列表，选择后在此面板查看它的思考与工具过程"
                onClick={openSubagentDrawer}
              >
                <Bot className="size-3.5 shrink-0" />
                <span className="shrink-0">主智能体</span>
                <span className="shrink-0 text-dim/60" aria-hidden>
                  /
                </span>
                <span className="shrink-0 font-mono text-[11px] text-fg">子智能体</span>
                <span className="min-w-0 flex-1 truncate text-[11px] text-dim">
                  {subagents.length} 个
                  {subagentsRunning > 0 ? ` · 运行中 ${subagentsRunning}` : ' · 查看思考过程'}
                </span>
                {subagentsRunning > 0 ? (
                  <Loader2 className="size-3 shrink-0 animate-spin text-fg" />
                ) : null}
                <span className="inline-flex shrink-0 items-center gap-0.5 rounded-[3px] px-1 py-0.5 text-[11px] text-dim">
                  切换
                  <ChevronDown className="size-3" />
                </span>
              </button>
            ) : null}
            <AiMessageList
              messages={messages}
              running={running}
              subagentsRunning={subagentsRunning}
              error={error}
              pendingSteers={pendingSteers}
              emptyHint={emptyHint}
              cwd={cwd}
              onAnswerQuestion={answerQuestion}
              onOpenFile={onOpenFile}
            />
            <SessionChangesPanel
              messages={messages}
              cwd={cwd}
              sessionId={sessionId}
              reviewsVersion={reviewsVersion}
              onOpenChange={onOpenChange}
            />
          </>
        )}
      </div>
      {selectedSubagent === null ? (
        <>
          <AiQueueDock
            items={queued}
            running={running}
            onSteer={steerQueued}
            onRemove={removeQueued}
          />
          <AiComposer
            disabled={disabled}
            running={running}
            backgroundRunning={subagentsRunning > 0}
            usage={usage}
            projectPath={cwd}
            canCreateSession={cwd !== null}
            onCreateSession={onCreateSession}
            attachments={attachments}
            onRemoveAttachment={onRemoveAttachment}
            onAttachAttachment={onAttachAttachment}
            onOpenFile={onOpenFile}
            onSend={handleSend}
            onQueue={handleQueue}
            onSteer={handleSteer}
            onSteerQueued={handleSteerQueued}
            queuedCount={queued.length}
            restoreDraft={restoreDraft}
            onRestoreDraftConsumed={consumeRestoreDraft}
            onAbort={abort}
            onCompact={sessionId === null ? undefined : compact}
          />
        </>
      ) : null}
      <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
        <SheetContent
          container={panelElement}
          side="top"
          className="max-h-[60vh] gap-0 border-b border-line bg-base p-0"
        >
          <div className="flex min-h-0 flex-col">
            <SheetHeader className="shrink-0 gap-1 border-b border-line px-3 py-2 pr-10 text-left">
              <SheetTitle className="flex items-center gap-1.5 text-[13px] font-medium text-fg">
                <Bot className="size-4 shrink-0 text-dim" />
                子智能体
                <span className="font-mono text-[11px] text-dim/80">{subagents.length}</span>
              </SheetTitle>
              <SheetDescription className="text-[11px] text-dim">
                选择后会在下方主会话面板展示它的任务处理进度
              </SheetDescription>
            </SheetHeader>
            <AiSubagentList
              subagents={subagents}
              activeId={selectedSubagentId}
              onSelect={handleSelectSubagent}
            />
          </div>
        </SheetContent>
      </Sheet>
    </div>
  )
}
