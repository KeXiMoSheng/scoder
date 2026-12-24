import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import type { OpenDialogOptions, WebContents } from 'electron'
import { isAbsolute, join } from 'path'
import {
  MAX_PASTED_IMAGE_BYTES,
  MAX_PASTED_IMAGES,
  PASTED_IMAGE_MEDIA_TYPES
} from '../../shared/ai/attachments'
import { DEFAULT_CONTEXT_WINDOW, MANUAL_COMPACT_MIN_RATIO } from '../../shared/ai/context'
import { AI_CHANNELS } from '../../shared/ai/events'
import type {
  AiDeliveryMode,
  AiEnqueueRequest,
  AiEvent,
  AiCompactionResult,
  AiFileChangeBaseline,
  AiFileReview,
  AiLoadedSession,
  AiPendingDeliveryView,
  AiQueueAction,
  AiSendRequest,
  AiSessionDeleteSkip,
  AiSessionExportResult,
  AiSessionsDeleteResult,
  AiSessionsExportResult,
  AiSessionSummary,
  AiStagedImage,
  AiStagedImageInput,
  AiSubagentInfo,
  ToolCardView
} from '../../shared/ai/types'
import type { ModelConfig } from '../../shared/model-config/types'
import { findModelConfigById, getAiRuntimeSettings } from '../db'
import { browserManager } from '../browser/manager'
import { memoryService } from '../memory/service'
import { getMemorySettings } from '../memory/settings'
import { extractAndSave } from '../memory/extract'
import { resolveModelCapabilities } from './capabilities'
import { mcpManager } from '../mcp/manager'
import { CHANGE_SNAPSHOT_DIR_NAME, ChangeSnapshotStore } from './changes/snapshots'
import { lastContextUsage } from './context'
import { ObservationStore } from './fs/observation'
import { LocalFileSystem } from './fs/service'
import type { FileSystemService } from './fs/service'
import { stagePastedImage } from './images/paste'
import type { OpenAiConfig } from './llm/openai'
import { runTurn } from './loop/agentLoop'
import { PendingInbox } from './loop/inbox'
import type { PendingMessage } from './loop/inbox'
import { QuestionBroker } from './questions/broker'
import { toolRegistry as registry } from './registry'
import { toAttachmentBlocks } from './session/attachments'
import { compactSession, MANUAL_COMPACT_RETAIN_TURNS } from './session/compaction'
import { assertSessionId, SESSIONS_DIR_NAME } from './session/jsonl'
import { SessionStore } from './session/store'
import type { SessionBlock, SessionEvent } from './session/types'
import { attachmentsOf, modelTextOf, textOf, toMessageViews } from './session/view'
import { loadActiveSkills } from './skills/loader'
import { parseSkillCommands, unknownSkillMessage } from './skills/command'
import { settlementNoticeText, type SubagentSettlement } from './subagents/notice'
import {
  abortAllSubagents,
  abortSubagentsForSession,
  getSubagentManager,
  getSubagentSessionStore
} from './subagents/runtime'
import type { SubagentRecord } from './subagents/manager'
import { isSubagentSessionId } from './subagents/task'
import { errorMessage } from './tools/registry'

/**
 * 会话日志根目录：Electron 的 userData/sessions。
 * 首次使用时才求值，避免模块加载阶段就依赖 app 是否已就绪。
 */
function sessionsRoot(): string {
  return join(app.getPath('userData'), SESSIONS_DIR_NAME)
}

/** 向渲染进程推送一条带会话 id 的事件；窗口已经销毁时静默跳过 */
function emitAiEvent(sender: WebContents, sessionId: string, payload: AiEvent): void {
  if (!sender.isDestroyed()) {
    // 带上会话 id：渲染进程可能同时开着多个会话，只应更新当前那个
    sender.send(AI_CHANNELS.event, { sessionId, event: payload })
  }
}

/** 会话历史：每个会话一个追加式 JSONL 文件（重启后仍在） */
const sessions = new SessionStore(sessionsRoot)

/** 改动基线快照：会话日志之外的一份文件内容副本，供 Monaco 行内 diff 使用 */
const changeSnapshots = new ChangeSnapshotStore(() =>
  join(app.getPath('userData'), CHANGE_SNAPSHOT_DIR_NAME)
)

/** 会话级“已读”观测：先读后改策略的状态，按 sessionId 隔离 */
const observations = new ObservationStore()

/**
 * 待回答的问题：ask_user_question 在这里挂起，
 * 渲染进程通过 answerQuestion 通道作答后，工具调用才继续。
 */
const questions = new QuestionBroker()

/**
 * 一轮对话的运行时状态。
 * 除了中止信号，还带着本轮的工作区文件系统与插话收件箱：
 * 插话在 IPC 边界就要按同一个工作区解析附件，才能立刻发现越界路径或坏图片。
 */
interface RunningTurn {
  readonly controller: AbortController
  /** 本轮的待发收件箱：插话在步边界并入，排队消息在轮末接续 */
  readonly inbox: PendingInbox
  /** 本轮模型能否看图：插话里带图片时按同一能力拒绝，而不是悄悄丢掉图片 */
  readonly supportsVision: boolean
  /** 本轮工作区文件系统；建好之前为 null，此时的插话会被拒绝 */
  fs: FileSystemService | null
}

/** 正在执行的会话 → 本轮运行时状态 */
const running = new Map<string, RunningTurn>()

/**
 * 会话的待发收件箱。
 * 与执行状态分开保存：用户停止生成后，排队消息不该跟着消失，
 * 下一次发送、或界面刷新后重新载入时仍然看得到。
 */
const inboxes = new Map<string, PendingInbox>()

/**
 * 会话最近一次发送时的连接信息。
 * 后台子智能体可能在父级本轮结束之后才完成：那时要用这里保存的窗口与模型信息
 * 把结算通知写回父会话，并在它空闲时自动唤醒下一轮。
 */
interface SessionBridge {
  readonly sender: WebContents
  readonly cwd: string
  readonly modelConfigId: number
  readonly model: OpenAiConfig
  /** 发送时该模型的智能体团队协作开关：后台通知唤醒的新轮次沿用同一口径 */
  readonly teamEnabled: boolean
}

const sessionBridges = new Map<string, SessionBridge>()

/** 管理器记录 → 给界面列表与事件用的摘要 */
function toSubagentInfo(record: SubagentRecord): AiSubagentInfo {
  return {
    sessionId: record.childSessionId,
    name: record.name,
    description: record.description,
    depth: record.depth,
    status: record.status,
    startedAt: record.startedAt,
    ...(record.endedAt === undefined ? {} : { endedAt: record.endedAt }),
    ...(record.changes.length > 0
      ? { changes: record.changes.map((change) => ({ ...change })) }
      : {})
  }
}

/** 从父会话日志重建子智能体列表：重启后仍能看到历史子智能体并点进去 */
function subagentsFromEvents(events: readonly SessionEvent[]): AiSubagentInfo[] {
  const byId = new Map<string, AiSubagentInfo>()
  for (const event of events) {
    if (event.type === 'subagent/started') {
      const data = event.data
      byId.set(data.childSessionId, {
        sessionId: data.childSessionId,
        name: data.name,
        description: data.description,
        depth: data.depth,
        status: 'running',
        startedAt: event.time
      })
    } else if (event.type === 'subagent/settled') {
      const data = event.data
      const previous = byId.get(data.childSessionId)
      if (previous === undefined) {
        continue
      }
      byId.set(data.childSessionId, {
        ...previous,
        status: data.status,
        endedAt: event.time,
        ...(data.changes !== undefined && data.changes.length > 0
          ? { changes: data.changes.map((change) => ({ ...change })) }
          : {})
      })
    }
  }
  return [...byId.values()]
}

/** 当前会话的子智能体列表：日志里的历史条目 + 进程内活动记录的最新状态 */
function listSessionSubagents(
  rootSessionId: string,
  events: readonly SessionEvent[]
): AiSubagentInfo[] {
  const byId = new Map<string, AiSubagentInfo>()
  for (const info of subagentsFromEvents(events)) {
    byId.set(info.sessionId, info)
  }
  const liveRecords = getSubagentManager()?.list(rootSessionId) ?? []
  const liveIds = new Set(liveRecords.map((record) => record.childSessionId))
  for (const record of liveRecords) {
    byId.set(record.childSessionId, toSubagentInfo(record))
  }
  // 上次进程崩溃留下的「已启动但未结算」记录不再显示为仍在运行
  for (const [childSessionId, info] of byId) {
    if (info.status === 'running' && !liveIds.has(childSessionId)) {
      byId.set(childSessionId, { ...info, status: 'aborted' })
    }
  }
  return [...byId.values()].sort((left, right) => left.startedAt - right.startedAt)
}

/** 主会话与子会话分别落在各自日志仓库；基线与审查按同一 sessionId 取对应仓库 */
function sessionStoreFor(id: string): SessionStore {
  return isSubagentSessionId(id) ? getSubagentSessionStore() : sessions
}

/** 取（或新建）一个会话的收件箱 */
function inboxFor(sessionId: string): PendingInbox {
  let inbox = inboxes.get(sessionId)
  if (inbox === undefined) {
    inbox = new PendingInbox()
    inboxes.set(sessionId, inbox)
  }
  return inbox
}

/** 两份队列都空了就从表里清掉，避免会话关闭后长期占用内存 */
function releaseInboxIfEmpty(sessionId: string, inbox: PendingInbox): void {
  if (inbox.isEmpty && inboxes.get(sessionId) === inbox) {
    inboxes.delete(sessionId)
  }
}

/**
 * 一轮对话（或后台子智能体唤醒的一轮）真正收尾后的统一清理。
 * 删除会话执行状态、退回未送达的插话、释放空收件箱并关闭还挂起的询问。
 */
function finalizeTurn(
  sessionId: string,
  inbox: PendingInbox,
  emit: (event: AiEvent) => void,
  wakeNotices: boolean
): void {
  // 先注销这个会话：此后到达的插话会被明确拒绝，文本退回输入框
  running.delete(sessionId)
  // 收尾之后才到、或没来得及送达的插话：文本还给输入框，不能让用户白敲。
  // 排队消息与后台通知保留：它们是用户明确要等的下一轮或待处理结果。
  const dropped = inbox.clearSteers()
  if (dropped.length > 0) {
    emit({ type: 'steering-cleared', texts: dropped.map((item) => modelTextOf(item.content)) })
  }
  releaseInboxIfEmpty(sessionId, inbox)
  // 本轮已经收尾：还挂着的询问不可能再被这条调用消费，统一按结束收尾
  questions.closeSession(sessionId)
  // 竞态：结算通知可能恰好在 startTurn 退出后、finally 执行前入队。
  // 这时已没有执行中的轮次来消费它，立即用这条通知唤醒下一轮。
  // 用户主动中止的轮次不自动再开一轮，通知留到下一次用户输入时再并入。
  if (wakeNotices && inbox.hasNotices) {
    const bridge = sessionBridges.get(sessionId)
    if (bridge !== undefined && !bridge.sender.isDestroyed()) {
      const notice = inbox.shiftNotice()
      if (notice !== undefined) {
        void wakeSessionWithNotice(bridge, sessionId, notice)
      }
    }
  }
}

/**
 * 后台子智能体结算：登记到父会话的收件箱。
 * 父级还在执行时在下一个步边界并入（或轮末接续成下一轮）；
 * 父级已经空闲时新建一轮，用通知作为开场输入并自动唤醒模型。
 */
function deliverSubagentSettlement(sessionId: string, settlement: SubagentSettlement): void {
  // 被用户中止的子智能体不再唤醒父级，避免刚停止又因通知自动开一轮
  if (settlement.stopReason === 'aborted') {
    return
  }
  const bridge = sessionBridges.get(sessionId)
  if (bridge === undefined || bridge.sender.isDestroyed()) {
    return
  }
  const message: PendingMessage = {
    requestId: `subagent-${settlement.childSessionId}-${settlement.stopReason}`,
    content: [{ type: 'text', text: settlementNoticeText(settlement) }],
    time: Date.now()
  }
  const entry = running.get(sessionId)
  if (entry !== undefined) {
    try {
      entry.inbox.notice(message)
    } catch (error) {
      emitAiEvent(bridge.sender, sessionId, {
        type: 'error',
        message: `后台子智能体通知未能入队：${errorMessage(error)}`
      })
    }
    return
  }
  void wakeSessionWithNotice(bridge, sessionId, message)
}

/**
 * 空闲会话收到后台通知：占住会话、建好工作区文件系统，以通知为开场输入跑一轮。
 * 父级在此时恰好又开始执行时，通知改放进它的收件箱，不并发开两轮。
 */
async function wakeSessionWithNotice(
  bridge: SessionBridge,
  sessionId: string,
  message: PendingMessage
): Promise<void> {
  const inbox = inboxFor(sessionId)
  if (running.has(sessionId)) {
    inbox.notice(message)
    return
  }
  const controller = new AbortController()
  const entry: RunningTurn = {
    controller,
    inbox,
    supportsVision: resolveModelCapabilities(bridge.model).vision,
    fs: null
  }
  running.set(sessionId, entry)
  let fs: FileSystemService
  try {
    fs = await LocalFileSystem.create(bridge.cwd)
    entry.fs = fs
  } catch (error) {
    running.delete(sessionId)
    releaseInboxIfEmpty(sessionId, inbox)
    emitAiEvent(bridge.sender, sessionId, {
      type: 'error',
      message: `后台子智能体完成通知无法唤醒会话：${errorMessage(error)}`
    })
    return
  }
  const emit = (payload: AiEvent): void => {
    emitAiEvent(bridge.sender, sessionId, payload)
  }
  void startTurn({
    request: { sessionId, modelConfigId: bridge.modelConfigId, cwd: bridge.cwd, prompt: '' },
    fs,
    inbox,
    model: bridge.model,
    signal: controller.signal,
    emit,
    teamEnabled: bridge.teamEnabled,
    firstInput: { blocks: [...message.content], notice: true },
    onSubagentSettled: (settlement) => deliverSubagentSettlement(sessionId, settlement)
  }).finally(() => {
    finalizeTurn(sessionId, inbox, emit, !controller.signal.aborted)
  })
}

/** 收件箱 → 界面重建所需的待发行（排队在前，插话在后） */
function pendingDeliveryViews(inbox: PendingInbox): AiPendingDeliveryView[] {
  const view = (message: PendingMessage, mode: AiDeliveryMode): AiPendingDeliveryView => ({
    requestId: message.requestId,
    mode,
    time: message.time,
    text: textOf(message.content),
    attachments: attachmentsOf(message.content)
  })
  return [
    ...inbox.queued().map((message) => view(message, 'queue')),
    ...inbox.steering().map((message) => view(message, 'steer'))
  ]
}

/** 单轮请求允许附加的文件数量上限：防止渲染进程一次塞入过多内容 */
const MAX_ATTACHMENTS = 20

/** 改动基线快照的内容上限（字符）：AI 写文件本身有 2 MB 限制，这里只做异常保护 */
const MAX_CHANGE_BASELINE_CHARS = 8 * 1024 * 1024

/**
 * 注册 AI 相关的 IPC 通道。
 * 需要在数据库初始化之后调用：模型配置（含 API Key）由主进程读库，
 * 渲染进程只传 modelConfigId，密钥不经过渲染进程。
 */
export function registerAiHandlers(): void {
  // 子智能体的启动 / 结算 / 子会话实时事件统一从管理器转发给渲染进程：
  // 父会话收到列表更新，子会话按自己的 sessionId 收到思考、工具与图片事件。
  getSubagentManager()?.subscribe((event) => {
    if (event.type === 'child-event') {
      const bridge = sessionBridges.get(event.rootSessionId)
      if (bridge === undefined || bridge.sender.isDestroyed()) {
        return
      }
      emitAiEvent(bridge.sender, event.childSessionId, event.event)
      return
    }
    const record = event.record
    const bridge = sessionBridges.get(record.rootSessionId)
    if (bridge === undefined || bridge.sender.isDestroyed()) {
      return
    }
    if (event.type === 'started') {
      void sessions
        .record(bridge.cwd, record.rootSessionId, [
          {
            type: 'subagent/started',
            data: {
              childSessionId: record.childSessionId,
              name: record.name,
              description: record.description,
              depth: record.depth
            }
          }
        ])
        .catch((error: unknown) => console.warn('记录子智能体启动事件失败', error))
      emitAiEvent(bridge.sender, record.rootSessionId, {
        type: 'subagent-started',
        subagent: toSubagentInfo(record)
      })
      return
    }
    const status = record.status === 'running' ? 'error' : record.status
    void sessions
      .record(bridge.cwd, record.rootSessionId, [
        {
          type: 'subagent/settled',
          data: {
            childSessionId: record.childSessionId,
            status,
            ...(record.changes.length > 0
              ? { changes: record.changes.map((change) => ({ ...change })) }
              : {})
          }
        }
      ])
      .catch((error: unknown) => console.warn('记录子智能体结算事件失败', error))
    emitAiEvent(bridge.sender, record.rootSessionId, {
      type: 'subagent-settled',
      subagent: toSubagentInfo(record)
    })
  })

  ipcMain.handle(AI_CHANNELS.send, async (event, request: AiSendRequest): Promise<void> => {
    // 渲染进程输入一律视为不可信，先校验再落任何状态
    validateRequest(request)
    // 消息开头的 /名字 先在这里校验：写错名字立刻退回输入框，而不是等一轮开跑才报错
    await assertSkillCommands(request.prompt, request.cwd)
    if (running.has(request.sessionId)) {
      throw new Error('该会话已有一轮对话正在执行：Enter 排队，Ctrl/Cmd+Enter 插话')
    }
    const model = findModelConfigById(request.modelConfigId)
    const modelConfig = toOpenAiConfig(model)
    const controller = new AbortController()
    // 沿用这个会话已有的收件箱：上次停止时留下的排队消息要跟着新一轮一起消费
    const inbox = inboxFor(request.sessionId)
    const entry: RunningTurn = {
      controller,
      inbox,
      supportsVision: resolveModelCapabilities(modelConfig).vision,
      fs: null
    }
    // 先占住这个会话，避免建文件系统的空档里又进来第二条消息
    running.set(request.sessionId, entry)
    let fs: FileSystemService
    try {
      fs = await LocalFileSystem.create(request.cwd)
      entry.fs = fs
    } catch (error) {
      running.delete(request.sessionId)
      releaseInboxIfEmpty(request.sessionId, inbox)
      throw error
    }

    const emit = (payload: AiEvent): void => {
      emitAiEvent(event.sender, request.sessionId, payload)
    }
    sessionBridges.set(request.sessionId, {
      sender: event.sender,
      cwd: request.cwd,
      modelConfigId: request.modelConfigId,
      model: modelConfig,
      teamEnabled: model.teamEnabled
    })
    const onSubagentSettled = (settlement: SubagentSettlement): void => {
      deliverSubagentSettlement(request.sessionId, settlement)
    }
    // 立即返回：本轮进展通过事件推送，不让 invoke 挂到整轮结束
    void startTurn({
      request,
      fs,
      inbox,
      model: modelConfig,
      signal: controller.signal,
      emit,
      teamEnabled: model.teamEnabled,
      onSubagentSettled
    }).finally(() => {
      finalizeTurn(request.sessionId, inbox, emit, !controller.signal.aborted)
    })
  })

  /**
   * 在一轮对话执行期间提交消息：排队等下一轮，或插进当前这一轮。
   * 这里只做「入队」：真正送达发生在步边界（插话）或轮末（排队），
   * 当前正在流式生成的那一步不会被硬断，已经流出的内容也不会丢。
   */
  ipcMain.handle(AI_CHANNELS.enqueue, async (_event, request: AiEnqueueRequest): Promise<void> => {
    validateEnqueue(request)
    // 排队 / 插话同样支持 /名字：先校验，未送达时文本会退回输入框
    await assertSkillCommands(request.prompt, request.cwd)
    const entry = running.get(request.sessionId)
    if (entry === undefined) {
      throw new Error('当前没有正在生成的一轮对话，可直接发送消息')
    }
    if (entry.fs === null) {
      throw new Error('这一轮还在准备中，请稍后再发送')
    }
    if (entry.controller.signal.aborted) {
      throw new Error('这一轮正在停止，消息未送达')
    }
    const images = (request.attachments ?? []).filter((attachment) => attachment.kind === 'image')
    if (!entry.supportsVision && images.length > 0) {
      throw new Error('当前模型不支持图片输入，这条消息不能带图片')
    }
    // 附件在这里就解析、入库：坏图片与越界路径立刻回报给用户，而不是等下一步才发现
    const blocks: SessionBlock[] = [
      ...(request.prompt.length > 0 ? [{ type: 'text' as const, text: request.prompt }] : []),
      ...(await toAttachmentBlocks(entry.fs, request.attachments))
    ]
    const message = { requestId: request.requestId, content: blocks, time: Date.now() }
    if (request.mode === 'steer') {
      entry.inbox.steer(message)
    } else {
      entry.inbox.enqueue(message)
    }
  })

  /**
   * 修改一条排队消息：删除，或「插话发送」挪进当前这一轮。
   * 排队消息在停止生成后仍然保留，因此删除不要求会话正在执行；
   * 插话发送则必须有正在执行的一轮，否则没有「下一步」可并。
   */
  ipcMain.handle(
    AI_CHANNELS.updateQueue,
    (_event, sessionId: string, requestId: string, action: AiQueueAction): void => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('sessionId 无效')
      }
      if (typeof requestId !== 'string' || requestId.length === 0) {
        throw new Error('requestId 无效')
      }
      if (
        action === null ||
        typeof action !== 'object' ||
        (action.kind !== 'remove' && action.kind !== 'steer')
      ) {
        throw new Error('队列操作无效')
      }
      const inbox = inboxes.get(sessionId)
      if (action.kind === 'remove') {
        if (inbox?.remove(requestId) === undefined) {
          throw new Error('这条消息已经送达或不在队列里')
        }
        if (inbox !== undefined) {
          releaseInboxIfEmpty(sessionId, inbox)
        }
        return
      }
      const entry = running.get(sessionId)
      if (entry === undefined) {
        throw new Error('插话发送仅在生成中可以：当前没有正在执行的一轮')
      }
      if (entry.controller.signal.aborted) {
        throw new Error('这一轮正在停止，插话未送达')
      }
      if (inbox?.moveToSteer(requestId) === undefined) {
        throw new Error('这条消息已经送达或不在队列里')
      }
    }
  )

  // 回答一次 ask_user_question：渲染进程传来的内容按不可信处理，
  // 校验（问题 id、选项范围、必答）都在 QuestionBroker 里完成
  ipcMain.handle(
    AI_CHANNELS.answerQuestion,
    (_event, sessionId: unknown, callId: unknown, answers: unknown): void => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new Error('sessionId 无效')
      }
      if (typeof callId !== 'string' || callId.length === 0) {
        throw new Error('callId 无效')
      }
      questions.answer(sessionId, callId, answers)
    }
  )

  /**
   * 粘贴图片先入库：返回可打开的预览路径，草稿里的图片标签因此能立刻点开预览。
   * 发送时同一份字节会再入库一次，内容寻址让它直接命中同一个对象。
   */
  ipcMain.handle(
    AI_CHANNELS.stageImage,
    async (_event, input: AiStagedImageInput): Promise<AiStagedImage> => {
      assertStagedImageInput(input)
      const { ref, previewPath } = await stagePastedImage(input.name, input.data)
      if (previewPath === undefined) {
        throw new Error('图片已保存，但没能生成可打开的预览路径')
      }
      return {
        mediaType: ref.mediaType,
        width: ref.width,
        height: ref.height,
        bytes: ref.bytes,
        previewPath
      }
    }
  )

  ipcMain.on(AI_CHANNELS.abort, (_event, sessionId: string): void => {
    if (typeof sessionId !== 'string') return
    running.get(sessionId)?.controller.abort()
    abortSubagentsForSession(sessionId)
  })

  // 手动压缩：把较早的、已经结束的轮次折叠成摘要（原文仍保留在日志里）。
  // 模型沿用该会话最近一次请求的配置；正在执行的会话不允许并发压缩。
  ipcMain.handle(
    AI_CHANNELS.compactSession,
    async (event, cwd: string, id: string): Promise<AiCompactionResult> => {
      const project = requireProjectPath(cwd)
      assertSessionId(id)
      if (running.has(id)) {
        throw new Error('该会话正在执行，请等本轮结束后再压缩')
      }
      const events = await sessions.events(project, id)
      const modelConfigId = latestModelConfigId(events)
      if (modelConfigId === null) {
        throw new Error('该会话还没有可用的模型配置')
      }
      const model = toOpenAiConfig(findModelConfigById(modelConfigId))
      const outcome = await compactSession({
        sessions,
        cwd: project,
        sessionId: id,
        model,
        trigger: 'manual',
        retainTurns: MANUAL_COMPACT_RETAIN_TURNS,
        minUsageRatio: MANUAL_COMPACT_MIN_RATIO,
        // 手动压缩不接受“停止生成”按钮：它独立于某一轮对话，用一次性的信号
        signal: new AbortController().signal
      })
      if (outcome === null) {
        throw new Error('没有可压缩的历史消息（只压缩已经结束的轮次）')
      }
      emitAiEvent(event.sender, id, {
        type: 'compaction',
        trigger: 'manual',
        summary: outcome.summary,
        shadowedMessages: outcome.shadowedMessages
      })
      emitAiEvent(event.sender, id, {
        type: 'context-usage',
        usage: {
          usedTokens: outcome.estimatedTokens,
          limitTokens: model.contextWindow,
          estimated: true
        }
      })
      return { shadowedMessages: outcome.shadowedMessages, summary: outcome.summary }
    }
  )

  // 会话元数据：文件归主进程管，渲染进程只拿摘要、只写标题
  ipcMain.handle(
    AI_CHANNELS.listSessions,
    async (_event, cwd: string): Promise<AiSessionSummary[]> => {
      return sessions.list(requireProjectPath(cwd))
    }
  )

  // 删除会话日志：确认在渲染进程应用内完成，这里只删磁盘文件
  ipcMain.handle(
    AI_CHANNELS.deleteSession,
    async (_event, cwd: string, id: string): Promise<void> => {
      const project = requireProjectPath(cwd)
      if (typeof id !== 'string' || id.length === 0) {
        throw new Error('sessionId 无效')
      }
      // 正在执行的会话还在往这个文件里写，删了会被重新创建
      if (running.has(id)) {
        throw new Error('该会话正在执行，无法删除')
      }
      await removeSessionArtifacts(project, id)
    }
  )

  // 批量删除会话日志：确认在渲染进程只做一次，这里逐个删除。
  // 正在执行的会话还在往文件里写，删了会被重新创建，先摘出来跳过。
  ipcMain.handle(
    AI_CHANNELS.deleteSessions,
    async (_event, cwd: string, ids: string[]): Promise<AiSessionsDeleteResult> => {
      const project = requireProjectPath(cwd)
      // 去重：同一会话被重复选中时只按一次处理
      const uniqueIds = [...new Set(validateSessionIds(ids))]
      const deletable = uniqueIds.filter((id) => !running.has(id))
      const skipped: AiSessionDeleteSkip[] = uniqueIds
        .filter((id) => running.has(id))
        .map((id) => ({ id, reason: '该会话正在执行，无法删除' }))
      // 全都删不了时直接跳过，把原因带回界面
      if (deletable.length === 0) {
        return { deleted: [], skipped }
      }
      const deleted: string[] = []
      for (const id of deletable) {
        try {
          await removeSessionArtifacts(project, id)
          deleted.push(id)
        } catch (error) {
          // 单个会话失败不打断整批：记进 skipped，界面据此保留该行并提示原因
          skipped.push({ id, reason: `删除失败：${errorMessage(error)}` })
        }
      }
      return { deleted, skipped }
    }
  )

  ipcMain.handle(
    AI_CHANNELS.updateSessionTitle,
    async (_event, cwd: string, id: string, title: string, autoTitle: boolean): Promise<void> => {
      const project = requireProjectPath(cwd)
      if (typeof id !== 'string' || typeof title !== 'string' || typeof autoTitle !== 'boolean') {
        throw new Error('会话标题参数无效')
      }
      await sessions.updateTitle(project, id, title, autoTitle)
    }
  )

  // 导出会话日志：先选目录，再把该会话的 jsonl 复制过去（同名覆盖）。
  // 结果提示由渲染进程用应用内对话框完成，原生弹窗不跟随应用主题。
  ipcMain.handle(
    AI_CHANNELS.exportSession,
    async (event, cwd: string, id: string): Promise<AiSessionExportResult> => {
      const project = requireProjectPath(cwd)
      if (typeof id !== 'string' || id.length === 0) {
        throw new Error('sessionId 无效')
      }
      // 新建后还没发过消息的会话只存在于内存，没有文件可复制：先告知，别让用户白选目录
      if (!(await sessions.exists(project, id))) {
        return { status: 'empty' }
      }
      const targetDir = await pickExportDir(event.sender)
      if (targetDir === null) {
        return { status: 'canceled' }
      }
      const summary = (await sessions.list(project)).find((item) => item.id === id)
      const path = await sessions.exportTo(project, id, targetDir, exportFileName(summary, id))
      return { status: 'exported', path }
    }
  )

  // 批量导出：与单条导出共用同一套目录选择框，只弹一次，全部复制到该目录。
  // 没有落盘内容的会话跳过并随结果返回，由渲染进程提示；一条都不剩时不弹目录。
  ipcMain.handle(
    AI_CHANNELS.exportSessions,
    async (event, cwd: string, ids: string[]): Promise<AiSessionsExportResult> => {
      const project = requireProjectPath(cwd)
      const sessionIds = validateSessionIds(ids)
      // 去重：同一会话被重复选中时只复制一次
      const uniqueIds = [...new Set(sessionIds)]
      const exportable: string[] = []
      const missing: string[] = []
      for (const id of uniqueIds) {
        if (await sessions.exists(project, id)) {
          exportable.push(id)
        } else {
          missing.push(id)
        }
      }
      if (exportable.length === 0) {
        return { status: 'empty' }
      }
      const targetDir = await pickExportDir(event.sender)
      if (targetDir === null) {
        return { status: 'canceled' }
      }
      // 逐个复制：exportTo 各自排在会话写入链末尾，拿到的是完整文件；
      // 文件名带各自标题与时间，同标题的会话也能区分
      const summaries = new Map((await sessions.list(project)).map((item) => [item.id, item]))
      const paths: string[] = []
      for (const id of exportable) {
        const fileName = exportFileName(summaries.get(id), id)
        paths.push(await sessions.exportTo(project, id, targetDir, fileName))
      }
      return { status: 'exported', dir: targetDir, paths, missing }
    }
  )

  // 历史消息：从日志重放成展示条目；卡片由工具定义现推，不执行任何工具
  ipcMain.handle(
    AI_CHANNELS.loadMessages,
    async (_event, cwd: string, id: string): Promise<AiLoadedSession> => {
      const project = requireProjectPath(cwd)
      if (typeof id !== 'string' || id.length === 0) {
        throw new Error('sessionId 无效')
      }
      if (isSubagentSessionId(id)) {
        const events = await getSubagentSessionStore().events(project, id)
        const record = getSubagentManager()?.recordOf(id)
        return {
          messages: toMessageViews(events, describeToolCall),
          running: record?.status === 'running',
          usage: lastContextUsage(events, sessionContextWindow(events)),
          pending: [],
          subagents: []
        }
      }
      const events = await sessions.events(project, id)
      const inbox = inboxes.get(id)
      return {
        messages: toMessageViews(events, describeToolCall, {
          pendingQuestionCallIds: new Set(questions.pendingCallIds(id))
        }),
        // 切回一个仍在执行的会话时，界面要能重新显示“正在生成”
        running: running.has(id),
        // 只展示服务商真实返回的用量；从未调用过模型或未返回 usage 时为 0
        usage: lastContextUsage(events, sessionContextWindow(events)),
        // 刷新界面后，排队条与待送达气泡按主进程里真实的收件箱重建
        pending: inbox === undefined ? [] : pendingDeliveryViews(inbox),
        subagents: listSessionSubagents(id, events)
      }
    }
  )

  // 写操作审批通道保留但当前不接线：写工具的安全性由“先读后改”保证
  ipcMain.on(AI_CHANNELS.approval, (): void => {})

  // 某个文件在本轮对话里的 diff 基线：先查日志确认状态，再读独立快照。
  // 旧会话没有基线事件 → 返回 null，由界面提示“该轮没有可用的 diff 基线”。
  ipcMain.handle(
    AI_CHANNELS.readChangeBaseline,
    async (
      _event,
      cwd: string,
      id: string,
      turn: number,
      path: string
    ): Promise<AiFileChangeBaseline | null> => {
      const project = requireProjectPath(cwd)
      if (typeof id !== 'string' || id.length === 0) {
        throw new Error('sessionId 无效')
      }
      if (typeof turn !== 'number' || !Number.isInteger(turn) || turn < 1) {
        throw new Error('轮次无效')
      }
      if (typeof path !== 'string' || path.length === 0) {
        throw new Error('文件路径无效')
      }
      const status = await sessionStoreFor(id).changeBaselineStatus(project, id, turn, path)
      if (status === null) {
        return null
      }
      // 新建文件的初始基线是空串；接受过部分改动后快照里会保存已接受的内容
      const snapshot = await changeSnapshots.readBaseline(project, id, turn, path)
      const review = await changeSnapshots.readReview(project, id, path)
      if (status === 'A') {
        return { path, before: snapshot ?? '', status, review }
      }
      if (snapshot === null) {
        return null
      }
      return { path, before: snapshot, status, review }
    }
  )

  // 接受一处改动后覆盖基线：把已接受内容并进基线，重新打开时不再重复展示
  ipcMain.handle(
    AI_CHANNELS.saveChangeBaseline,
    async (
      _event,
      cwd: string,
      id: string,
      turn: number,
      path: string,
      before: string
    ): Promise<void> => {
      const project = requireProjectPath(cwd)
      if (typeof id !== 'string' || id.length === 0) {
        throw new Error('sessionId 无效')
      }
      if (typeof turn !== 'number' || !Number.isInteger(turn) || turn < 1) {
        throw new Error('轮次无效')
      }
      if (typeof path !== 'string' || path.length === 0) {
        throw new Error('文件路径无效')
      }
      // 渲染进程传来的内容按不可信处理：只允许覆盖本轮确实记录过基线的文件
      if (typeof before !== 'string') {
        throw new Error('改动基线内容无效')
      }
      if (before.length > MAX_CHANGE_BASELINE_CHARS) {
        throw new Error('改动基线内容过大')
      }
      const status = await sessionStoreFor(id).changeBaselineStatus(project, id, turn, path)
      if (status === null) {
        throw new Error('该文件在本轮没有记录改动基线')
      }
      await changeSnapshots.saveBaseline(project, id, turn, path, before)
    }
  )

  // 会话级审查进度：底部变更文件面板与 diff 视图共用
  ipcMain.handle(
    AI_CHANNELS.readReviews,
    async (_event, cwd: string, id: string): Promise<AiFileReview[]> => {
      const project = requireProjectPath(cwd)
      assertSessionId(id)
      return changeSnapshots.readReviews(project, id)
    }
  )

  ipcMain.handle(
    AI_CHANNELS.saveReview,
    async (_event, cwd: string, id: string, review: AiFileReview): Promise<void> => {
      const project = requireProjectPath(cwd)
      assertSessionId(id)
      if (typeof review !== 'object' || review === null) {
        throw new Error('审查进度无效')
      }
      const { path, accepted, rejected, remaining, updatedAt } = review
      if (typeof path !== 'string' || path.length === 0) {
        throw new Error('审查进度文件路径无效')
      }
      for (const count of [accepted, rejected, remaining]) {
        if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
          throw new Error('审查进度计数无效')
        }
      }
      if (typeof updatedAt !== 'number') {
        throw new Error('审查进度时间无效')
      }
      await changeSnapshots.saveReview(project, id, review)
    }
  )
}

/**
 * 删除一个会话在磁盘上的全部产物：日志文件、改动基线与审查快照，以及它名下的浏览器页面。
 * 单条删除与批量删除共用这一条路径，免得两条路各漏清一部分。
 * @param project 会话所属项目根目录
 * @param id 会话 id
 */
async function removeSessionArtifacts(project: string, id: string): Promise<void> {
  // 会话删除后不再展示它的通知，也不再让它名下的后台子智能体继续跑
  sessionBridges.delete(id)
  abortSubagentsForSession(id)
  await sessions.remove(project, id)
  // 会话没了，它名下的排队消息也不该继续存在
  inboxes.delete(id)
  // 会话日志没了，它名下那些文件基线快照也没有了归属
  await changeSnapshots.removeSession(project, id).catch((error: unknown) => {
    console.warn('清理改动快照失败', error)
  })
  // 浏览器窗口与会话绑定，日志删除后一并关闭
  browserManager.close(id)
}

/**
 * 执行一轮对话；工作区文件系统由 IPC 边界按 cwd 建好再传进来。
 * 正常结束后如果收件箱里还有插话或排队消息，逐条接续成后续轮次：
 * 用户刚敲的话不该因为「模型恰好在这一刻答完了」而退回输入框。
 * 插话优先（它本来就想并入这一轮），其次才是明确排队的消息。
 * 中止与出错不接续——那是用户主动停止，或这一轮本身不该继续。
 * 模型能力（能否看图）在本轮开始时解析一次，随本轮快照传进循环，
 * 循环不做模型判断，只按这个布尔值决定下发什么工具、怎么重放历史与写提示词。
 */
async function startTurn(options: {
  request: AiSendRequest
  fs: FileSystemService
  inbox: PendingInbox
  model: OpenAiConfig
  signal: AbortSignal
  emit: (event: AiEvent) => void
  /** 当前模型是否开启智能体团队协作（决定是否下发 subagent 工具与委派规则） */
  teamEnabled: boolean
  /**
   * 本轮的开场输入覆盖：后台通知唤醒时直接给出内容块并标记 notice，
   * 不走用户消息的附件解析与 slash 命令。
   */
  firstInput?: { blocks: SessionBlock[]; notice: true }
  /** 后台子智能体结算通知出口：跨轮次保留，子智能体完成后仍可写回本会话 */
  onSubagentSettled?: (settlement: SubagentSettlement) => void
}): Promise<void> {
  const { request, fs, inbox, model, signal, emit } = options
  // 记忆开关与条目每轮现读：用户在设置页改完，下一条消息立即生效
  const memorySettings = getMemorySettings()
  // 收集本轮助手正文：自动提炼只读最终答复，不需要回放整段日志
  let assistantText = ''
  const emitWithCollect = (payload: AiEvent): void => {
    if (payload.type === 'text-delta') {
      assistantText += payload.text
    }
    emit(payload)
  }
  try {
    let current = request
    let initialBlocks: SessionBlock[] | undefined = options.firstInput?.blocks
    let delivery: { requestId: string; mode: AiDeliveryMode } | undefined
    let notice = options.firstInput?.notice === true
    for (;;) {
      const reason = await runTurn({
        request: current,
        ...(initialBlocks === undefined ? {} : { initialBlocks }),
        ...(delivery === undefined ? {} : { delivery }),
        ...(notice ? { notice: true } : {}),
        inbox,
        model,
        fs,
        teamEnabled: options.teamEnabled,
        observation: observations,
        questions,
        registry,
        sessions,
        changes: changeSnapshots,
        // 每轮开始时现读：用户在设置页改完，下一条消息立即生效
        settings: getAiRuntimeSettings(),
        // 已连接的 MCP 服务端同样现读：刚连上的工具这一轮就能用，说明文字进系统提示
        mcpServers: mcpManager.promptServers(),
        memory: {
          entries: memoryService.forPrompt(request.cwd),
          autoGenerate: memorySettings.autoGenerate,
          retrieval: memorySettings.retrieval
        },
        // 技能清单每轮现扫并按设置页的启用偏好过滤：改完下一条消息生效
        skills: await loadActiveSkills(request.cwd),
        capabilities: resolveModelCapabilities(model),
        emit: emitWithCollect,
        signal,
        ...(options.onSubagentSettled === undefined
          ? {}
          : { onSubagentSettled: options.onSubagentSettled })
      })
      // 中止与出错不接续：那是用户主动停止，或这一轮不该继续往下跑
      if (reason !== 'done') {
        break
      }
      // 插话优先：它是奔着当前这一轮来的，只是恰好没赶上最后一步
      const next = inbox.takeNext()
      if (next === undefined) {
        break
      }
      // 轮末剩下的消息成为下一轮的开场输入：内容块已经解析过，直接复用
      initialBlocks = [...next.message.content]
      if (next.mode === 'notice') {
        // 后台通知：不是用户输入，prompt 留空（不参与标题与记忆提炼）
        current = { ...request, prompt: '', attachments: [] }
        delivery = undefined
        notice = true
      } else {
        current = { ...request, prompt: modelTextOf(next.message.content), attachments: [] }
        delivery = { requestId: next.message.requestId, mode: next.mode }
        notice = false
      }
    }
    // 自动生成：本轮正常结束后提炼记忆，失败只记日志，不影响已经结束的对话
    if (memorySettings.autoGenerate && !signal.aborted && request.prompt.trim().length > 0) {
      void extractAndSave({
        model,
        projectPath: request.cwd,
        userText: request.prompt,
        assistantText,
        signal
      }).catch((error: unknown) => {
        console.warn('自动提炼记忆失败，已跳过', error)
      })
    }
  } catch (error) {
    emit({ type: 'error', message: errorMessage(error) })
    emit({ type: 'turn-end', reason: 'error' })
  }
}

/**
 * 会话最近一次请求所用模型的上下文窗口。
 * 重开会话时用量面板要按同一口径展示；模型被删除或读取失败时退回默认值。
 */
function sessionContextWindow(events: readonly SessionEvent[]): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type !== 'turn/start') {
      continue
    }
    // 新日志带调用设置快照：直接按当时窗口展示，不受模型配置后续改动影响
    if (typeof event.data.contextWindow === 'number' && event.data.contextWindow > 0) {
      return event.data.contextWindow
    }
    // 旧日志只有 modelConfigId，按模型配置现读
    try {
      return findModelConfigById(event.data.modelConfigId).contextWindow
    } catch {
      return DEFAULT_CONTEXT_WINDOW
    }
  }
  return DEFAULT_CONTEXT_WINDOW
}

/** 会话最近一次请求所用模型的配置主键；还没有跑过对话时返回 null */
function latestModelConfigId(events: readonly SessionEvent[]): number | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'turn/start') {
      return event.data.modelConfigId
    }
  }
  return null
}

/** 数据库里的模型配置 → 主进程调模型用的连接配置（密钥不经渲染进程） */
function toOpenAiConfig(model: ModelConfig): OpenAiConfig {
  return {
    baseUrl: model.baseUrl,
    apiKey: model.apiKey,
    modelName: model.modelName,
    contextWindow: model.contextWindow,
    reasoningEffort: model.reasoningEffort
  }
}

/** 校验渲染进程传来的请求 */
function validateRequest(request: AiSendRequest): void {
  if (!request || typeof request !== 'object') {
    throw new Error('请求参数无效')
  }
  if (typeof request.sessionId !== 'string' || request.sessionId.length === 0) {
    throw new Error('sessionId 无效')
  }
  if (typeof request.cwd !== 'string' || !isAbsolute(request.cwd)) {
    throw new Error('cwd 必须是绝对路径')
  }
  if (typeof request.prompt !== 'string') {
    throw new Error('prompt 无效')
  }
  if (typeof request.modelConfigId !== 'number' || !Number.isInteger(request.modelConfigId)) {
    throw new Error('modelConfigId 无效')
  }
  const attachments = validateAttachments(request.attachments)
  // 只发图片、不写文字是允许的；两者都为空则没有可发送的内容
  if (request.prompt.trim().length === 0 && attachments.images === 0) {
    throw new Error('prompt 不能为空')
  }
}

/**
 * 校验一次排队 / 插话请求。
 * 与普通发送同一套附件规则，只是没有 modelConfigId：这一轮用哪个模型已经定了。
 * @param request 渲染进程传来的消息
 * @throws Error 参数结构或内容不合法
 */
function validateEnqueue(request: AiEnqueueRequest): void {
  if (!request || typeof request !== 'object') {
    throw new Error('消息参数无效')
  }
  if (typeof request.sessionId !== 'string' || request.sessionId.length === 0) {
    throw new Error('sessionId 无效')
  }
  if (typeof request.cwd !== 'string' || !isAbsolute(request.cwd)) {
    throw new Error('cwd 必须是绝对路径')
  }
  if (typeof request.requestId !== 'string' || request.requestId.length === 0) {
    throw new Error('requestId 无效')
  }
  if (typeof request.prompt !== 'string') {
    throw new Error('prompt 无效')
  }
  if (request.mode !== undefined && request.mode !== 'queue' && request.mode !== 'steer') {
    throw new Error('投递方式无效')
  }
  const attachments = validateAttachments(request.attachments)
  if (request.prompt.trim().length === 0 && attachments.images === 0) {
    throw new Error('消息内容不能为空')
  }
}

/**
 * 校验消息开头的技能命令。
 * 只有以 `/` 开头的消息才可能是命令，所以普通消息不会为此多扫一次技能目录；
 * 写了 `/名字` 却没有这个可用技能时直接拒绝，前端据此把文本退回输入框。
 * @param prompt 消息正文
 * @param cwd 会话的工作区根目录
 * @throws Error 写了不存在的技能命令
 */
async function assertSkillCommands(prompt: string, cwd: string): Promise<void> {
  if (!prompt.trimStart().startsWith('/')) {
    return
  }
  const skills = await loadActiveSkills(cwd)
  const { unknown } = parseSkillCommands(prompt, skills)
  if (unknown.length > 0) {
    throw new Error(unknownSkillMessage(unknown, skills))
  }
}

/**
 * 校验一张粘贴图片的入参（IPC 边界，渲染进程的内容按不可信处理）。
 * @param input 渲染进程传来的展示名、声明格式与 base64 字节
 * @throws Error 参数结构、格式或体积不合法
 */
function assertStagedImageInput(input: AiStagedImageInput): void {
  if (typeof input !== 'object' || input === null) {
    throw new Error('图片参数无效')
  }
  const { name, mediaType, data } = input
  if (typeof name !== 'string' || name.length === 0 || name.length > 200) {
    throw new Error('图片展示名无效')
  }
  if (
    typeof mediaType !== 'string' ||
    !(PASTED_IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType)
  ) {
    throw new Error('图片格式无效')
  }
  // base64 的字符数上限按 4/3 展开，留几个字节给换行符
  const maxBase64Chars = Math.ceil(MAX_PASTED_IMAGE_BYTES / 3) * 4 + 4
  if (typeof data !== 'string' || data.length === 0 || data.length > maxBase64Chars) {
    throw new Error('图片内容无效或超过单张上限')
  }
}

/**
 * 校验附件列表，返回图片张数。
 * 文件/目录/选中行都必须是工作区内的绝对路径；粘贴的图片只有展示名与 base64 字节。
 * @param attachments 渲染进程传来的附件
 * @returns 附件里的图片张数，供「只发图片也可以」的判断使用
 */
function validateAttachments(attachments: AiSendRequest['attachments']): { images: number } {
  if (attachments === undefined) {
    return { images: 0 }
  }
  if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS) {
    throw new Error(`附件数量不能超过 ${MAX_ATTACHMENTS} 个`)
  }
  let images = 0
  for (const candidate of attachments as unknown[]) {
    if (typeof candidate !== 'object' || candidate === null) {
      throw new Error('附件参数无效')
    }
    const { path, kind, startLine, endLine, text, data, mediaType } = candidate as Record<
      string,
      unknown
    >
    if (typeof path !== 'string' || path.length === 0) {
      throw new Error('附件路径无效')
    }
    if (kind === 'image') {
      images += 1
      if (images > MAX_PASTED_IMAGES) {
        throw new Error(`一条消息最多粘贴 ${MAX_PASTED_IMAGES} 张图片`)
      }
      if (path.length > 200) {
        throw new Error('图片展示名过长')
      }
      if (
        typeof mediaType !== 'string' ||
        !(PASTED_IMAGE_MEDIA_TYPES as readonly string[]).includes(mediaType)
      ) {
        throw new Error('图片格式无效')
      }
      // base64 的字符数上限按 4/3 展开，留几个字节给换行符
      const maxBase64Chars = Math.ceil(MAX_PASTED_IMAGE_BYTES / 3) * 4 + 4
      if (typeof data !== 'string' || data.length === 0 || data.length > maxBase64Chars) {
        throw new Error('图片内容无效或超过单张上限')
      }
      continue
    }
    if (!isAbsolute(path)) {
      throw new Error('附件路径必须是绝对路径')
    }
    if (kind !== 'file' && kind !== 'directory' && kind !== 'selection') {
      throw new Error('附件类型无效')
    }
    if (kind === 'selection') {
      if (typeof text !== 'string') {
        throw new Error('选中行内容无效')
      }
      if (
        typeof startLine !== 'number' ||
        !Number.isInteger(startLine) ||
        typeof endLine !== 'number' ||
        !Number.isInteger(endLine) ||
        startLine < 1 ||
        endLine < startLine
      ) {
        throw new Error('选中行范围无效')
      }
    }
  }
  return { images }
}

/**
 * 校验渲染进程传来的项目路径。
 * 会话按项目隔离，cwd 既决定存储目录，也是 AI 工具的工作区边界。
 */
function requireProjectPath(cwd: unknown): string {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
    throw new Error('cwd 必须是绝对路径')
  }
  return cwd
}

/** 批量导出的会话 id 列表：非字符串或空串一律拒绝，避免拼出非法路径 */
function validateSessionIds(ids: unknown): string[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error('sessionId 列表无效')
  }
  if (ids.some((id) => typeof id !== 'string' || id.length === 0)) {
    throw new Error('sessionId 列表无效')
  }
  return ids
}

/**
 * 弹出导出目录选择框：单条与批量导出共用，保证两次交互参数完全一致。
 * @returns 选中的目录；用户取消时为 null
 */
async function pickExportDir(sender: WebContents): Promise<string | null> {
  const window = BrowserWindow.fromWebContents(sender)
  const options: OpenDialogOptions = {
    title: '选择导出目录',
    buttonLabel: '导出到此处',
    properties: ['openDirectory', 'createDirectory']
  }
  const result = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options)
  const targetDir = result.filePaths[0]
  return result.canceled || !targetDir ? null : targetDir
}

/** 文件名非法字符：按最严格的 Windows 规则清洗（含控制字符），三大平台都安全 */
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*]|\p{Cc}/gu

/**
 * 会话标题 → 文件名片段：去掉非法字符与首尾空白/点，过长截断。
 * 全部被清掉时退回「会话」，保证文件名始终可读。
 */
function sanitizeFileTitle(title: string): string {
  const cleaned = title.replace(INVALID_FILENAME_CHARS, '').replace(/^[. ]+|[. ]+$/g, '')
  return cleaned.length > 0 ? cleaned.slice(0, 60) : '会话'
}

/** 文件名时间戳：YYYYMMDD_HHmmss，避开冒号等非法字符 */
function formatFileTime(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/**
 * 导出文件名：<会话标题>_<时间>.jsonl。
 * 时间取会话最后活动时间（与历史列表展示一致），同名会话靠它区分；
 * 同一会话重复导出到同一目录时同名覆盖，拿到的始终是最新内容。
 */
function exportFileName(summary: AiSessionSummary | undefined, id: string): string {
  const title = sanitizeFileTitle(summary?.title ?? id)
  return `${title}_${formatFileTime(summary?.updatedAt ?? Date.now())}.jsonl`
}

/**
 * 历史日志里的工具卡片：按工具定义从参数推导，不执行工具。
 * 参数不合法或工具已下线时不给卡片，界面上只显示工具名与结果文本。
 */
function describeToolCall(name: string, rawArguments: string): ToolCardView | undefined {
  const tool = registry.get(name)
  if (!tool?.presentCall) {
    return undefined
  }
  try {
    const parsed: unknown = rawArguments.trim().length === 0 ? {} : JSON.parse(rawArguments)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined
    }
    return tool.presentCall(parsed as Record<string, unknown>)
  } catch {
    return undefined
  }
}

/** 应用退出前中止所有执行中的对话（工具都是短任务，这里只做信号收尾） */
export function abortAllAiRuns(): void {
  for (const entry of running.values()) {
    entry.controller.abort()
  }
  running.clear()
  abortAllSubagents()
}
