import { useCallback, useEffect, useRef, useState } from 'react'
import { mergeChangeFiles, mergeFileChange } from '@shared/ai/changes'
import type {
  AiAttachment,
  AiCompactionResult,
  AiContextUsage,
  AiDeliveryMode,
  AiEvent,
  AiMessageView,
  AiPendingDeliveryView,
  AiQuestionAnswer,
  AiSubagentInfo,
  ToolFileChange
} from '@shared/ai/types'
import { toAttachmentView } from '../lib/aiAttachment'

/** 实时条目的 id 计数器：与历史条目的 seq 前缀区分，重开会话后整表重建不影响 */
let liveId = 0

/** 生成一个渲染期唯一的条目 id */
function nextLiveId(prefix: string): string {
  liveId += 1
  return `live-${prefix}-${liveId}`
}

/**
 * 把子智能体的改动并进主对话里唯一的那张子智能体改动清单：
 * 多个子智能体只显示一张汇总，文件的来源会话与首次改动轮次随文件保存，
 * 变更文件面板点击时仍按对应子会话的基线打开 diff。
 */
function mergeSubagentChanges(
  previous: AiMessageView[],
  subagent: AiSubagentInfo
): AiMessageView[] {
  const changes = subagent.changes
  if (changes === undefined || changes.length === 0) {
    return previous
  }
  const files = changes.map((change) => ({ ...change, sessionId: subagent.sessionId }))
  const index = previous.findLastIndex(
    (view) => view.kind === 'changes' && view.origin === 'subagent'
  )
  if (index === -1) {
    return [
      ...previous,
      {
        kind: 'changes',
        id: nextLiveId('changes'),
        time: Date.now(),
        origin: 'subagent',
        files
      }
    ]
  }
  return previous.map((view, itemIndex) =>
    itemIndex === index && view.kind === 'changes'
      ? { ...view, time: Date.now(), files: mergeChangeFiles(view.files, files) }
      : view
  )
}

/** 界面里一条尚未送达的消息：排队行或待送达气泡 */
export type AiPendingDelivery = AiPendingDeliveryView

/**
 * 追加一段流式文本。
 * 规则：始终接在列表最后一条助手消息后面，除非最后一条不是助手消息
 * （工具卡片之后的新文本、以及每一步的新文本都自然另起一段）。
 */
function appendText(previous: AiMessageView[], text: string, turn: number | null): AiMessageView[] {
  const last = previous[previous.length - 1]
  if (last?.kind === 'assistant') {
    return [
      ...previous.slice(0, -1),
      {
        ...last,
        text: last.text + text,
        ...(last.turn === undefined && turn !== null ? { turn } : {})
      }
    ]
  }
  return [
    ...previous,
    {
      kind: 'assistant',
      id: nextLiveId('assistant'),
      time: Date.now(),
      ...(turn !== null ? { turn } : {}),
      text
    }
  ]
}

/**
 * 追加一段思考过程增量。
 * 思考通常最先流出：直接接在当前最后一个思考条目后面；已经出现正文或工具行时另起一段，
 * 这样每一步的思考都留在它自己那一步的位置上。
 */
function appendReasoning(
  previous: AiMessageView[],
  text: string,
  turn: number | null
): AiMessageView[] {
  const last = previous[previous.length - 1]
  if (last?.kind === 'reasoning') {
    return [...previous.slice(0, -1), { ...last, text: last.text + text, streaming: true }]
  }
  return [
    ...previous,
    {
      kind: 'reasoning',
      id: nextLiveId('reasoning'),
      time: Date.now(),
      ...(turn !== null ? { turn } : {}),
      text,
      streaming: true
    }
  ]
}

/**
 * 给尾部仍在流式的思考段落收尾。
 * 一步的思考结束后紧接着是正文或工具调用：此时收起行不该继续显示「思考中」，
 * 否则一轮里前几步的思考会一直闪着流光，直到整轮结束。
 */
function closeLastReasoning(previous: AiMessageView[]): AiMessageView[] {
  const last = previous[previous.length - 1]
  if (last?.kind !== 'reasoning' || last.streaming !== true) {
    return previous
  }
  return [...previous.slice(0, -1), { ...last, streaming: false }]
}

/** 某一轮的 AI 文本：只取该轮 assistant 片段，按出现顺序用空行连接 */
function assistantTextOfTurn(previous: readonly AiMessageView[], turn: number): string {
  return previous
    .filter(
      (view): view is Extract<AiMessageView, { kind: 'assistant' }> =>
        view.kind === 'assistant' && view.turn === turn
    )
    .map((view) => view.text)
    .join('\n\n')
}

/**
 * 给被打断的那段回复打上「已停止」标记。
 * 只有列表末尾正好是一段助手文本时才标记：中止如果发生在工具执行中，
 * 末尾是工具卡片，此时没有“半截回答”需要说明。
 */
function markLastAssistantInterrupted(previous: AiMessageView[]): AiMessageView[] {
  const last = previous[previous.length - 1]
  if (last?.kind !== 'assistant') {
    return previous
  }
  return [...previous.slice(0, -1), { ...last, interrupted: true }]
}

/**
 * 清掉不该留在列表里的临时行：
 * 停在「准备中」的工具行——中止发生在派发之前，这条调用没有落盘，
 * 界面也不该留下一个永远不会前进的行。
 * 没有可清理项时返回原数组，避免无意义的重渲染。
 */
function dropTransientRows(previous: AiMessageView[]): AiMessageView[] {
  const stale = (view: AiMessageView): boolean =>
    view.kind === 'tool' && view.status === 'preparing'
  return previous.some(stale) ? previous.filter((view) => !stale(view)) : previous
}

/** 把工具调用参数转回原文：事件里已是对象，卡片展示需要字符串 */
function stringifyArguments(args: unknown): string {
  try {
    return JSON.stringify(args)
  } catch {
    return ''
  }
}

export interface AiChatApi {
  /** 当前会话的消息条目（历史 + 本轮实时） */
  messages: AiMessageView[]
  /** 当前会话是否有一轮正在执行 */
  running: boolean
  /** 当前会话的后台子智能体列表（含已结算与正在运行的） */
  subagents: readonly AiSubagentInfo[]
  /** 最近一次错误，展示在消息列表底部 */
  error: string | null
  /** 当前上下文用量；载入前为 null */
  usage: AiContextUsage | null
  /** 发送一条消息（可附带本轮要发送给 AI 的上下文附件）；未打开项目时只在本地报错 */
  send: (text: string, modelConfigId: number, attachments?: readonly AiAttachment[]) => void
  /**
   * 生成过程中提交消息：queue 排到下一轮，steer 插进当前这一轮。
   * 没有正在执行的一轮时，主进程会拒绝，文本退回输入框。
   */
  enqueue: (
    text: string,
    attachments: readonly AiAttachment[] | undefined,
    mode: AiDeliveryMode
  ) => void
  /** 排队中、尚未送达的消息（排队在前，插话在后） */
  pending: readonly AiPendingDelivery[]
  /**
   * 把排队消息挪进当前这一轮（队列条的「插话发送」）；不传 id 时处理全部。
   * 失败时就地提示，排队行保持原样。
   */
  steerQueued: (requestId?: string) => Promise<void>
  /** 删除一条排队消息 */
  removeQueued: (requestId: string) => Promise<void>
  /**
   * 未送达就被丢弃的插话文本；输入框取走后调用 {@link consumeRestoreDraft} 清空。
   * id 用来区分「同一段文本又退回来一次」。
   */
  restoreDraft: { id: number; text: string } | null
  /** 输入框已经把退回的文本放回草稿，通知 hook 清掉这一条 */
  consumeRestoreDraft: () => void
  /** 回答一次 ask_user_question；成功后由主进程推送工具结果事件 */
  answerQuestion: (callId: string, answers: AiQuestionAnswer[]) => Promise<void>
  /** 中止当前会话正在执行的一轮对话 */
  abort: () => void
  /**
   * 手动压缩当前会话的较早历史。
   * 成功时主进程还会推一条 compaction 事件，标记由事件落进消息列表。
   */
  compact: () => Promise<AiCompactionResult>
}

/**
 * 单个会话的对话状态：挂载时从磁盘重放历史，之后叠加实时事件。
 *
 * 约定：调用方用 `key={sessionId}` 挂载本 hook 所在组件，
 * 切换会话时组件重建、状态自然清零，避免在 effect 里同步重置状态。
 * @param sessionId 当前激活的会话 id；null 表示没有可用会话
 * @param cwd 当前打开的项目根目录，作为工具边界传给主进程
 */
export function useAiChat(sessionId: string | null, cwd: string | null): AiChatApi {
  const [messages, setMessages] = useState<AiMessageView[]>([])
  const [running, setRunning] = useState(false)
  const [subagents, setSubagents] = useState<AiSubagentInfo[]>([])
  const [error, setError] = useState<string | null>(null)
  // 上下文用量由主进程统计；载入历史时带回一次，之后由 context-usage 事件更新
  const [usage, setUsage] = useState<AiContextUsage | null>(null)
  // 本轮改动清单：用 ref 累积（不额外触发渲染），turn-end 时作为末尾条目落进消息列表
  const turnChangesRef = useRef<Map<string, ToolFileChange>>(new Map())
  // 当前轮次：工具行与改动清单要带上它，点击文件时才能取回本轮的 diff 基线
  const currentTurnRef = useRef<number | null>(null)
  // 待发消息（排队 + 插话）：ref 与 state 同步维护，事件回调里读写不依赖渲染时序
  const pendingRef = useRef<AiPendingDelivery[]>([])
  const [pending, setPending] = useState<AiPendingDelivery[]>([])
  // 未送达被丢弃的插话：id 递增，输入框据此只接一次
  const restoreSeqRef = useRef(0)
  const [restoreDraft, setRestoreDraft] = useState<{ id: number; text: string } | null>(null)

  /** 同时更新待发列表的 ref 镜像与渲染状态 */
  const updatePending = useCallback((next: AiPendingDelivery[]): void => {
    pendingRef.current = next
    setPending(next)
  }, [])

  // 载入磁盘历史：结果同时带回该会话是否仍在执行
  useEffect(() => {
    if (sessionId === null || cwd === null) {
      return
    }
    let cancelled = false
    window.api.ai
      .loadMessages(cwd, sessionId)
      .then((loaded) => {
        if (cancelled) {
          return
        }
        setMessages(loaded.messages)
        setRunning(loaded.running)
        setSubagents([...loaded.subagents])
        setUsage(loaded.usage)
        updatePending([...loaded.pending])
      })
      .catch((loadError: unknown) => {
        if (!cancelled) {
          setError(`读取会话历史失败：${describeError(loadError)}`)
        }
      })
    return () => {
      cancelled = true
    }
  }, [cwd, sessionId, updatePending])

  // 事件订阅：同一进程可能有多个会话在跑，按会话 id 过滤
  useEffect(() => {
    if (sessionId === null) {
      return
    }
    return window.api.ai.onEvent(({ sessionId: sourceId, event }) => {
      if (sourceId !== sessionId) {
        return
      }
      if (event.type === 'subagent-started' || event.type === 'subagent-settled') {
        const info = event.subagent
        setSubagents((previous) => {
          const index = previous.findIndex((item) => item.sessionId === info.sessionId)
          const next =
            index === -1
              ? [...previous, info]
              : previous.map((item, itemIndex) => (itemIndex === index ? info : item))
          return next.sort((left, right) => left.startedAt - right.startedAt)
        })
        if (event.type === 'subagent-settled') {
          setMessages((previous) => mergeSubagentChanges(previous, info))
        }
        return
      }
      // 待发消息是跨轮次的状态：送达与丢弃都不进消息事件的状态机，单独收掉排队行
      if (event.type === 'delivery') {
        updatePending(pendingRef.current.filter((item) => item.requestId !== event.requestId))
        setMessages((previous) => [
          ...previous,
          {
            kind: 'user',
            id: nextLiveId('user'),
            time: Date.now(),
            text: event.text,
            ...(event.attachments.length > 0 ? { attachments: event.attachments } : {}),
            ...(event.mode === 'steer' ? { steering: true as const } : {})
          }
        ])
        return
      }
      if (event.type === 'steering-cleared') {
        // 只丢弃插话；排队消息由主进程保留，界面照旧显示在队列条里
        updatePending(pendingRef.current.filter((item) => item.mode !== 'steer'))
        const text = event.texts.join('\n\n').trim()
        if (text.length > 0) {
          restoreSeqRef.current += 1
          setRestoreDraft({ id: restoreSeqRef.current, text })
        }
        return
      }
      applyEvent(
        event,
        setMessages,
        setRunning,
        setError,
        setUsage,
        turnChangesRef.current,
        currentTurnRef
      )
    })
  }, [sessionId, updatePending])

  /** 生成中提交一条消息：先本地占一行，主进程收下后由 delivery 事件换成正式气泡 */
  const enqueue = useCallback(
    (
      text: string,
      attachments: readonly AiAttachment[] | undefined,
      mode: AiDeliveryMode
    ): void => {
      if (sessionId === null || cwd === null) {
        setError('请先打开一个会话，再发送消息')
        return
      }
      const requestId = nextLiveId(mode)
      const views = attachments?.map((attachment) => toAttachmentView(attachment, cwd)) ?? []
      updatePending([
        ...pendingRef.current,
        { requestId, mode, text, attachments: views, time: Date.now() }
      ])
      window.api.ai
        .enqueue({
          sessionId,
          cwd,
          requestId,
          prompt: text,
          mode,
          ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {})
        })
        .catch((enqueueError: unknown) => {
          // 主进程没收下：撤掉这一行，把文本还给输入框（附件不退回，需要重新附加）
          updatePending(pendingRef.current.filter((item) => item.requestId !== requestId))
          restoreSeqRef.current += 1
          setRestoreDraft({ id: restoreSeqRef.current, text })
          setError(
            `${mode === 'steer' ? '插话未送达' : '排队失败'}：${describeError(enqueueError)}`
          )
        })
    },
    [cwd, sessionId, updatePending]
  )

  /** 队列条的「插话发送」：挪进当前这一轮；不传 id 时把全部排队消息都挪过去 */
  const steerQueued = useCallback(
    async (requestId?: string): Promise<void> => {
      if (sessionId === null) {
        return
      }
      const targets = pendingRef.current.filter(
        (item) => item.mode === 'queue' && (requestId === undefined || item.requestId === requestId)
      )
      if (targets.length === 0) {
        return
      }
      for (const item of targets) {
        try {
          await window.api.ai.updateQueue(sessionId, item.requestId, { kind: 'steer' })
        } catch (error) {
          setError(`插话发送失败：${describeError(error)}`)
          return
        }
        // 本地跟着换标记：这一行从队列条挪到对话末尾，等待下一步送达
        updatePending(
          pendingRef.current.map((candidate) =>
            candidate.requestId === item.requestId ? { ...candidate, mode: 'steer' } : candidate
          )
        )
      }
    },
    [sessionId, updatePending]
  )

  /** 删除一条排队消息：主进程确认移除后再收掉本地行 */
  const removeQueued = useCallback(
    async (requestId: string): Promise<void> => {
      if (sessionId === null) {
        return
      }
      try {
        await window.api.ai.updateQueue(sessionId, requestId, { kind: 'remove' })
      } catch (error) {
        setError(`删除排队消息失败：${describeError(error)}`)
        return
      }
      updatePending(pendingRef.current.filter((item) => item.requestId !== requestId))
    },
    [sessionId, updatePending]
  )

  /** 输入框已经把退回的文本放回草稿，清掉这一条，避免同一条反复塞进输入框 */
  const consumeRestoreDraft = useCallback((): void => {
    setRestoreDraft(null)
  }, [])

  const send = useCallback(
    (text: string, modelConfigId: number, attachments?: readonly AiAttachment[]): void => {
      if (sessionId === null) {
        setError('请先新建一个会话')
        return
      }
      if (cwd === null) {
        setError('请先打开一个项目目录，再发送消息')
        return
      }
      setError(null)
      setRunning(true)
      const views = attachments?.map((attachment) => toAttachmentView(attachment, cwd)) ?? []
      // 用户消息本地先上屏，不等主进程回包：发送失败时再补一条错误提示
      setMessages((previous) => [
        ...previous,
        {
          kind: 'user',
          id: nextLiveId('user'),
          time: Date.now(),
          text,
          ...(views.length > 0 ? { attachments: views } : {})
        }
      ])
      window.api.ai
        .send({
          sessionId,
          modelConfigId,
          cwd,
          prompt: text,
          ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {})
        })
        .catch((sendError: unknown) => {
          setRunning(false)
          setError(`发送失败：${describeError(sendError)}`)
        })
    },
    [cwd, sessionId]
  )

  const answerQuestion = useCallback(
    async (callId: string, answers: AiQuestionAnswer[]): Promise<void> => {
      if (sessionId === null) {
        throw new Error('请先新建一个会话')
      }
      await window.api.ai.answerQuestion(sessionId, callId, answers)
    },
    [sessionId]
  )

  const abort = useCallback((): void => {
    if (sessionId !== null) {
      window.api.ai.abort(sessionId)
    }
  }, [sessionId])

  const compact = useCallback(async (): Promise<AiCompactionResult> => {
    if (sessionId === null || cwd === null) {
      throw new Error('请先打开一个会话')
    }
    return window.api.ai.compactSession(cwd, sessionId)
  }, [cwd, sessionId])

  return {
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
  }
}

/** 把一条主进程事件并入消息列表 */
function applyEvent(
  event: AiEvent,
  setMessages: React.Dispatch<React.SetStateAction<AiMessageView[]>>,
  setRunning: React.Dispatch<React.SetStateAction<boolean>>,
  setError: React.Dispatch<React.SetStateAction<string | null>>,
  setUsage: React.Dispatch<React.SetStateAction<AiContextUsage | null>>,
  turnChanges: Map<string, ToolFileChange>,
  currentTurnRef: React.MutableRefObject<number | null>
): void {
  switch (event.type) {
    case 'turn-start': {
      setRunning(true)
      setError(null)
      currentTurnRef.current = event.turn
      // 新一轮开始：上一轮的改动清单已经落成条目，这里清空累积器
      turnChanges.clear()
      // 上一轮若异常中断，可能残留进行中的清单条目与没派发出去的调用行
      setMessages(dropTransientRows)
      break
    }
    case 'text-delta': {
      setMessages((previous) =>
        appendText(closeLastReasoning(previous), event.text, currentTurnRef.current)
      )
      break
    }
    case 'reasoning-delta': {
      setMessages((previous) => appendReasoning(previous, event.text, currentTurnRef.current))
      break
    }
    case 'tool-preparing': {
      // 参数还在流式生成：先摆一行「准备中」，让用户提前看到即将执行哪个工具
      const turn = currentTurnRef.current
      setMessages((previous) => {
        const closed = closeLastReasoning(previous)
        return closed.some((view) => view.kind === 'tool' && view.callId === event.callId)
          ? closed
          : [
              ...closed,
              {
                kind: 'tool',
                id: nextLiveId('tool'),
                time: Date.now(),
                ...(turn !== null ? { turn } : {}),
                callId: event.callId,
                name: event.name,
                arguments: '',
                status: 'preparing'
              }
            ]
      })
      break
    }
    case 'tool-call': {
      const turn = event.turn
      const message: AiMessageView = {
        kind: 'tool',
        id: nextLiveId('tool'),
        time: Date.now(),
        turn,
        callId: event.callId,
        name: event.name,
        arguments: stringifyArguments(event.args),
        status: 'running',
        ...(event.card ? { card: event.card } : {})
      }
      setMessages((previous) => {
        const closed = closeLastReasoning(previous)
        // 同一调用可能已经有一张「准备中」的行：就地升级，不新增一条
        const index = closed.findIndex(
          (view) => view.kind === 'tool' && view.callId === event.callId
        )
        if (index === -1) {
          return [...closed, message]
        }
        const next = [...closed]
        const current = next[index]
        next[index] =
          current.kind === 'tool'
            ? { ...message, id: current.id, ...(current.turn ? { turn: current.turn } : {}) }
            : message
        return next
      })
      break
    }
    case 'tool-result': {
      setMessages((previous) =>
        previous.map((message) =>
          message.kind === 'tool' && message.callId === event.callId
            ? {
                ...message,
                status: event.stopped ? 'stopped' : event.ok ? 'ok' : 'error',
                resultText: event.text,
                ...(event.card ? { card: event.card } : {})
              }
            : message
        )
      )
      // 只累积本轮改动；清单在 turn-end 时一次性追加到本轮末尾，
      // 不在 AI 改完第一个文件时就提前出现。
      const change = event.card?.change
      if (change) {
        turnChanges.set(change.path, mergeFileChange(turnChanges.get(change.path), change))
      }
      break
    }
    case 'error': {
      setError(event.message)
      break
    }
    case 'context-usage': {
      setUsage(event.usage)
      break
    }
    case 'compaction': {
      // 压缩完成后在当前位置留一条标记：原文还在列表里，这条说明之后的模型只看摘要
      setMessages((previous) => [
        ...previous,
        {
          kind: 'compaction',
          id: nextLiveId('compaction'),
          time: Date.now(),
          trigger: event.trigger,
          summary: event.summary,
          shadowedMessages: event.shadowedMessages
        }
      ])
      break
    }
    case 'notice': {
      // 后台子智能体结算等通知：非用户输入，作为提示卡片追加在当前位置
      setMessages((previous) => [
        ...previous,
        {
          kind: 'notice',
          id: nextLiveId('notice'),
          time: Date.now(),
          text: event.text
        }
      ])
      break
    }
    case 'turn-end': {
      setRunning(false)
      // 本轮改动清单收尾：移除进行中的条目，把最终结果放到消息末尾
      const files = [...turnChanges.values()]
      const turn = currentTurnRef.current
      turnChanges.clear()
      currentTurnRef.current = null
      setMessages((previous) => {
        // 中止时停在「准备中」的行尚未派发、日志里不存在，随本轮一起清掉
        const rest = dropTransientRows(previous)
        // 用户中止：先给被打断的那段回复打上标记，再追加变更清单与结束页脚
        const base = event.reason === 'aborted' ? markLastAssistantInterrupted(rest) : rest
        const withChanges: AiMessageView[] =
          files.length === 0
            ? base
            : [
                ...base,
                {
                  kind: 'changes',
                  id: nextLiveId('changes'),
                  time: Date.now(),
                  ...(turn !== null ? { turn } : {}),
                  files
                }
              ]
        // 本轮收尾：思考段落不再流式，行上的进行中提示与流光动画随之停下
        const settled = withChanges.map((view): AiMessageView =>
          view.kind === 'reasoning' && view.streaming === true
            ? { ...view, streaming: false }
            : view
        )
        return [
          ...settled,
          {
            kind: 'turn-footer',
            id: nextLiveId('turn-footer'),
            time: Date.now(),
            turn: turn ?? 0,
            text: turn === null ? '' : assistantTextOfTurn(settled, turn)
          }
        ]
      })
      break
    }
    default: {
      // step-start / file-changed / session-title / approval-request 不影响消息列表
      break
    }
  }
}

/** 从 IPC 抛出的异常里取出可读文本 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
