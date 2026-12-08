/**
 * 排队 / 插话冒烟测试：验证双队列的取走语义、会话日志里的落盘与回放，
 * 以及真实 HTTP/SSE 路径上「插话进当前轮、排队消息成为下一轮」的行为。
 *
 * 与 test:compaction 同样的理由：项目没有前端测试运行器，
 * 用 rolldown 把不依赖 Electron 的主进程模块打成 CJS 后直接跑
 * （见 package.json 的 test:steering）。SessionStore 在临时目录里跑真实文件。
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChangeSnapshotStore } from '../src/main/ai/changes/snapshots'
import { LocalFileSystem } from '../src/main/ai/fs/service'
import { ObservationStore } from '../src/main/ai/fs/observation'
import { runTurn } from '../src/main/ai/loop/agentLoop'
import type { RunTurnOptions } from '../src/main/ai/loop/agentLoop'
import { MAX_PENDING_STEERING, MAX_QUEUED_TURNS, PendingInbox } from '../src/main/ai/loop/inbox'
import type { PendingMessage } from '../src/main/ai/loop/inbox'
import { QuestionBroker } from '../src/main/ai/questions/broker'
import { SessionStore } from '../src/main/ai/session/store'
import type { SessionEventInput } from '../src/main/ai/session/types'
import { toMessageViews } from '../src/main/ai/session/view'
import { ToolRegistry } from '../src/main/ai/tools/registry'
import { DEFAULT_AI_RUNTIME_SETTINGS } from '../src/shared/ai/settings'
import type { AiEvent } from '../src/shared/ai/types'

/** 断言失败即退出，避免后续断言给出误导性的连锁错误 */
function assert(condition: boolean, message: string): void {
  if (!condition) {
    console.error(`✗ ${message}`)
    process.exit(1)
  }
  console.log(`✓ ${message}`)
}

/** 一条只带文本的待发消息 */
function textMessage(requestId: string, text: string): PendingMessage {
  return {
    requestId,
    content: [{ type: 'text' as const, text }],
    time: Date.now()
  }
}

/** 双队列：两种投递方式互不干扰，取走顺序与上限都要明确 */
function checkInbox(): void {
  const inbox = new PendingInbox()
  assert(inbox.isEmpty && inbox.steerCount === 0 && inbox.queuedCount === 0, '空收件箱不报告待发')

  inbox.steer(textMessage('s1', '先别改测试'))
  inbox.steer(textMessage('s2', '顺便补一条回归'))
  assert(inbox.steerCount === 2, '两条插话都排进插话队列')

  const claimed = inbox.claimSteers()
  assert(
    claimed.map((item) => item.requestId).join(',') === 's1,s2',
    'claimSteers 按入队顺序取走全部插话'
  )
  assert(!inbox.hasSteers, 'claimSteers 之后插话队列为空')

  inbox.enqueue(textMessage('q1', '等下一轮再说'))
  inbox.enqueue(textMessage('q2', '这条也排队'))
  assert(inbox.queuedCount === 2, '排队消息进下一轮队列')
  assert(inbox.queued()[0]?.requestId === 'q1', '排队消息按入队顺序展示')

  inbox.steer(textMessage('s3', '还有一条插话'))
  const first = inbox.takeNext()
  assert(first?.mode === 'steer' && first.message.requestId === 's3', '轮末接续时插话优先')
  const second = inbox.takeNext()
  assert(second?.mode === 'queue' && second.message.requestId === 'q1', '插话取完后接续排队消息')
  assert(inbox.queuedCount === 1, '接续只取走一条排队消息')

  assert(inbox.moveToSteer('q2')?.requestId === 'q2', '「插话发送」把排队消息挪进插话队列')
  assert(inbox.steerCount === 1 && inbox.queuedCount === 0, '挪动之后两条队列各自的数量正确')
  assert(inbox.remove('q2')?.requestId === 'q2', '删除可以作用在插话队列')
  assert(inbox.remove('missing') === undefined, '删除不存在的消息返回 undefined')

  let rejected = ''
  try {
    inbox.steer(textMessage('s4', '重复 id'))
  } catch (error) {
    rejected = error instanceof Error ? error.message : String(error)
  }
  assert(rejected === '', '同一个 id 在删除后可以重新使用')
  assert(inbox.remove('s4')?.requestId === 's4', '删除之后插话队列回到空态')

  for (let index = 0; index < MAX_PENDING_STEERING; index += 1) {
    inbox.steer(textMessage(`full-${index}`, `插话 ${index}`))
  }
  rejected = ''
  try {
    inbox.steer(textMessage('overflow', '超出上限'))
  } catch (error) {
    rejected = error instanceof Error ? error.message : String(error)
  }
  assert(rejected.includes(String(MAX_PENDING_STEERING)), '插话超过上限时拒绝并说明上限')

  const cleared = inbox.clearSteers()
  assert(cleared.length === MAX_PENDING_STEERING, 'clearSteers 返回全部未送达插话')
  assert(inbox.isEmpty, '清掉插话后收件箱为空')

  inbox.steer(textMessage('dup-1', '第一条'))
  rejected = ''
  try {
    inbox.enqueue(textMessage('dup-1', '跨队列重复 id'))
  } catch (error) {
    rejected = error instanceof Error ? error.message : String(error)
  }
  assert(rejected.includes('已经在队列里'), '两条队列共用的 id 必须唯一')
  inbox.clearAll()

  for (let index = 0; index < MAX_QUEUED_TURNS; index += 1) {
    inbox.enqueue(textMessage(`queued-${index}`, `排队 ${index}`))
  }
  rejected = ''
  try {
    inbox.enqueue(textMessage('queued-overflow', '超出上限'))
  } catch (error) {
    rejected = error instanceof Error ? error.message : String(error)
  }
  assert(rejected.includes(String(MAX_QUEUED_TURNS)), '排队消息超过上限时拒绝并说明上限')
  assert(inbox.clearAll().length === MAX_QUEUED_TURNS, 'clearAll 丢弃两条队列的全部消息')
  assert(inbox.isEmpty, 'clearAll 之后收件箱为空')
}

/** 日志与展示：插话写在轮次内部，重放顺序与气泡标记都要保持 */
async function checkSessionLog(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'scoder-steering-'))
  const cwd = join(root, 'project')
  try {
    const store = new SessionStore(() => root)
    const sessionId = 'session-steering'
    const events: SessionEventInput[] = [
      { type: 'turn/start', data: { turn: 1, cwd, modelConfigId: 1 } },
      { type: 'user/message', data: { content: [{ type: 'text', text: '先看一下项目结构' }] } },
      { type: 'step/start', data: { turn: 1, step: 1 } },
      {
        type: 'assistant/message',
        data: { turn: 1, step: 1, content: [{ type: 'text', text: '我先列一下目录。' }] }
      },
      {
        type: 'user/message',
        data: { content: [{ type: 'text', text: '顺便把测试也补上' }], steering: true }
      },
      { type: 'step/start', data: { turn: 1, step: 2 } },
      {
        type: 'assistant/message',
        data: { turn: 1, step: 2, content: [{ type: 'text', text: '好，先补测试再改实现。' }] }
      },
      { type: 'step/end', data: { turn: 1, step: 2 } },
      { type: 'turn/end', data: { turn: 1, reason: 'done' } }
    ]
    await store.record(cwd, sessionId, events)

    const history = await store.history(cwd, sessionId)
    assert(
      history.map((message) => message.role).join(',') === 'user,assistant,user,assistant',
      '插话夹在同一轮的两次模型回复之间，而不是另起一轮'
    )
    assert(String(history[2]?.content).includes('顺便把测试也补上'), '重放时插话原样进入模型上下文')

    const views = toMessageViews(await store.events(cwd, sessionId))
    assert(
      views.map((view) => view.kind).join(',') === 'user,assistant,user,assistant,turn-footer',
      '展示顺序与事件顺序一致'
    )
    assert(views[0]?.kind === 'user' && views[0].steering === undefined, '普通消息不标插话')
    assert(
      views[2]?.kind === 'user' && views[2].steering === true,
      '重开会话时插话仍带 steering 标记'
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** 假模型服务端收到的一次请求：只保留断言关心的字段 */
interface RecordedRequest {
  messages: { role: string; content: unknown }[]
}

/** 本机假模型：按请求顺序回固定文本，不访问外部网络 */
async function fakeModel(): Promise<{
  baseUrl: string
  recorded: RecordedRequest[]
  close: () => void
}> {
  const recorded: RecordedRequest[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    request.on('end', () => {
      let payload: { messages?: unknown[]; tools?: unknown[] } = {}
      try {
        payload = JSON.parse(body) as typeof payload
      } catch {
        // 空请求体按「没有工具」处理：只影响标题请求的回复文案
      }
      const hasTools = Array.isArray(payload.tools) && payload.tools.length > 0
      if (hasTools) {
        recorded.push({ messages: (payload.messages ?? []) as RecordedRequest['messages'] })
      }
      const text = hasTools
        ? recorded.length === 1
          ? '我先看一下目录。'
          : '收到，我继续处理。'
        : '看看这个项目'
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`
      )
      response.write('data: [DONE]\n\n')
      response.end()
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    recorded,
    close: () => {
      server.close()
    }
  }
}

/** 只为一个占位工具存在的注册表：让主请求带上 tools，标题请求因此可以被识别出来 */
function dummyRegistry(): ToolRegistry {
  const registry = new ToolRegistry()
  registry.register({
    name: 'read',
    description: '冒烟测试占位工具',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ ok: true, text: '' })
  })
  return registry
}

/** 一轮对话的公共依赖；每个场景独立，互不影响 */
type ScenarioDeps = Pick<
  RunTurnOptions,
  | 'model'
  | 'fs'
  | 'observation'
  | 'questions'
  | 'registry'
  | 'sessions'
  | 'changes'
  | 'settings'
  | 'capabilities'
>

async function scenario(
  root: string,
  baseUrl: string
): Promise<{ project: string; store: SessionStore; deps: ScenarioDeps }> {
  const project = join(root, 'project')
  await mkdir(project, { recursive: true })
  const store = new SessionStore(() => root)
  return {
    project,
    store,
    deps: {
      model: {
        baseUrl,
        apiKey: 'test',
        modelName: 'fake-model',
        contextWindow: 8000,
        reasoningEffort: 'low'
      },
      fs: await LocalFileSystem.create(project),
      observation: new ObservationStore(),
      questions: new QuestionBroker(),
      registry: dummyRegistry(),
      sessions: store,
      changes: new ChangeSnapshotStore(() => join(root, 'changes')),
      settings: { ...DEFAULT_AI_RUNTIME_SETTINGS, maxSteps: 6 },
      capabilities: { vision: false }
    }
  }
}

/**
 * 插话：第一次模型回复还在流式生成时插话，
 * 这段话应该在同一个 runTurn 的下一次模型请求里出现，而不是另起一轮。
 */
async function checkSteerDelivery(): Promise<void> {
  const model = await fakeModel()
  const root = await mkdtemp(join(tmpdir(), 'scoder-steer-loop-'))
  try {
    const { project, store, deps } = await scenario(root, model.baseUrl)
    const inbox = new PendingInbox()
    const events: AiEvent[] = []
    let steered = false
    const sessionId = 'session-steer'
    const reason = await runTurn({
      request: { sessionId, modelConfigId: 1, cwd: project, prompt: '看看这个项目' },
      inbox,
      ...deps,
      emit: (event) => {
        events.push(event)
        // 第一次回复开始流式输出时插话：模拟用户看到 AI 正在思考时补充要求
        if (event.type === 'text-delta' && !steered) {
          steered = true
          inbox.steer(textMessage('steer-1', '顺便把测试也补上'))
        }
      },
      signal: new AbortController().signal
    })

    assert(reason === 'done', '插话送达后这一轮正常收尾')
    assert(model.recorded.length === 2, '插话没有另开一轮：同一个 runTurn 里又发了一次模型请求')
    const second = model.recorded[1]?.messages ?? []
    assert(
      second.some(
        (message) => message.role === 'user' && String(message.content).includes('顺便把测试也补上')
      ),
      '第二次模型请求里带着插话'
    )
    assert(
      events.some(
        (event) =>
          event.type === 'delivery' && event.requestId === 'steer-1' && event.mode === 'steer'
      ),
      '送达后推送 delivery(steer) 事件（界面据此收掉待送达气泡）'
    )
    const views = toMessageViews(await store.events(project, sessionId))
    assert(
      views.map((view) => view.kind).join(',') === 'user,assistant,user,assistant,turn-footer',
      '插话在对话里落成轮次内的一个用户气泡'
    )
    assert(views[2]?.kind === 'user' && views[2].steering === true, '日志里的插话带 steering 标记')
  } finally {
    model.close()
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * 排队：生成中提交的消息不该打断当前这一轮；本轮结束后
 * 它作为独立的一轮送达，日志里是普通用户消息（没有 steering 标记）。
 */
async function checkQueuedDelivery(): Promise<void> {
  const model = await fakeModel()
  const root = await mkdtemp(join(tmpdir(), 'scoder-queue-loop-'))
  try {
    const { project, store, deps } = await scenario(root, model.baseUrl)
    const inbox = new PendingInbox()
    const events: AiEvent[] = []
    const sessionId = 'session-queue'
    let queued = false
    const firstReason = await runTurn({
      request: { sessionId, modelConfigId: 1, cwd: project, prompt: '看看这个项目' },
      inbox,
      ...deps,
      emit: (event) => {
        events.push(event)
        if (event.type === 'text-delta' && !queued) {
          queued = true
          inbox.enqueue(textMessage('queue-1', '然后再补一条测试'))
        }
      },
      signal: new AbortController().signal
    })
    assert(firstReason === 'done', '排队消息不影响当前这一轮正常收尾')
    assert(model.recorded.length === 1, '排队消息没有插进当前这一轮')
    const next = inbox.takeNext()
    assert(next?.mode === 'queue', '轮末接续取到排队消息（而不是插话）')
    if (next === undefined) {
      return
    }
    const secondReason = await runTurn({
      request: {
        sessionId,
        modelConfigId: 1,
        cwd: project,
        prompt: '然后再补一条测试',
        attachments: []
      },
      initialBlocks: [...next.message.content],
      delivery: { requestId: next.message.requestId, mode: next.mode },
      inbox,
      ...deps,
      emit: (event) => {
        events.push(event)
      },
      signal: new AbortController().signal
    })
    assert(secondReason === 'done', '排队消息接续成的那一轮正常收尾')
    assert(model.recorded.length === 2, '排队消息作为第二轮单独请求模型')
    const second = model.recorded[1]?.messages ?? []
    assert(
      second.some(
        (message) => message.role === 'user' && String(message.content).includes('然后再补一条测试')
      ),
      '第二轮模型请求里带着排队消息'
    )
    assert(
      events.some(
        (event) =>
          event.type === 'delivery' && event.requestId === 'queue-1' && event.mode === 'queue'
      ),
      '送达后推送 delivery(queue) 事件（界面据此收掉排队行）'
    )
    const views = toMessageViews(await store.events(project, sessionId))
    assert(
      views.map((view) => view.kind).join(',') ===
        'user,assistant,turn-footer,user,assistant,turn-footer',
      '排队消息成为独立一轮，出现在上一轮页脚之后'
    )
    assert(
      views[3]?.kind === 'user' && views[3].steering === undefined,
      '排队消息是普通用户消息，不带 steering 标记'
    )
  } finally {
    model.close()
    await rm(root, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  checkInbox()
  await checkSessionLog()
  await checkSteerDelivery()
  await checkQueuedDelivery()
  console.log('排队 / 插话冒烟测试全部通过')
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
