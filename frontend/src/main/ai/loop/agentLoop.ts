import type { AiRuntimeSettings } from '../../../shared/ai/settings'
import type {
  AiDeliveryMode,
  AiEvent,
  AiSendRequest,
  AiTurnEndReason
} from '../../../shared/ai/types'
import type { ModelCapabilities } from '../capabilities'
import type { ObservationStore } from '../fs/observation'
import type { FileSystemService } from '../fs/service'
import type { ChangeSnapshotStore } from '../changes/snapshots'
import { toContextUsage } from '../context'
import { toolImageMessage, userContentWithImages } from '../images/message'
import type { ImageRefLoader, ToolImagePayload } from '../images/message'
import { imageDataUrl, readToolImageBytes, readToolImageDataUrl } from '../images/store'
import type { ToolImageRef } from '../images/types'
import type { ChatMessage, ChatToolCall, OpenAiConfig, StreamDelta } from '../llm/openai'
import { streamChat, toOpenAiTools } from '../llm/openai'
import { buildSystemPrompt, DEFAULT_MEMORY_CONTEXT, type MemoryPromptContext } from '../prompt'
import type { DelegationPromptContext } from '../prompt'
import { toAttachmentBlocks } from '../session/attachments'
import { compactBeforeTurn } from '../session/compaction'
import type { SessionStore } from '../session/store'
import { generateTitle } from '../session/title'
import type { SessionBlock } from '../session/types'
import { attachmentsOf, imageRefsOf, modelTextOf, textOf } from '../session/view'
import type { SkillRecord } from '../skills/discover'
import { parseSkillCommands, renderSkillInstructions, unknownSkillMessage } from '../skills/command'
import { subagentPromptContext } from '../subagents/context'
import type { SubagentSettlement } from '../subagents/notice'
import { SUBAGENT_TOOL_NAME } from '../subagents/task'
import { errorMessage, type ToolExecutionResult, type ToolRegistry } from '../tools/registry'
import type { QuestionBroker } from '../questions/broker'
import type { McpPromptServer } from '../../../shared/mcp/types'
import { RepeatCallGuard } from './repeatGuard'
import type { PendingInbox, PendingMessage } from './inbox'

/** 流式累积中的工具调用（同一 index 的片段合并成一次调用） */
interface PendingCall {
  id: string
  name: string
  arguments: string
}

/** 一轮对话的依赖：全部由调用方注入，循环自身不创建服务、不碰 IPC */
export interface RunTurnOptions {
  request: AiSendRequest
  /**
   * 本轮的用户输入内容块。
   * 首轮由 request.prompt 与附件现算；插话接续成的一轮直接复用上次已解析好的内容块，
   * 不必把附件再解析、再入库一遍。
   */
  initialBlocks?: SessionBlock[]
  /**
   * 这条输入来自收件箱（上一轮收尾时剩下的排队 / 插话消息接续成这一轮）：
   * 落盘后用它通知界面，界面据此把排队行或待送达气泡换成对话里的正式气泡。
   */
  delivery?: { readonly requestId: string; readonly mode: AiDeliveryMode }
  /**
   * 本轮的开场输入是一条后台通知（如子智能体结算）而不是用户消息：
   * 落盘时标记 notice，界面展示为提示卡片。
   */
  notice?: boolean
  /** 本轮的待发收件箱：每一步开始前把用户插进来的话并进对话 */
  inbox: PendingInbox
  model: OpenAiConfig
  fs: FileSystemService
  /** 会话级“已读”观测：写工具的“先读后改”就靠它 */
  observation: ObservationStore
  /**
   * 向用户提问的协调器：ask_user_question 在这里挂起，
   * 渲染进程作答后工具才返回，本轮随之继续。
   */
  questions: QuestionBroker
  registry: ToolRegistry
  sessions: SessionStore
  /** 本轮改动的 diff 基线快照：首次改动时保存，供界面按需查看 */
  changes: ChangeSnapshotStore
  /** 本轮使用的运行参数：由调用方从设置读取，循环本身不碰数据库 */
  settings: AiRuntimeSettings
  /** 当前已连接的 MCP 服务端：进入系统提示，为空时提示词里没有 MCP 段落 */
  mcpServers?: readonly McpPromptServer[]
  /**
   * 本轮的记忆上下文：已保存的记忆与两个开关，进入系统提示。
   * 与 settings 一样由调用方从本地库读取，循环本身不碰数据库。
   */
  memory?: MemoryPromptContext
  /**
   * 本轮可用的技能（已按用户偏好过滤）：清单进系统提示，正文由 skill 工具按名字取用。
   * 由调用方在每轮开头读取（见 main/ai/index.ts）：循环自己不碰数据库，也不扫盘。
   */
  skills?: readonly SkillRecord[]
  /**
   * 当前模型是否开启智能体团队协作。
   * 关闭时不下发 subagent 工具、不写委派规则，模型也就不能创建或操作子智能体；
   * 直接调用循环的测试与子智能体会话缺省按开启处理。
   */
  teamEnabled?: boolean
  /**
   * 本轮模型的输入能力：决定下发哪些工具、历史图片怎么重放、提示词写哪几段。
   * 由调用方解析后传入（见 capabilities.ts），循环本身不判断模型。
   */
  capabilities: ModelCapabilities
  /** 事件出口：主进程里是 webContents.send，测试里可以直接收集 */
  emit: (event: AiEvent) => void
  /** 用户中止信号 */
  signal: AbortSignal
  /**
   * 跳过首轮标题润色。
   * 子智能体会话不出现在历史列表里，起名既没用又要多一次模型调用。
   */
  skipTitle?: boolean
  /**
   * 后台子智能体结算通知出口：主进程 AI 服务提供，跨轮次有效。
   * 循环只把它转交给工具上下文，由子智能体管理器在完成后调用。
   */
  onSubagentSettled?: (settlement: SubagentSettlement) => void
}

/**
 * 执行一轮对话：模型流 → 文本增量 → 工具调用 → 结果回灌 → 下一步。
 * 停止条件：模型不再请求工具、用户中止、重复调用守卫叫停、续接段数到顶或发生错误。
 * @param options 注入的依赖与本轮请求
 * @returns 这一轮的终止原因：正常完成时调用方还要看一眼收件箱，决定是否接着开下一轮
 */
export async function runTurn(options: RunTurnOptions): Promise<AiTurnEndReason> {
  const {
    request,
    inbox,
    model,
    fs,
    observation,
    questions,
    registry,
    sessions,
    changes,
    emit,
    signal,
    settings,
    capabilities,
    memory = DEFAULT_MEMORY_CONTEXT,
    skills = []
  } = options
  const { vision: supportsVision } = capabilities
  const teamEnabled = options.teamEnabled ?? true
  // 消息开头的 /名字：未知命令先拒绝，免得模型收到一条自己也看不懂的指令
  const commands = parseSkillCommands(request.prompt, skills)
  if (commands.unknown.length > 0) {
    throw new Error(unknownSkillMessage(commands.unknown, skills))
  }
  // 先落盘上一轮遗留的未闭合标记，再据此算出本轮编号
  const state = await sessions.ensure(request.cwd, request.sessionId)
  await sessions.settle(request.cwd, request.sessionId)

  // 上下文接近窗口上限时，先把较早的轮次折叠成摘要，再组装本轮请求。
  // 摘要写入日志后，下面的 initialMessages 会自然只读到摘要与其后的消息。
  try {
    await compactBeforeTurn({
      sessions,
      cwd: request.cwd,
      sessionId: request.sessionId,
      model,
      signal,
      emit
    })
  } catch (error) {
    // 用户中止：本次压缩没有落盘，按正常流程开一轮再立即收尾，
    // 日志里留下一个自洽的「已中止」轮次，而不是把异常抛到 IPC 之外
    if (!signal.aborted) {
      throw error
    }
  }

  const turn = state.turnCount + 1
  // 附件在落盘前整理成内容块：只有选中行带文本，文件/目录只记录路径与类型
  const attachments = await toAttachmentBlocks(fs, request.attachments)
  // 本轮的用户输入：首轮用这次消息拼出来；插话接续成的一轮直接用已经解析好的内容块
  const initialBlocks: SessionBlock[] = options.initialBlocks ?? [
    ...(request.prompt.length > 0 ? [{ type: 'text' as const, text: request.prompt }] : []),
    ...attachments
  ]
  // 文本模型收不了图片：与其静默丢掉，不如让这一轮明确失败
  if (
    !supportsVision &&
    initialBlocks.some((block) => block.type === 'attachment' && block.kind === 'image')
  ) {
    throw new Error('当前模型不支持图片输入，无法发送粘贴的图片')
  }
  // 技能清单由调用方在每轮开头读好：新增、删除或停用一个技能，下一条消息就生效
  const messages = await initialMessages(
    sessions,
    request,
    initialBlocks,
    options.mcpServers ?? [],
    supportsVision,
    memory,
    skills,
    commands.invoked,
    subagentPromptContext(registry, teamEnabled, options.settings.maxActiveSubagents)
  )
  // 文本模型不下发 read_image：工具列表里没有它，模型就不会为一次注定失败的调用付费
  const tools = toOpenAiTools(
    registry
      .list()
      .filter(
        (tool) =>
          (supportsVision || tool.requiresVision !== true) &&
          (teamEnabled || tool.name !== SUBAGENT_TOOL_NAME)
      )
  )
  let reason: AiTurnEndReason = 'done'

  // 首轮异步润色标题：与主回复并行，不阻塞也不影响结果；失败保留默认标题。
  // 只发了图片、没有文字时跳过：没有可概括的内容；子智能体会话不需要标题
  if (!options.skipTitle && turn === 1 && request.prompt.trim().length > 0) {
    void refineTitle(request, model, sessions, emit, signal)
  }

  emit({ type: 'turn-start', sessionId: request.sessionId, turn })
  await sessions.record(request.cwd, request.sessionId, [
    {
      type: 'turn/start',
      data: {
        turn,
        cwd: request.cwd,
        modelConfigId: request.modelConfigId,
        // 子智能体沿用父级同一份模型配置：把调用设置快照随轮次落盘，
        // 之后改配置也不会改变历史会话与子会话的窗口口径。
        modelName: model.modelName,
        contextWindow: model.contextWindow,
        reasoningEffort: model.reasoningEffort
      }
    },
    {
      type: 'user/message',
      data: {
        content: initialBlocks,
        // 插话接续成的一轮：日志里同样标出来，重开会话时气泡上还看得到「插话」
        ...(options.delivery?.mode === 'steer' ? { steering: true as const } : {}),
        ...(options.notice === true ? { notice: true as const } : {})
      }
    }
  ])
  // 送达通知放在落盘之后：界面收到的每一条插话，日志里都已经有对应的一条用户消息
  if (options.notice === true) {
    emit({ type: 'notice', text: textOf(initialBlocks) })
  } else if (options.delivery !== undefined) {
    emitDelivery(options.delivery.requestId, options.delivery.mode, initialBlocks, emit)
  }
  // 本轮已经保存过基线的文件：同一文件改多次只记录第一次改动前的内容
  const recordedChanges = new Set<string>()
  // 重复调用守卫：整轮对话共用一个实例，只有用户发新消息才会重置
  const guard = new RepeatCallGuard({
    thresholds: settings.repeatRemindThresholds,
    stopThreshold: settings.repeatStopThreshold
  })
  /** 当前是第几段（一段 = settings.maxSteps 步预算） */
  let round = 1
  /** 当前段剩余步数 */
  let budget = settings.maxSteps
  /** 已发出的模型调用步数：跨段连续编号，日志里能看出真实的执行顺序 */
  let step = 0

  try {
    while (true) {
      signal.throwIfAborted()

      // 一段预算用尽：不判失败，注入续接指令接着干；到总段数上限才真正停止
      if (budget === 0) {
        if (round >= settings.maxRounds) {
          reason = 'error'
          emit({ type: 'error', message: `达到最大自动续接段数 ${settings.maxRounds}，已停止` })
          break
        }
        round += 1
        budget = settings.maxSteps
        messages.push({ role: 'user', content: continuePrompt(round, settings) })
      }

      // 步与步之间是唯一能安全并进消息的位置：上一段已经结算完，下一次请求还没发出。
      // 用户在这一步生成过程中插的话，就从这里进入对话。
      await claimSteers({
        inbox,
        messages,
        sessions,
        cwd: request.cwd,
        sessionId: request.sessionId,
        emit,
        loadImage: supportsVision ? readToolImageDataUrl : undefined,
        skills
      })

      step += 1
      budget -= 1
      emit({ type: 'step-start', step })
      await sessions.record(request.cwd, request.sessionId, [
        { type: 'step/start', data: { turn, step } }
      ])

      const callContext: CallContext = {
        fs,
        observation,
        questions,
        registry,
        request,
        model,
        modelConfigId: request.modelConfigId,
        mcpServers: options.mcpServers ?? [],
        teamEnabled,
        sessions,
        changes,
        recordedChanges,
        turn,
        step,
        emit,
        signal,
        supportsVision,
        guard,
        stepImages: [],
        skills,
        ...(options.onSubagentSettled === undefined
          ? {}
          : { onSubagentSettled: options.onSubagentSettled })
      }

      const pending = new Map<number, PendingCall>()
      /** 已经发过「准备中」行的调用（按流式 index）：只发一次，不随参数分片重复 */
      const prepared = new Set<number>()
      /** 本步已经流出的文本：中止时要作为「中断前缀」落盘 */
      let text = ''
      /** 本步已经流出的思考过程：与正文分开累积，随 assistant 消息一起落盘 */
      let reasoning = ''
      /** assistant 消息是否已经落盘（中止结算据此决定要不要补记前缀） */
      let messageRecorded = false
      /** 本步模型请求的工具调用；只有流正常读完后才有值 */
      let toolCalls: ChatToolCall[] = []
      /** 已经写好结果的 callId：中止时用来补齐剩下的调用 */
      const answered = new Set<string>()
      /** 已经发过挂起卡片的 callId：中止时补结果才不会重复建卡片 */
      const cardShown = new Set<string>()
      /** 本步模型调用返回的真实用量；供应商未返回时保持 undefined */
      let stepUsage: StreamDelta['usage']

      try {
        for await (const delta of streamChat(model, messages, tools, signal)) {
          // 每个 chunk 都自己判一次中止：不依赖适配器有没有把 signal 真正传到连接上，
          // 用户点停止后最多再丢这一帧，不会继续把内容推到界面上
          signal.throwIfAborted()
          if (delta.reasoning) {
            reasoning += delta.reasoning
            emit({ type: 'reasoning-delta', text: delta.reasoning })
          }
          text += appendDelta(delta, pending, prepared, emit)
          if (delta.usage) {
            stepUsage = delta.usage
          }
        }
        signal.throwIfAborted()
        toolCalls = finishCalls(pending)

        // 只推真实用量：拿到 usage 后立刻更新面板，没拿到就保持上一次的值
        if (stepUsage) {
          emit({ type: 'context-usage', usage: toContextUsage(stepUsage, model.contextWindow) })
        }

        // 有文本、思考或工具调用才写 assistant 消息；空响应直接结束本轮
        if (text.length > 0 || reasoning.length > 0 || toolCalls.length > 0) {
          // 只有思考、没有正文也没有调用时不进消息序列：空 assistant 消息会让下一次请求变非法
          if (text.length > 0 || toolCalls.length > 0) {
            messages.push({
              role: 'assistant',
              content: text.length > 0 ? text : null,
              ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
              ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {})
            })
          }
          await sessions.record(request.cwd, request.sessionId, [
            {
              type: 'assistant/message',
              data: { turn, step, content: toBlocks(reasoning, text, toolCalls) }
            }
          ])
          messageRecorded = true
        }

        // 工具执行属于本步，step/end 要等它们全部回报之后再写
        let stoppedByGuard = false
        for (const [index, call] of toolCalls.entries()) {
          signal.throwIfAborted()
          cardShown.add(call.id)
          const stop = await executeCall(call, messages, callContext)
          answered.add(call.id)
          if (!stop) {
            continue
          }
          // 判定原地打转：本步剩下的调用不再执行，但必须补结果，
          // 否则历史里这条 assistant 消息的 tool_calls 会有去无回
          for (const rest of toolCalls.slice(index + 1)) {
            await recordSkippedCall(rest, messages, callContext)
          }
          stoppedByGuard = true
          break
        }
        // 图片统一在全部工具结果之后发送：tool 消息必须连续，
        // 中间插一条用户消息会被严格的服务商判成「缺 tool 结果」
        await flushStepImages(callContext.stepImages, messages)
        await sessions.record(request.cwd, request.sessionId, [
          {
            type: 'step/end',
            // usage 随日志保存：重开会话时直接展示最后一次真实计数
            data: { turn, step, ...(stepUsage ? { usage: stepUsage } : {}) }
          }
        ])

        if (stoppedByGuard) {
          reason = 'error'
          break
        }
        // 没有工具调用时本轮通常就结束了；但如果用户刚插了话，必须再走一步把这段话送进模型，
        // 否则它会一直压到轮末才被当成下一轮的输入。
        if (toolCalls.length === 0 && !inbox.hasSteers && !inbox.hasNotices) {
          break
        }
      } catch (error) {
        if (!signal.aborted) {
          throw error
        }
        // 用户中止：先把这一步结算成日志自洽的状态，再把中止继续向外传播
        await settleAbortedStep({
          reasoning,
          text,
          messageRecorded,
          stepUsage,
          toolCalls,
          answered,
          cardShown,
          messages,
          context: callContext
        })
        throw error
      }
    }
  } catch (error) {
    if (signal.aborted) {
      reason = 'aborted'
    } else {
      reason = 'error'
      emit({ type: 'error', message: errorMessage(error) })
    }
  } finally {
    // 无论正常结束还是中断，都闭合这一轮：留下的历史就是用户下次能看到的全部内容
    try {
      await sessions.record(request.cwd, request.sessionId, [
        { type: 'turn/end', data: { turn, reason } }
      ])
    } catch (error) {
      // 日志写失败不能吞掉本轮结论，先让界面看到错误再照常通知结束
      emit({ type: 'error', message: errorMessage(error) })
    }
    emit({ type: 'turn-end', reason })
  }
  return reason
}

/**
 * 组装本次请求的消息序列：系统提示每轮现算，历史从日志重放得到。
 * 系统提示不入库，改 prompt.ts 后对所有历史会话立即生效。
 * @param blocks 本轮用户输入的内容块（历史里的附件已由重放展开）
 * @param supportsVision 当前模型能否看图：决定提示词里的看图规则与历史图片是否重放
 * @param memory 本轮的记忆上下文：已保存的记忆与两个开关
 * @param skills 本轮发现的技能：清单进系统提示，正文由 skill 工具按需取用
 * @param invoked 消息开头的 /名字 命中的技能：正文直接下发，不经模型自行决定
 */
async function initialMessages(
  sessions: SessionStore,
  request: AiSendRequest,
  blocks: readonly SessionBlock[],
  mcpServers: readonly McpPromptServer[],
  supportsVision: boolean,
  memory: MemoryPromptContext,
  skills: readonly SkillRecord[],
  invoked: readonly SkillRecord[],
  delegation?: DelegationPromptContext
): Promise<ChatMessage[]> {
  // 文本模型不回放历史图片：它们本来就看不了，发过去只会被网关拒绝
  const loadImage = supportsVision ? readToolImageDataUrl : undefined
  const history = await sessions.history(request.cwd, request.sessionId, loadImage)
  const systemMessage: ChatMessage = {
    role: 'system',
    content: buildSystemPrompt(
      request.cwd,
      process.platform,
      mcpServers,
      { vision: supportsVision },
      memory,
      skills,
      delegation
    )
  }
  // /名字 点名的技能：正文插在用户消息之前，与 skill 工具加载到的内容同源
  const instructions = renderSkillInstructions(invoked)
  const userMessage = await toUserMessage(blocks, loadImage)
  return [
    systemMessage,
    ...history,
    ...(instructions === undefined ? [] : [{ role: 'user' as const, content: instructions }]),
    userMessage
  ]
}

/**
 * 把内容块转成一条发给模型的用户消息。
 * 历史里有图片时同样走这里：文本模型只拿文字，看得懂图的模型拿真正的图片内容。
 * @param blocks 用户输入的内容块（文本、附件与已入库的图片引用）
 * @param loadImage 图片取字节方式；不给时只发文字
 */
async function toUserMessage(
  blocks: readonly SessionBlock[],
  loadImage: ImageRefLoader | undefined
): Promise<ChatMessage> {
  const text = modelTextOf(blocks)
  return {
    role: 'user',
    content:
      loadImage === undefined
        ? text
        : await userContentWithImages(text, imageRefsOf(blocks), loadImage)
  }
}

/**
 * 把收件箱里的插话并进当前对话。
 * 送达顺序与入队顺序一致：先写入日志，再通知界面，最后追加到下一条模型请求。
 * 插话里写 `/名字` 与正式消息同一套口径：正文随这条插话一起进请求，不落盘。
 * 后台通知（子智能体结算）同样在这里并入：它不是用户消息，展示为提示卡片。
 * @param options 收件箱、正在拼装的请求消息与落盘所需的会话信息
 */
async function claimSteers(options: {
  inbox: PendingInbox
  messages: ChatMessage[]
  sessions: SessionStore
  cwd: string
  sessionId: string
  emit: (event: AiEvent) => void
  loadImage: ImageRefLoader | undefined
  /** 本轮可用的技能：插话开头的 /名字 据此加载正文 */
  skills: readonly SkillRecord[]
}): Promise<void> {
  const { inbox, messages, sessions, cwd, sessionId, emit, loadImage, skills } = options
  const notices = inbox.claimNotices()
  for (const notice of notices) {
    messages.push(await toUserMessage(notice.content, loadImage))
    await sessions.record(cwd, sessionId, [
      { type: 'user/message', data: { content: [...notice.content], notice: true } }
    ])
    emit({ type: 'notice', text: textOf(notice.content) })
  }
  if (!inbox.hasSteers) {
    return
  }
  const claimed: PendingMessage[] = inbox.claimSteers()
  for (const message of claimed) {
    const invoked = parseSkillCommands(modelTextOf(message.content), skills).invoked
    const instructions = renderSkillInstructions(invoked)
    if (instructions !== undefined) {
      messages.push({ role: 'user', content: instructions })
    }
    messages.push(await toUserMessage(message.content, loadImage))
    await sessions.record(cwd, sessionId, [
      { type: 'user/message', data: { content: [...message.content], steering: true } }
    ])
    emitDelivery(message.requestId, 'steer', message.content, emit)
  }
}

/** 通知界面一条排队 / 插话消息已经进入对话 */
function emitDelivery(
  requestId: string,
  mode: AiDeliveryMode,
  blocks: readonly SessionBlock[],
  emit: (event: AiEvent) => void
): void {
  emit({
    type: 'delivery',
    requestId,
    mode,
    text: textOf(blocks),
    attachments: attachmentsOf(blocks)
  })
}

/** 把一步的输出转成落盘内容块：思考在最前，随后是正文与工具调用（按模型给出的顺序） */
function toBlocks(
  reasoning: string,
  text: string,
  toolCalls: readonly ChatToolCall[]
): SessionBlock[] {
  const blocks: SessionBlock[] = []
  if (reasoning.length > 0) {
    blocks.push({ type: 'reasoning', text: reasoning })
  }
  if (text.length > 0) {
    blocks.push({ type: 'text', text })
  }
  for (const call of toolCalls) {
    blocks.push({
      type: 'tool-call',
      id: call.id,
      name: call.function.name,
      arguments: call.function.arguments
    })
  }
  return blocks
}

/**
 * 处理一帧流式增量：文本转成事件，工具调用片段按 index 累积。
 * 一旦某个调用已经知道 id 与名字，就先推一条「准备中」事件：
 * 参数往往要流好一会儿（write 的整份文件内容），界面能提前看到即将执行哪个工具。
 * 真正的 tool-call 事件在流读完后发出，按同一 callId 把这个行升级为执行中。
 * @returns 本帧新增的文本（无文本时为空串）
 */
function appendDelta(
  delta: StreamDelta,
  pending: Map<number, PendingCall>,
  prepared: Set<number>,
  emit: (event: AiEvent) => void
): string {
  if (delta.text) {
    emit({ type: 'text-delta', text: delta.text })
  }
  for (const part of delta.toolCalls ?? []) {
    const current = pending.get(part.index) ?? { id: '', name: '', arguments: '' }
    if (part.id) current.id = part.id
    if (part.name) current.name = part.name
    if (part.argumentsDelta) current.arguments += part.argumentsDelta
    pending.set(part.index, current)
    // id 与名字可能不同帧到达：两条都齐了再发，且每个 index 只发一次
    if (!prepared.has(part.index) && current.id.length > 0 && current.name.length > 0) {
      prepared.add(part.index)
      emit({ type: 'tool-preparing', callId: current.id, name: current.name })
    }
  }
  return delta.text ?? ''
}

/** 把累积片段整理成可执行的调用：按 index 排序，缺失 id 时补一个稳定值 */
function finishCalls(pending: Map<number, PendingCall>): ChatToolCall[] {
  return [...pending.entries()]
    .sort(([left], [right]) => left - right)
    .filter(([, call]) => call.name.length > 0)
    .map(([index, call]) => ({
      id: call.id.length > 0 ? call.id : `call_${index}`,
      type: 'function' as const,
      function: { name: call.name, arguments: call.arguments }
    }))
}

/** 工具执行与结果回灌共用的上下文 */
interface CallContext {
  fs: FileSystemService
  observation: ObservationStore
  questions: QuestionBroker
  registry: ToolRegistry
  request: AiSendRequest
  /** 本轮模型连接：子智能体沿用同一份模型配置 */
  model: OpenAiConfig
  /** 本轮模型配置主键：写进子会话的 turn/start，用量面板才能按同一口径展示 */
  modelConfigId: number
  /** 当前已连接的 MCP 服务端：子智能体的系统提示要与它的工具清单一致 */
  mcpServers: readonly McpPromptServer[]
  /** 当前模型是否开启智能体团队协作：关闭时拒绝 subagent 工具调用 */
  teamEnabled: boolean
  sessions: SessionStore
  changes: ChangeSnapshotStore
  /** 本轮已保存基线的文件路径：每个文件只记第一次改动前的内容 */
  recordedChanges: Set<string>
  turn: number
  step: number
  emit: (event: AiEvent) => void
  signal: AbortSignal
  /** 当前模型是否声明支持图片输入（图片工具的门禁） */
  supportsVision: boolean
  /** 跨步骤累计的重复调用守卫 */
  guard: RepeatCallGuard
  /** 本步工具产出的图片：全部工具执行完后统一附进下一条用户消息 */
  stepImages: ToolImageRef[]
  /** 本轮可用的技能：进 ToolContext，供 skill 工具按名字取用 */
  skills: readonly SkillRecord[]
  /** 后台子智能体结算通知出口：转交给 subagent 工具 */
  onSubagentSettled?: (settlement: SubagentSettlement) => void
}

/**
 * 执行一次工具调用，把结果落盘后作为 tool 消息回灌给模型。
 * @returns 是否因重复调用守卫叫停而中止本轮
 */
async function executeCall(
  call: ChatToolCall,
  messages: ChatMessage[],
  context: CallContext
): Promise<boolean> {
  const { fs, observation, registry, request, signal, guard } = context
  emitToolCall(call, context)

  const action = guard.observe(call.function.name, call.function.arguments)
  if (action.kind === 'stop') {
    // 不再执行这次调用：用失败结果收尾，日志与消息序列才能保持自洽
    context.emit({ type: 'error', message: action.text })
    await writeToolResult(call, { ok: false, text: action.text }, messages, context)
    return true
  }

  const result = await registry.execute(call.function.name, call.function.arguments, {
    fs,
    cwd: request.cwd,
    sessionId: request.sessionId,
    callId: call.id,
    questions: context.questions,
    observation,
    signal,
    supportsVision: context.supportsVision,
    skills: context.skills,
    model: context.model,
    modelConfigId: context.modelConfigId,
    mcpServers: context.mcpServers,
    teamEnabled: context.teamEnabled,
    // 子智能体的文件改动发生在另一次 runTurn 里，由这里转交给界面
    notifyFilesChanged: (paths) => context.emit({ type: 'file-changed', paths: [...paths] }),
    ...(context.onSubagentSettled === undefined
      ? {}
      : { onSubagentSettled: context.onSubagentSettled })
  })
  await writeToolResult(call, result, messages, context)

  // 提醒紧跟在工具结果之后：模型下一步就能看到；不进日志，历史重放时自然消失
  if (action.kind === 'remind') {
    messages.push({ role: 'user', content: action.text })
  }
  return false
}

/** 通知界面出现一张挂起卡片；参数解析失败时给空对象，真正的错误交给注册表回报 */
function emitToolCall(call: ChatToolCall, context: CallContext): void {
  const args = safeParseArguments(call.function.arguments)
  const card = context.registry.get(call.function.name)?.presentCall?.(args)
  context.emit({
    type: 'tool-call',
    callId: call.id,
    name: call.function.name,
    args,
    turn: context.turn,
    ...(card ? { card } : {})
  })
}

/**
 * 因守卫叫停而不再执行的调用也要走一遍结果回灌：
 * 界面上的挂起卡片要收尾，日志里每个 tool_call 也必须有对应的 tool/result。
 */
async function recordSkippedCall(
  call: ChatToolCall,
  messages: ChatMessage[],
  context: CallContext
): Promise<void> {
  emitToolCall(call, context)
  await writeToolResult(
    call,
    { ok: false, text: '因检测到重复调用，本次调用未执行' },
    messages,
    context
  )
}

/** 被用户中止打断的调用，用这条结果收尾（工具本身没有跑完，不能报成功） */
const CANCELED_CALL_TEXT = '用户中止了这一轮对话，本次调用未完成'

/**
 * 中止结算：把被中止打断的那一步补成日志自洽、界面也解释得通的状态。
 *
 * 规则与 deepseek-harness 保持一致：
 * - 已经流出的文本保留，记成一条 interrupted 的助手消息——用户屏幕上看到的就是它；
 * - 流没读完就中断时，这一帧里还没发出去的工具调用一律丢弃：
 *   中断发生在派发之前，保留一个 tool_call 就必须附带一条伪造的结果；
 * - 已经落盘的调用用「已取消」收尾，否则历史里会留下有去无回的 tool_calls，
 *   下一次请求会因为工具结果缺失而直接失败；
 * - step/end 一定要写，不能留下只有 step/start 的悬空步骤。
 * @param options 中止那一刻这一步的全部状态
 */
async function settleAbortedStep(options: {
  reasoning: string
  text: string
  messageRecorded: boolean
  stepUsage: StreamDelta['usage']
  toolCalls: readonly ChatToolCall[]
  answered: ReadonlySet<string>
  cardShown: ReadonlySet<string>
  messages: ChatMessage[]
  context: CallContext
}): Promise<void> {
  const {
    reasoning,
    text,
    messageRecorded,
    stepUsage,
    toolCalls,
    answered,
    cardShown,
    messages,
    context
  } = options
  const { request, sessions, turn, step, emit } = context
  try {
    // 思考与文本一样保留中断前的片段：屏幕上已经看到的内容，日志里也要能重放出来
    if ((reasoning.length > 0 || text.length > 0) && !messageRecorded) {
      const content: SessionBlock[] = []
      if (reasoning.length > 0) {
        content.push({ type: 'reasoning', text: reasoning })
      }
      if (text.length > 0) {
        content.push({ type: 'text', text })
      }
      await sessions.record(request.cwd, request.sessionId, [
        {
          type: 'assistant/message',
          data: { turn, step, content, interrupted: true }
        }
      ])
    }
    for (const call of messageRecorded ? toolCalls : []) {
      if (answered.has(call.id)) {
        continue
      }
      // 还没轮到执行的调用在界面上没有卡片，先补一张再收尾
      if (!cardShown.has(call.id)) {
        emitToolCall(call, context)
      }
      await writeToolResult(call, { ok: false, text: CANCELED_CALL_TEXT }, messages, context, true)
    }
    await sessions.record(request.cwd, request.sessionId, [
      {
        type: 'step/end',
        data: { turn, step, ...(stepUsage ? { usage: stepUsage } : {}) }
      }
    ])
  } catch (error) {
    // 结算失败不能吞掉中止本身：先让界面看到错误，再继续向外传播
    emit({ type: 'error', message: errorMessage(error) })
  }
}

/**
 * 把一次调用的结果推给界面、写入日志并回灌模型。
 * @param stopped 用户中止导致的收尾结果：界面展示为「已停止」而不是失败
 */
async function writeToolResult(
  call: ChatToolCall,
  result: ToolExecutionResult,
  messages: ChatMessage[],
  context: CallContext,
  stopped = false
): Promise<void> {
  const { request, sessions, turn, step, emit } = context
  // 本轮第一次改这个文件：先保存改动前快照，界面上的改动行一出现就可以点开 diff
  await recordChangeBaseline(result, context)
  emit({
    type: 'tool-result',
    callId: call.id,
    ok: result.ok,
    text: result.text,
    turn,
    ...(stopped ? { stopped: true as const } : {}),
    ...(result.card ? { card: result.card } : {})
  })
  // 写工具落盘后通知界面：文件树与已打开的编辑器需要跟着变
  if (result.changedPaths && result.changedPaths.length > 0) {
    emit({ type: 'file-changed', paths: result.changedPaths })
  }
  await sessions.record(request.cwd, request.sessionId, [
    {
      type: 'tool/result',
      data: {
        turn,
        step,
        callId: call.id,
        name: call.function.name,
        ok: result.ok,
        text: result.text,
        ...(stopped ? { stopped: true as const } : {}),
        // 卡片随日志保存，历史重放才能与实时看到的一致
        ...(result.card ? { card: result.card } : {}),
        // 图片只存引用：字节在 userData 的图片存储里，日志不跟着膨胀
        ...(result.image ? { image: result.image } : {})
      }
    }
  ])
  messages.push({ role: 'tool', tool_call_id: call.id, content: result.text })
  if (result.image) {
    context.stepImages.push(result.image)
  }
}

/**
 * 把本步工具产出的图片附成一条用户消息。
 * 字节读不回来（对象被删/损坏）时该张图片从请求里省略：
 * 工具结果的文字说明还在，宁可少一张图也不要让整轮请求失败。
 * @param images 本步产出的图片引用，按工具调用顺序
 * @param messages 正在拼装的请求消息
 */
async function flushStepImages(
  images: readonly ToolImageRef[],
  messages: ChatMessage[]
): Promise<void> {
  if (images.length === 0) {
    return
  }
  const payloads: ToolImagePayload[] = []
  for (const ref of images) {
    const data = await readToolImageBytes(ref)
    if (data === undefined) {
      console.warn(`图片对象缺失或校验失败，本次请求省略该图片：${ref.storeName}`)
      continue
    }
    payloads.push({ ref, dataUrl: imageDataUrl(data, ref.mediaType) })
  }
  const message = toolImageMessage(payloads)
  if (message !== undefined) {
    messages.push(message)
  }
}

/**
 * 记录本轮某个文件的改动基线。
 *
 * 只改第一次：同一文件后续再改，基线仍然是本轮开始时的内容，
 * 因此界面上看到的是「本轮全部改动」而不是最后一次编辑的片段。
 * 快照写入失败不影响本轮对话本身，只是这个文件暂时没有 diff 可看。
 */
async function recordChangeBaseline(
  result: ToolExecutionResult,
  context: CallContext
): Promise<void> {
  const change = result.change
  if (!result.ok || !change || context.recordedChanges.has(change.path)) {
    return
  }
  context.recordedChanges.add(change.path)
  try {
    const saved = await context.changes.saveBaseline(
      context.request.cwd,
      context.request.sessionId,
      context.turn,
      change.path,
      change.before
    )
    // 新建文件的基线是空串（无需快照）；修改文件必须有快照才记事件
    if (change.status === 'A' || saved) {
      await context.sessions.record(context.request.cwd, context.request.sessionId, [
        {
          type: 'file/baseline',
          data: { turn: context.turn, path: change.path, status: change.status }
        }
      ])
    }
  } catch (error) {
    console.warn(`保存改动基线失败：${change.path}`, error)
  }
}

/**
 * 用模型润色会话标题。
 * 与 deepseek-harness 的 first-prompt provider 一致：只在首轮跑一次，
 * 用户已手工改名（autoTitle=false）时不覆盖，失败保留默认标题。
 */
async function refineTitle(
  request: AiSendRequest,
  model: OpenAiConfig,
  sessions: SessionStore,
  emit: (event: AiEvent) => void,
  signal: AbortSignal
): Promise<void> {
  const title = await generateTitle(model, request.prompt, signal)
  if (title === null) {
    return
  }
  try {
    const applied = await sessions.updateAutoTitle(request.cwd, request.sessionId, title)
    if (applied) {
      emit({ type: 'session-title', title })
    }
  } catch (error) {
    console.warn('保存会话标题失败', error)
  }
}

/**
 * 步数预算用尽时注入的续接指令。
 * 只进内存消息序列、不落盘：它描述的是“同一轮对话继续干”，不是用户新说的话。
 */
function continuePrompt(round: number, settings: AiRuntimeSettings): string {
  return (
    '<auto_continue>\n' +
    `上一段工作已用满 ${settings.maxSteps} 步预算。继续推进同一个任务（第 ${round}/${settings.maxRounds} 段）：\n` +
    '1. 先核对工作区当前状态，不要假设之前的改动已经生效；\n' +
    '2. 从上次中断的地方接着做，不要重复已经完成的工作；\n' +
    '3. 任务全部完成时直接给出最终结论。\n' +
    '</auto_continue>'
  )
}

/** 展示用：参数解析失败时给空对象，真正的错误交给注册表回报 */
function safeParseArguments(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = raw.trim().length === 0 ? {} : JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}
