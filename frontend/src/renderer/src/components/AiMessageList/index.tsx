import { useEffect, useRef, useState } from 'react'
import { Check, Copy, FileDiff, Folder, Loader2 } from 'lucide-react'
import { attachmentKey } from '@shared/ai/attachments'
import type { AiAttachmentView, AiMessageView, ToolFileChange } from '@shared/ai/types'
import AiCompactionCard from '../AiCompactionCard'
import AiQuestionCard from '../AiQuestionCard'
import AiWorkGroupRow from '../AiWorkGroupRow'
import FileRow from '../FileRow'
import GitStatusBadge from '../GitStatusBadge'
import MarkdownPreview from '../MarkdownPreview'
import ReasoningRow from '../ReasoningRow'
import TodoPlan from '../TodoPlan'
import ToolCallRow from '../ToolCallRow'
import { attachmentLineLabel } from '../../lib/aiAttachment'
import { buildAiRenderEntries, type AiRenderEntry } from '../../lib/aiWorkGroups'
import { basename } from '../../lib/filePath'
import { GIT_STATUS_TEXT_CLASS, statusFromChangeCode } from '../../lib/gitStatus'
import type { AiMessageListProps } from './types'

/** 距底部多少像素内视为“停在底部”：新内容到来时继续自动滚动 */
const PIN_THRESHOLD = 48

/**
 * 对话消息列表：用户消息右对齐气泡，助手回复走 MarkdownPreview，
 * 工具调用显示为一行式调用行（状态 + 单行摘要，点击展开），结果按 callId 回填。
 */
export default function AiMessageList({
  messages,
  running,
  subagentsRunning = 0,
  error,
  pendingSteers,
  emptyHint,
  cwd,
  onAnswerQuestion,
  onOpenFile
}: AiMessageListProps): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  // 用户向上翻看历史时不要被新内容拽回底部
  const pinnedRef = useRef(true)

  useEffect(() => {
    const container = scrollRef.current
    if (container && pinnedRef.current) {
      container.scrollTop = container.scrollHeight
    }
  }, [messages, running, error, pendingSteers])

  const handleScroll = (): void => {
    const container = scrollRef.current
    if (!container) {
      return
    }
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight
    pinnedRef.current = distance < PIN_THRESHOLD
  }

  if (messages.length === 0 && !running && error === null && pendingSteers.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <p className="m-0 max-w-[220px] text-center leading-[1.6] text-dim">{emptyHint}</p>
      </div>
    )
  }

  // 最后一张任务清单快照默认展开；更早的快照只留一行进度，避免同一份清单反复铺满对话
  const latestPlanId = messages.findLast(
    (message) =>
      message.kind === 'tool' &&
      message.card?.kind === 'todo' &&
      (message.card.todos?.length ?? 0) > 0
  )?.id

  // 只有最新的用户消息和最新一轮 AI 回复默认展示复制按钮与时间
  const latestUserId = messages.findLast((message) => message.kind === 'user')?.id
  const latestTurnFooterId = messages.findLast((message) => message.kind === 'turn-footer')?.id

  // 已完成的 AI 工作段可以整体收起；正在生成的工作段保持逐条展示
  const entries = buildAiRenderEntries(messages, running)

  // 按消息块分组：每条用户消息单独成组，其余连续条目（工作过程/回复/改动/页脚）合成一组，
  // 这样鼠标移入历史回复块时，该轮的复制按钮与时间才显现
  const groups: AiRenderEntry[][] = []
  for (const entry of entries) {
    const previous = groups[groups.length - 1]
    const previousLast = previous?.[previous.length - 1]
    const entryMessage = entry.type === 'message' ? entry.message : null
    const previousLastMessage = previousLast?.type === 'message' ? previousLast.message : null
    if (
      previous === undefined ||
      entryMessage?.kind === 'user' ||
      previousLastMessage?.kind === 'user' ||
      previousLastMessage?.kind === 'turn-footer'
    ) {
      groups.push([entry])
    } else {
      previous.push(entry)
    }
  }

  const renderMessage = (message: AiMessageView): React.JSX.Element | null => {
    switch (message.kind) {
      case 'user':
        return (
          <UserBubble
            key={message.id}
            text={message.text}
            time={message.time}
            attachments={message.attachments}
            latest={pendingSteers.length === 0 && message.id === latestUserId}
            onOpenFile={onOpenFile}
          />
        )
      case 'assistant':
        return (
          <AssistantMessage
            key={message.id}
            text={message.text}
            interrupted={message.interrupted}
            cwd={cwd}
            onOpenFile={onOpenFile}
          />
        )
      case 'reasoning':
        // 思考过程：与工具行同款的一行摘要，点击展开模型当时的完整推理
        return <ReasoningRow key={message.id} message={message} />
      case 'tool':
        // 询问用户：卡片本身就是交互界面，由 AiQuestionCard 接管；回答后同一张卡回放答案
        if (message.card?.kind === 'question' && (message.card.questions?.length ?? 0) > 0) {
          return (
            <AiQuestionCard
              key={message.id}
              message={message}
              active={running}
              onAnswer={(answers) => onAnswerQuestion(message.callId, answers)}
            />
          )
        }
        // 任务清单换成 Trace 展示；没有清单快照（参数非法 / 失败）时仍走通用工具行
        return message.card?.kind === 'todo' && (message.card.todos?.length ?? 0) > 0 ? (
          <TodoPlan
            // key 带上「是否最新」：新的快照出现时，上一份会重挂载为收起状态
            key={`${message.id}:${message.id === latestPlanId ? 'latest' : 'history'}`}
            message={message}
            defaultExpanded={message.id === latestPlanId}
          />
        ) : (
          <ToolCallRow key={message.id} message={message} cwd={cwd} onOpenFile={onOpenFile} />
        )
      case 'changes':
        return <ChangesSummary key={message.id} files={message.files} onOpenFile={onOpenFile} />
      case 'turn-footer':
        return (
          <TurnFooter
            key={message.id}
            time={message.time}
            text={message.text}
            latest={message.id === latestTurnFooterId}
          />
        )
      case 'compaction':
        return (
          <AiCompactionCard
            key={message.id}
            trigger={message.trigger}
            summary={message.summary}
            shadowedMessages={message.shadowedMessages}
            cwd={cwd}
            onOpenFile={onOpenFile}
          />
        )
      case 'notice':
        return <NoticeCard key={message.id} text={message.text} />
    }
    return null
  }

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="min-h-0 flex-1 overflow-y-auto px-2 py-2"
      role="log"
      aria-live="polite"
    >
      {groups.map((group) => (
        <div
          key={group[0].type === 'message' ? group[0].message.id : group[0].id}
          className="group/turn"
        >
          {group.map((entry) => {
            if (entry.type === 'work-group') {
              return (
                <AiWorkGroupRow key={entry.id} count={entry.count}>
                  {entry.messages.map((message) => renderMessage(message))}
                </AiWorkGroupRow>
              )
            }
            return renderMessage(entry.message)
          })}
        </div>
      ))}
      {running ? (
        <p className="m-0 flex items-center gap-1.5 px-1 py-1 text-[12px] text-dim">
          <Loader2 className="size-3 shrink-0 animate-spin" />
          正在生成…
        </p>
      ) : subagentsRunning > 0 ? (
        <p className="m-0 flex items-center gap-1.5 px-1 py-1 text-[12px] text-dim">
          <Loader2 className="size-3 shrink-0 animate-spin" />
          子智能体运行中（{subagentsRunning}）…
        </p>
      ) : null}
      {/* 与 DSH 一致：插话先以普通用户气泡排在对话末尾，送达后原地变成正式消息 */}
      {pendingSteers.map((item, index) => (
        <div key={`pending-${item.requestId}`}>
          <UserBubble
            text={item.text}
            time={item.time}
            attachments={item.attachments}
            pending
            latest={index === pendingSteers.length - 1}
            onOpenFile={onOpenFile}
          />
        </div>
      ))}
      {error ? (
        <div className="mt-1 mb-2 rounded-md border border-danger/40 bg-danger/10 px-2 py-1.5 text-[12px] leading-[1.5] break-all text-danger">
          {error}
        </div>
      ) : null}
    </div>
  )
}

/**
 * 用户消息：右对齐气泡，保留原始换行；附加的上下文以小标签排在正文下方，
 * 复用文件树的 FileRow，目录与选中行用图标/行号区分。
 */
function UserBubble({
  text,
  time,
  attachments,
  pending,
  latest,
  onOpenFile
}: {
  text: string
  time: number
  attachments?: readonly AiAttachmentView[]
  /** 已插话、还没等到下一步送达：用同样的气泡占位，悬停说明状态 */
  pending?: boolean
  /** 最新一条用户消息默认显示复制按钮与时间，历史消息移入才显示 */
  latest?: boolean
  onOpenFile: (path: string) => void
}): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
      }
    }
  }, [])

  const handleCopy = (): void => {
    if (text.length === 0) {
      return
    }
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true)
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current)
        }
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null
          setCopied(false)
        }, 1500)
      },
      () => undefined
    )
  }

  return (
    <div className="group/user mb-3 flex justify-end">
      <div className="flex max-w-[85%] min-w-0 flex-col items-end">
        <div
          className={`max-w-full rounded-md border border-line bg-elevated px-2.5 py-1.5${pending ? ' opacity-70' : ''}`}
          title={pending ? '插话：等待下一步送达' : undefined}
          aria-label={pending ? '插话，等待送达' : undefined}
        >
          {text.length > 0 ? (
            <p className="m-0 text-[13px] leading-[1.6] break-words whitespace-pre-wrap text-fg">
              {text}
            </p>
          ) : null}
          {attachments && attachments.length > 0 ? (
            <ul className="mt-1.5 flex list-none flex-wrap gap-1 p-0">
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
                      <span className="ml-0.5 shrink-0 text-[10px]">{lineLabel}</span>
                    ) : null}
                  </>
                )
                // 粘贴的图片在这里没有工作区路径：点开的是主进程存下来的图片文件
                const openTarget =
                  attachment.kind === 'image' ? attachment.image?.previewPath : attachment.path
                return (
                  <li
                    key={attachmentKey(attachment)}
                    className="inline-flex h-5 max-w-[220px] items-center rounded-[3px] border border-line bg-base px-1 text-[11px] leading-5 text-dim"
                  >
                    {attachment.kind === 'directory' || openTarget === undefined ? (
                      <span className="min-w-0 truncate" title={attachment.path}>
                        {content}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="inline-flex min-w-0 cursor-pointer items-center border-none bg-transparent p-0 text-inherit transition-colors hover:text-fg"
                        aria-label={`打开 ${basename(attachment.path)}`}
                        title={`打开 ${openTarget}`}
                        onClick={() => onOpenFile(openTarget)}
                      >
                        {content}
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
          ) : null}
        </div>
        {/* 与气泡同宽并右对齐：气泡靠右不被挤偏，页脚也不会超出面板宽度 */}
        <div
          className={`mt-1 flex max-w-full flex-wrap items-center justify-between gap-2 self-stretch px-1 transition-opacity${
            latest === true ? '' : ' opacity-0 group-hover/user:opacity-100'
          }`}
        >
          <span className="shrink-0 font-mono text-[10px] whitespace-nowrap text-dim/80">
            {formatTime(time)}
          </span>
          {text.length > 0 ? (
            <button
              type="button"
              className="flex shrink-0 cursor-pointer items-center gap-1 rounded-[3px] border-none bg-transparent px-1 py-0.5 text-[11px] whitespace-nowrap text-dim transition-colors hover:bg-hover/60 hover:text-fg"
              title="复制这条消息"
              aria-label="复制这条消息"
              onClick={handleCopy}
            >
              {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
              {copied ? '已复制' : '复制'}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}

/**
 * 后台任务通知（如子智能体结算）：不是在右对齐的用户气泡里，
 * 而是一张中性提示卡片，说明这条内容来自运行时而不是用户输入。
 */
function NoticeCard({ text }: { text: string }): React.JSX.Element {
  return (
    <div className="mb-3 rounded-md border border-line bg-elevated/60 px-2.5 py-2">
      <p className="m-0 text-[12px] leading-[1.6] break-words whitespace-pre-wrap text-dim">
        {text}
      </p>
    </div>
  )
}

/**
 * 助手回复：直接复用文件预览的 Markdown 渲染（message 变体，紧凑排版）。
 * 被用户中止打断的那段在末尾补一行说明，避免读者把半截回答当成结论。
 */
function AssistantMessage({
  text,
  interrupted,
  cwd,
  onOpenFile
}: {
  text: string
  interrupted?: boolean
  /** 当前工作区根：正文里的相对文件路径按它解析 */
  cwd: string | null
  /** 点击正文中的文件路径：在编辑器中打开并定位到行（endLine 存在时选中行范围） */
  onOpenFile: (path: string, line?: number, endLine?: number) => void
}): React.JSX.Element {
  return (
    <div className="mb-3">
      <MarkdownPreview
        content={text}
        variant="message"
        workspaceRoot={cwd}
        onOpenFile={onOpenFile}
      />
      {interrupted ? (
        <p className="mt-1 mb-0 text-[11px] leading-[1.5] text-dim">
          已停止生成，以上是中断前的内容
        </p>
      ) : null}
    </div>
  )
}

/** 本地时间：YYYY-MM-DD HH:mm:ss */
function formatTime(time: number): string {
  const date = new Date(time)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * 本轮改动清单：每轮结束后的文件列表，显示新增/删除行数与 A/M 状态。
 * 点击某一行只打开对应文件；diff 审查只由底部的会话变更文件面板触发。
 */
function ChangesSummary({
  files,
  onOpenFile
}: {
  files: readonly ToolFileChange[]
  onOpenFile: (path: string) => void
}): React.JSX.Element {
  const added = files.reduce((total, file) => total + file.added, 0)
  const removed = files.reduce((total, file) => total + file.removed, 0)
  return (
    <div className="mb-3 overflow-hidden rounded-md border border-line bg-elevated">
      <div className="flex items-center gap-1.5 border-b border-line px-2 py-1.5 text-[12px] text-dim">
        <FileDiff className="size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">本轮改动 {files.length} 个文件</span>
        <span className="shrink-0 text-link">+{added}</span>
        <span className="shrink-0 text-danger">-{removed}</span>
      </div>
      <ul className="m-0 list-none p-0">
        {files.map((file) => {
          const gitStatus = statusFromChangeCode(file.status)
          return (
            <li key={file.path}>
              <button
                type="button"
                className="flex w-full cursor-pointer items-center border-none bg-transparent px-2 py-1 text-left text-[12px] transition-colors hover:bg-hover/60"
                title={`打开 ${file.path}`}
                onClick={() => onOpenFile(file.path)}
              >
                <FileRow
                  name={basename(file.path)}
                  className="min-w-0 flex-1"
                  nameClassName={GIT_STATUS_TEXT_CLASS[gitStatus]}
                  trailing={
                    <span className="flex items-center gap-1.5 text-[11px]">
                      <span className="text-link">+{file.added}</span>
                      <span className="text-danger">-{file.removed}</span>
                      <GitStatusBadge status={gitStatus} className="ml-0 w-auto" />
                    </span>
                  }
                />
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/**
 * 每轮对话底部的结束页脚：复制本轮 AI 文本（Markdown）+ 本轮结束时间。
 * 复制按钮只在有 AI 文本时出现；复制反馈短暂显示“已复制”。
 */
function TurnFooter({
  time,
  text,
  latest
}: {
  time: number
  text: string
  /** 最新一轮 AI 回复默认显示复制按钮与时间，历史轮次移入才显示 */
  latest?: boolean
}): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
      }
    }
  }, [])

  const handleCopy = (): void => {
    if (text.length === 0) {
      return
    }
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true)
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current)
        }
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null
          setCopied(false)
        }, 1500)
      },
      () => undefined
    )
  }

  return (
    <div
      className={`mb-3 flex items-center gap-2 px-1 text-[11px] text-dim transition-opacity${
        latest === true ? '' : ' opacity-0 group-hover/turn:opacity-100'
      }`}
    >
      {text.length > 0 ? (
        <button
          type="button"
          className="flex cursor-pointer items-center gap-1 rounded-[3px] border-none bg-transparent px-1 py-0.5 text-[11px] text-dim transition-colors hover:bg-hover/60 hover:text-fg"
          title="复制本轮 AI 回复为 Markdown"
          aria-label="复制本轮 AI 回复为 Markdown"
          onClick={handleCopy}
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          {copied ? '已复制' : '复制 Markdown'}
        </button>
      ) : null}
      <span className="ml-auto font-mono text-[10px] text-dim/80">{formatTime(time)}</span>
    </div>
  )
}
