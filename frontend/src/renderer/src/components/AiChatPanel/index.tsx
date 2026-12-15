import { useCallback } from 'react'
import type { AiAttachment } from '@shared/ai/types'
import AiComposer from '../AiComposer'
import AiMessageList from '../AiMessageList'
import AiQueueDock from '../AiQueueDock'
import SessionChangesPanel from '../SessionChangesPanel'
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
    <>
      <AiMessageList
        messages={messages}
        running={running}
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
      <AiQueueDock items={queued} running={running} onSteer={steerQueued} onRemove={removeQueued} />
      <AiComposer
        disabled={disabled}
        running={running}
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
  )
}
