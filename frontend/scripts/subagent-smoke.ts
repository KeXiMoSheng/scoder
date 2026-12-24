/**
 * 子智能体冒烟测试：验证深度预算、子级工具裁剪、提示词角色、执行编排与工具表面。
 *
 * 与 test:steering / test:compaction 同样的理由：项目没有测试运行器，
 * 用 rolldown 把主进程模块打成 CJS 后直接跑（见 package.json 的 test:subagent）。
 * 一个场景跑真实 runTurn + 本机假 SSE 模型（验证子会话日志与请求内容），
 * 其余场景注入假执行器，专测深度、失败映射与事件转交，不访问网络。
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChangeSnapshotStore } from '../src/main/ai/changes/snapshots'
import { LocalFileSystem } from '../src/main/ai/fs/service'
import { ObservationStore } from '../src/main/ai/fs/observation'
import { streamChat, type OpenAiConfig } from '../src/main/ai/llm/openai'
import type { RunTurnOptions } from '../src/main/ai/loop/agentLoop'
import { runTurn } from '../src/main/ai/loop/agentLoop'
import { PendingInbox } from '../src/main/ai/loop/inbox'
import { buildSystemPrompt, DEFAULT_MEMORY_CONTEXT } from '../src/main/ai/prompt'
import { QuestionBroker } from '../src/main/ai/questions/broker'
import { SessionStore } from '../src/main/ai/session/store'
import { toMessageViews } from '../src/main/ai/session/view'
import { createChildRegistry } from '../src/main/ai/subagents/childTools'
import { SubagentManager, type SubagentManagerEvent } from '../src/main/ai/subagents/manager'
import { settlementNoticeText, type SubagentSettlement } from '../src/main/ai/subagents/notice'
import { runSubagentTask } from '../src/main/ai/subagents/run'
import type { SubagentDeps, SubagentParent } from '../src/main/ai/subagents/run'
import { DEFAULT_SUBAGENT_MAX_DEPTH, normalizeSubagentTask } from '../src/main/ai/subagents/task'
import { createSubagentTool } from '../src/main/ai/tools/subagent'
import { ToolRegistry } from '../src/main/ai/tools/registry'
import type { ToolContext, ToolDefinition } from '../src/main/ai/tools/registry'
import { DEFAULT_AI_RUNTIME_SETTINGS } from '../src/shared/ai/settings'
import type { AiEvent, AiTurnEndReason } from '../src/shared/ai/types'

/** 断言失败即退出，避免后续断言给出误导性的连锁错误 */
function assert(condition: boolean, message: string): void {
  if (!condition) {
    console.error(`✗ ${message}`)
    process.exit(1)
  }
  console.log(`✓ ${message}`)
}

/** 取 Promise 的拒绝消息；没有拒绝时返回空串 */
async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** 只用于凑工具清单的占位工具 */
function stubTool(name: string): ToolDefinition {
  return {
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ text: '' })
  }
}

/** 带 read / ask_user_question / subagent 的父级注册表 */
function parentRegistry(): ToolRegistry {
  const registry = new ToolRegistry()
  for (const name of ['read', 'ask_user_question', 'subagent']) {
    registry.register(stubTool(name))
  }
  return registry
}

/** 子级工具裁剪：隐藏面向用户的询问，到深度上限再隐藏委派工具 */
function checkChildRegistry(): void {
  const base = parentRegistry()
  const child = createChildRegistry(base, DEFAULT_SUBAGENT_MAX_DEPTH, DEFAULT_SUBAGENT_MAX_DEPTH)
  assert(child.get('read') !== undefined, '子智能体保留普通工具')
  assert(child.get('ask_user_question') === undefined, '子智能体拿不到 ask_user_question')
  assert(child.get('subagent') === undefined, '到深度上限后子智能体拿不到 subagent')

  const canDelegate = createChildRegistry(base, 0, DEFAULT_SUBAGENT_MAX_DEPTH)
  assert(canDelegate.get('subagent') !== undefined, '未到上限（根）时委派工具仍在清单里')
  assert(canDelegate.get('ask_user_question') === undefined, '根复制的子级清单同样隐藏询问')
}

/** 提示词：根有委派规则，子级换成交付规则且没有询问段 */
function checkPrompts(): void {
  const root = buildSystemPrompt(
    '/workspace/demo',
    'linux',
    [],
    { vision: false },
    DEFAULT_MEMORY_CONTEXT,
    [],
    { role: 'root', depth: 0, maxDepth: 1, maxActiveSubagents: 8, canDelegate: true }
  )
  assert(root.includes('委派子智能体的规则'), '根 agent 看到委派规则')
  assert(root.includes('最多同时运行 8 个子智能体'), '委派规则告诉模型当前并发上限')
  assert(root.includes('子智能体看不到本会话历史'), '委派规则讲清 prompt 必须自包含')
  assert(root.includes('后台独立执行'), '委派规则说明子智能体在后台运行')
  assert(root.includes('同一条 assistant 消息'), '委派规则引导把独立任务放同一条消息并行发出')
  assert(root.includes('不要轮询'), '委派规则说明等待时结束本轮而不是轮询')

  const child = buildSystemPrompt(
    '/workspace/demo',
    'linux',
    [],
    { vision: false },
    DEFAULT_MEMORY_CONTEXT,
    [],
    { role: 'child', depth: 1, maxDepth: 1, maxActiveSubagents: 8, canDelegate: false }
  )
  assert(child.includes('你是 scoder 里的子智能体'), '子智能体使用子级角色段')
  assert(child.includes('子智能体的交付规则'), '子智能体看到交付规则')
  assert(!child.includes('询问用户的规则'), '子智能体不再出现 ask_user_question 的询问规则')
  assert(!child.includes('不要再委派'), '未到上限的说明不误报')

  const plain = buildSystemPrompt('/workspace/demo', 'linux')
  assert(!plain.includes('子智能体'), '没有委派工具时提示词不出现子智能体段落')

  const configured = buildSystemPrompt(
    '/workspace/demo',
    'linux',
    [],
    { vision: false },
    DEFAULT_MEMORY_CONTEXT,
    [],
    { role: 'root', depth: 0, maxDepth: 1, maxActiveSubagents: 3, canDelegate: true }
  )
  assert(
    configured.includes('最多同时运行 3 个子智能体') &&
      !configured.includes('最多同时运行 8 个子智能体'),
    '委派规则里的并发上限跟随设置变化'
  )
}

/** 收件箱的通知队列：单独存放、不占用户待发行，轮末独立接续下一轮 */
function checkNoticeInbox(): void {
  const inbox = new PendingInbox()
  inbox.notice({
    requestId: 'notice-1',
    content: [{ type: 'text', text: '后台子智能体 agent-1 已完成' }],
    time: 1
  })
  assert(inbox.hasNotices, '后台通知进入独立队列')
  assert(
    inbox.queued().length === 0 && inbox.steering().length === 0,
    '后台通知不占用户的排队 / 插话队列'
  )
  const next = inbox.takeNext()
  assert(next?.mode === 'notice', '轮末接续把后台通知作为下一轮开场输入')
  assert(!inbox.hasNotices, '接续后通知队列清空')

  inbox.notice({
    requestId: 'notice-2',
    content: [{ type: 'text', text: '另一条通知' }],
    time: 2
  })
  const claimed = inbox.claimNotices()
  assert(claimed.length === 1, '步边界可以一次取走全部后台通知')
  assert(inbox.isEmpty, '通知取走后收件箱为空')
}

/** 本机假模型：任何请求都回一段固定答复，并记录系统提示与工具清单 */
async function fakeModel(): Promise<{
  baseUrl: string
  requests: {
    messages: { role: string; content: unknown }[]
    tools: string[]
    body: Record<string, unknown>
  }[]
  close: () => void
}> {
  const requests: {
    messages: { role: string; content: unknown }[]
    tools: string[]
    body: Record<string, unknown>
  }[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    request.on('end', () => {
      let payload: Record<string, unknown> & {
        messages?: unknown[]
        tools?: { function?: { name?: unknown } }[]
      } = {}
      try {
        payload = JSON.parse(body) as typeof payload
      } catch {
        // 空请求体按「没有工具」处理：只影响标题请求的回复文案
      }
      const tools = (payload.tools ?? [])
        .map((tool) => tool.function?.name)
        .filter((name): name is string => typeof name === 'string')
      const messages = (payload.messages ?? []) as { role: string; content: unknown }[]
      requests.push({ messages, tools, body: payload })
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '子智能体答复：a.ts 只有一行示例。' } }] })}\n\n`
      )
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
    requests,
    close: () => {
      server.close()
    }
  }
}

/** 真实 runTurn 下跑一次委派：子会话落盘在独立仓库，父级请求内容照旧 */
async function checkRealRun(): Promise<void> {
  const model = await fakeModel()
  const root = await mkdtemp(join(tmpdir(), 'scoder-subagent-'))
  const project = join(root, 'project')
  await mkdir(project, { recursive: true })
  try {
    const parentSessions = new SessionStore(() => join(root, 'sessions'))
    const childSessions = new SessionStore(() => join(root, 'subagent-sessions'))
    const deps: SubagentDeps = {
      sessions: childSessions,
      changes: new ChangeSnapshotStore(() => join(root, 'changes')),
      registry: parentRegistry(),
      runTurn,
      settings: { ...DEFAULT_AI_RUNTIME_SETTINGS, maxSteps: 6 }
    }
    const controller = new AbortController()
    const parent: SubagentParent = {
      cwd: project,
      sessionId: 'session-parent',
      model: {
        baseUrl: model.baseUrl,
        apiKey: 'test',
        modelName: 'fake-model',
        contextWindow: 8000,
        reasoningEffort: 'low'
      },
      modelConfigId: 1,
      fs: await LocalFileSystem.create(project),
      signal: controller.signal
    }
    const task = normalizeSubagentTask({
      description: '核对示例模块',
      prompt: '读一下 a.ts，说明它导出什么；只做只读核对。'
    })
    const outcome = await runSubagentTask(task, parent, deps)

    assert(outcome.text.includes('子智能体答复'), '最终答复取自子智能体的助手文本')
    assert(outcome.depth === 1, '直接子智能体的深度为 1')
    assert(outcome.files.length === 0, '只读任务没有改动文件')
    assert(outcome.sessionId.startsWith('sub-'), '子会话 id 带 sub- 前缀')

    const childEvents = await childSessions.events(project, outcome.sessionId)
    assert(childEvents.length > 0, '子会话日志写在独立的子代理仓库里')
    const turnStart = childEvents.find((event) => event.type === 'turn/start')
    assert(
      turnStart?.type === 'turn/start' &&
        turnStart.data.contextWindow === 8000 &&
        turnStart.data.reasoningEffort === 'low' &&
        turnStart.data.modelName === 'fake-model',
      '子会话日志快照记录继承的上下文窗口、推理强度与模型名'
    )
    const history = await childSessions.history(project, outcome.sessionId)
    assert(
      history[0]?.role === 'user' && String(history[0].content).includes('子任务：核对示例模块'),
      '子会话第一轮收到带任务名称的用户消息'
    )
    assert(
      history.some((message) => message.role === 'assistant'),
      '子会话里记录了助手答复'
    )
    assert(
      (await parentSessions.events(project, parent.sessionId)).length === 0,
      '父会话日志没有被写入任何子级内容'
    )

    const childRequest = model.requests[0]
    assert(childRequest !== undefined, '子智能体确实发起了模型请求')
    assert(
      childRequest.body.reasoning_effort === 'low',
      '子智能体请求沿用父级推理强度（reasoning_effort）'
    )
    assert(childRequest.body.model === 'fake-model', '子智能体请求沿用父级模型名')
    const system = String(childRequest.messages[0]?.content ?? '')
    assert(system.includes('你是 scoder 里的子智能体'), '子级系统提示使用子智能体角色')
    assert(system.includes('子智能体的交付规则'), '子级系统提示包含交付规则')
    assert(!system.includes('询问用户的规则'), '子级系统提示没有询问用户的规则')
    assert(
      childRequest.messages.some(
        (message) => message.role === 'user' && String(message.content).includes('读一下 a.ts')
      ),
      '任务说明随第一轮请求交给子智能体'
    )
    assert(
      !childRequest.tools.includes('ask_user_question'),
      '子级请求的工具清单没有 ask_user_question'
    )
    assert(!childRequest.tools.includes('subagent'), '深度上限 1 时子级请求的工具清单没有 subagent')
    assert(childRequest.tools.includes('read'), '子级请求保留普通工具')
  } finally {
    model.close()
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * 推理强度降级只按真正的参数错误触发：
 * - DeepSeek 缺 reasoning_content 的报错不能被误判成 reasoning_effort 不支持；
 * - 供应商明确拒绝 reasoning_effort 时，仍应去掉它重试一次。
 */
async function checkReasoningEffortFallback(): Promise<void> {
  const bodies: Record<string, unknown>[] = []
  let stage: 'content-error' | 'effort-error' = 'content-error'
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8')
    })
    request.on('end', () => {
      let payload: Record<string, unknown> = {}
      try {
        payload = JSON.parse(raw) as Record<string, unknown>
      } catch {
        // 空请求体按空对象处理
      }
      bodies.push(payload)
      if (stage === 'content-error') {
        response.writeHead(400, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({
            error: {
              message: 'Missing reasoning_content field in the assistant message at index 1'
            }
          })
        )
        return
      }
      if (bodies.length === 1) {
        response.writeHead(400, { 'Content-Type': 'application/json' })
        response.end(
          JSON.stringify({ error: { message: 'Unsupported parameter: reasoning_effort' } })
        )
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`)
      response.write('data: [DONE]\n\n')
      response.end()
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = (server.address() as AddressInfo).port
  const config: OpenAiConfig = {
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey: 'test',
    modelName: 'fake-model',
    contextWindow: 8000,
    reasoningEffort: 'low'
  }
  try {
    let failed = false
    try {
      for await (const _delta of streamChat(
        config,
        [{ role: 'user', content: 'hi' }],
        [],
        new AbortController().signal
      )) {
        // reasoning_content 报错应直接抛出，不会进入成功流
      }
    } catch {
      failed = true
    }
    assert(failed, 'reasoning_content 错误直接上报')
    assert(bodies.length === 1, 'reasoning_content 错误不触发 reasoning_effort 降级重试')
    assert(bodies[0]?.reasoning_effort === 'low', '首次请求带父级推理强度')

    stage = 'effort-error'
    bodies.length = 0
    let text = ''
    for await (const delta of streamChat(
      config,
      [{ role: 'user', content: 'hi' }],
      [],
      new AbortController().signal
    )) {
      text += delta.text ?? ''
    }
    assert(text === 'ok', '供应商明确拒绝 reasoning_effort 后去掉它重试成功')
    assert(bodies.length === 2, 'reasoning_effort 被拒绝时只降级重试一次')
    assert(
      bodies[0]?.reasoning_effort === 'low' && !('reasoning_effort' in (bodies[1] ?? {})),
      '降级后的重试不再发送 reasoning_effort'
    )
  } finally {
    server.close()
  }
}

/** 关闭团队协作：模型请求里没有 subagent 工具，也没有委派规则 */
async function checkTeamDisabled(): Promise<void> {
  const model = await fakeModel()
  const root = await mkdtemp(join(tmpdir(), 'scoder-subagent-team-off-'))
  const project = join(root, 'project')
  await mkdir(project, { recursive: true })
  try {
    const reason = await runTurn({
      request: {
        sessionId: 'session-team-off',
        modelConfigId: 1,
        cwd: project,
        prompt: '普通任务'
      },
      inbox: new PendingInbox(),
      model: {
        baseUrl: model.baseUrl,
        apiKey: 'test',
        modelName: 'fake-model',
        contextWindow: 8000,
        reasoningEffort: 'low'
      },
      fs: await LocalFileSystem.create(project),
      observation: new ObservationStore(),
      questions: new QuestionBroker(),
      registry: parentRegistry(),
      sessions: new SessionStore(() => join(root, 'sessions')),
      changes: new ChangeSnapshotStore(() => join(root, 'changes')),
      settings: DEFAULT_AI_RUNTIME_SETTINGS,
      capabilities: { vision: false },
      emit: () => undefined,
      signal: new AbortController().signal,
      teamEnabled: false
    })
    assert(reason === 'done', '关闭团队协作时普通对话正常完成')
    const request = model.requests[0]
    assert(request !== undefined, '关闭团队协作时仍正常发起模型请求')
    assert(!request.tools.includes('subagent'), '关闭团队协作时不下发 subagent 工具')
    assert(
      !String(request.messages[0]?.content ?? '').includes('委派子智能体的规则'),
      '关闭团队协作时不写委派规则'
    )
  } finally {
    model.close()
    await rm(root, { recursive: true, force: true })
  }
}

/** 深度预算：第 1 层再委派必须被拒绝，外层任务照常完成 */
async function checkDepthGuard(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'scoder-subagent-depth-'))
  const project = join(root, 'project')
  await mkdir(project, { recursive: true })
  try {
    const registry = parentRegistry()
    let nestedError = ''
    let nestedAttempted = false
    const parent: SubagentParent = {
      cwd: project,
      sessionId: 'session-depth',
      model: {
        baseUrl: 'http://127.0.0.1:1',
        apiKey: '',
        modelName: 'fake',
        contextWindow: 8000,
        reasoningEffort: 'low'
      },
      modelConfigId: 1,
      fs: await LocalFileSystem.create(project),
      signal: new AbortController().signal
    }
    const deps: SubagentDeps = {
      sessions: new SessionStore(() => join(root, 'subagent-sessions')),
      changes: new ChangeSnapshotStore(() => join(root, 'changes')),
      registry,
      runTurn: outerRun,
      settings: DEFAULT_AI_RUNTIME_SETTINGS
    }

    async function outerRun(options: RunTurnOptions): Promise<AiTurnEndReason> {
      nestedAttempted = true
      nestedError = await rejection(
        runSubagentTask(
          normalizeSubagentTask({ description: '再拆一层', prompt: '继续拆给下一层' }),
          parent,
          deps
        )
      )
      options.emit({ type: 'text-delta', text: '外层自己完成了核对' })
      return 'done'
    }

    const outcome = await runSubagentTask(
      normalizeSubagentTask({ description: '外层任务', prompt: '先试着再委派一层，然后自己完成' }),
      parent,
      deps
    )
    assert(nestedAttempted, '第一层子智能体确实尝试过再委派')
    assert(nestedError.includes('上限'), '再委派被深度预算拒绝并说明上限')
    assert(outcome.text.includes('外层自己完成'), '拒绝后外层任务仍正常收尾')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** 失败、空答复、取消：都变成父级可读的工具失败，而不是静默成功 */
async function checkFailureModes(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'scoder-subagent-failure-'))
  const project = join(root, 'project')
  await mkdir(project, { recursive: true })
  const parent: SubagentParent = {
    cwd: project,
    sessionId: 'session-failure',
    model: {
      baseUrl: 'http://127.0.0.1:1',
      apiKey: '',
      modelName: 'fake',
      contextWindow: 8000,
      reasoningEffort: 'low'
    },
    modelConfigId: 1,
    fs: await LocalFileSystem.create(project),
    signal: new AbortController().signal
  }
  const task = normalizeSubagentTask({ description: '失败任务', prompt: '做一件会失败的事' })
  const base: Omit<SubagentDeps, 'runTurn'> = {
    sessions: new SessionStore(() => join(root, 'subagent-sessions')),
    changes: new ChangeSnapshotStore(() => join(root, 'changes')),
    registry: parentRegistry(),
    settings: DEFAULT_AI_RUNTIME_SETTINGS
  }
  try {
    const failed = await rejection(
      runSubagentTask(task, parent, {
        ...base,
        runTurn: async (options) => {
          options.emit({ type: 'error', message: '模型返回 500' })
          return 'error'
        }
      })
    )
    assert(failed.includes('子智能体执行失败') && failed.includes('500'), '子级失败原因回传给父级')

    const silent = await rejection(
      runSubagentTask(task, parent, {
        ...base,
        runTurn: async () => 'done'
      })
    )
    assert(silent.includes('没有给出文字答复'), '没有文字答复时明确失败')

    const aborted = new AbortController()
    aborted.abort()
    const cancelled = await rejection(
      runSubagentTask(
        task,
        { ...parent, signal: aborted.signal },
        { ...base, runTurn: async () => 'done' }
      )
    )
    assert(cancelled.includes('已中止'), '取消后的委派以「已中止」失败')

    const forwarded: AiEvent[] = []
    const forwardedOutcome = await runSubagentTask(
      task,
      {
        ...parent,
        notifyFilesChanged: (paths) => forwarded.push({ type: 'file-changed', paths: [...paths] })
      },
      {
        ...base,
        runTurn: async (options) => {
          options.emit({ type: 'file-changed', paths: ['src/a.ts', 'src/b.ts'] })
          options.emit({
            type: 'tool-result',
            callId: 'call-a1',
            ok: true,
            text: '改了 a.ts',
            turn: 1,
            card: {
              kind: 'diff',
              title: '编辑 src/a.ts',
              path: 'src/a.ts',
              change: { path: 'src/a.ts', added: 3, removed: 1, status: 'M' }
            }
          })
          options.emit({
            type: 'tool-result',
            callId: 'call-a2',
            ok: true,
            text: '再改 a.ts',
            turn: 2,
            card: {
              kind: 'diff',
              title: '编辑 src/a.ts',
              path: 'src/a.ts',
              change: { path: 'src/a.ts', added: 2, removed: 0, status: 'M' }
            }
          })
          options.emit({ type: 'text-delta', text: '改好了' })
          return 'done'
        }
      }
    )
    assert(forwardedOutcome.files.join(',') === 'src/a.ts,src/b.ts', '子级改动文件随结果返回给父级')
    assert(
      forwardedOutcome.changes.length === 1 &&
        forwardedOutcome.changes[0]?.path === 'src/a.ts' &&
        forwardedOutcome.changes[0]?.added === 5 &&
        forwardedOutcome.changes[0]?.removed === 1 &&
        forwardedOutcome.changes[0]?.turn === 1,
      '子级改动带行数统计，同一文件跨轮累加并保留首次改动轮次'
    )
    assert(
      forwarded.some((event) => event.type === 'file-changed' && event.paths.length === 2),
      '子级文件变更转发给界面刷新'
    )

    const replayed = toMessageViews([
      {
        type: 'subagent/settled',
        seq: 0,
        time: 100,
        data: {
          childSessionId: 'sub-1',
          status: 'completed',
          changes: [{ path: 'src/a.ts', added: 5, removed: 1, status: 'M', turn: 1 }]
        }
      },
      {
        type: 'subagent/settled',
        seq: 1,
        time: 101,
        data: {
          childSessionId: 'sub-2',
          status: 'completed',
          changes: [{ path: 'src/b.ts', added: 1, removed: 0, status: 'A', turn: 2 }]
        }
      }
    ])
    assert(
      replayed.length === 1 &&
        replayed[0]?.kind === 'changes' &&
        replayed[0].origin === 'subagent' &&
        replayed[0].files.length === 2 &&
        replayed[0].files[0]?.path === 'src/a.ts' &&
        replayed[0].files[0]?.sessionId === 'sub-1' &&
        replayed[0].files[0]?.turn === 1 &&
        replayed[0].files[1]?.path === 'src/b.ts' &&
        replayed[0].files[1]?.sessionId === 'sub-2',
      '多个子智能体的结算在父会话汇总成一张带来源会话的改动清单'
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** 最终答复：取最后一段有文字的助手输出，空的收尾步不覆盖上一段 */
async function checkFinalTextRules(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'scoder-subagent-text-'))
  const project = join(root, 'project')
  await mkdir(project, { recursive: true })
  const parent: SubagentParent = {
    cwd: project,
    sessionId: 'session-text',
    model: {
      baseUrl: 'http://127.0.0.1:1',
      apiKey: '',
      modelName: 'fake',
      contextWindow: 8000,
      reasoningEffort: 'low'
    },
    modelConfigId: 1,
    fs: await LocalFileSystem.create(project),
    signal: new AbortController().signal
  }
  const base: Omit<SubagentDeps, 'runTurn'> = {
    sessions: new SessionStore(() => join(root, 'subagent-sessions')),
    changes: new ChangeSnapshotStore(() => join(root, 'changes')),
    registry: parentRegistry(),
    settings: DEFAULT_AI_RUNTIME_SETTINGS
  }
  const task = normalizeSubagentTask({ description: '多步任务', prompt: '分两步完成' })
  try {
    const fallback = await runSubagentTask(task, parent, {
      ...base,
      runTurn: async (options) => {
        options.emit({ type: 'step-start', step: 1 })
        options.emit({ type: 'text-delta', text: '先读了文件，准备修改' })
        options.emit({ type: 'step-start', step: 2 })
        return 'done'
      }
    })
    assert(fallback.text === '先读了文件，准备修改', '最后一步没文字时退回上一段答复')

    const latest = await runSubagentTask(task, parent, {
      ...base,
      runTurn: async (options) => {
        options.emit({ type: 'step-start', step: 1 })
        options.emit({ type: 'text-delta', text: '中间过程' })
        options.emit({ type: 'step-start', step: 2 })
        options.emit({ type: 'text-delta', text: '最终结论' })
        return 'done'
      }
    })
    assert(latest.text === '最终结论', '最后一段有文字的答复优先')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/** 工具表面：参数校验、回灌文本与卡片 */
async function checkTool(): Promise<void> {
  const tool = createSubagentTool({
    run: (task) => ({
      name: 'agent-1',
      description: task.description,
      sessionId: 'sub-test',
      depth: 1
    })
  })
  const ctx = {} as ToolContext
  const invalid = await rejection(tool.execute({ description: '缺说明' }, ctx))
  assert(invalid.includes('prompt'), '缺少 prompt 时明确拒绝')

  const result = await tool.execute({ description: '核对模块', prompt: '核对 a.ts' }, ctx)
  assert(result.text.includes('已启动后台子智能体 agent-1'), '工具结果立即返回子智能体名字')
  assert(result.text.includes('核对模块'), '工具结果带上任务名称')
  assert(result.text.includes('完成后会收到一条通知'), '工具结果说明完成通知')
  assert(result.text.includes('不会阻塞当前这一轮'), '工具结果说明后台运行')

  const call = tool.presentCall?.({ description: '核对模块', prompt: '核对 a.ts' })
  assert(call?.title === '子智能体 · 核对模块', '挂起卡片标题带任务名称')
  assert(call?.body === '核对 a.ts', '挂起卡片可展开看到完整任务说明')
  const done = tool.presentResult?.({ description: '核对模块' }, { text: result.text })
  assert(done?.body === result.text, '完成卡片展示启动确认')
}

/** 等一个内存条件成立：冒烟测试里用来等待异步结算回调 */
async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now()
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('等待后台子智能体结算超时')
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** 后台管理器：两次委派立即返回并同时运行，完成后各自发结算通知 */
async function checkManagerBackground(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'scoder-subagent-manager-'))
  const project = join(root, 'project')
  await mkdir(project, { recursive: true })
  try {
    const gate = Promise.withResolvers<void>()
    const started: string[] = []
    const settled: SubagentSettlement[] = []
    const registry = parentRegistry()
    const deps = {
      registry,
      sessions: new SessionStore(() => join(root, 'subagent-sessions')),
      changes: new ChangeSnapshotStore(() => join(root, 'changes')),
      runTurn: async (options: RunTurnOptions): Promise<AiTurnEndReason> => {
        started.push(options.request.sessionId)
        await gate.promise
        options.emit({
          type: 'tool-result',
          callId: `call-${options.request.sessionId}`,
          ok: true,
          text: '写入 a.ts',
          turn: 1,
          card: {
            kind: 'diff',
            title: '写入 src/a.ts',
            path: 'src/a.ts',
            change: { path: 'src/a.ts', added: 1, removed: 0, status: 'A' }
          }
        })
        options.emit({ type: 'text-delta', text: '子任务核对完成' })
        return 'done'
      },
      getSettings: () => DEFAULT_AI_RUNTIME_SETTINGS
    }
    const manager = new SubagentManager(deps)
    const managerEvents: SubagentManagerEvent[] = []
    manager.subscribe((event) => managerEvents.push(event))
    const model = {
      baseUrl: 'http://127.0.0.1:1',
      apiKey: '',
      modelName: 'fake',
      contextWindow: 8000,
      reasoningEffort: 'low' as const
    }
    const ctx: ToolContext = {
      fs: await LocalFileSystem.create(project),
      cwd: project,
      sessionId: 'session-root',
      callId: 'call-1',
      questions: new QuestionBroker(),
      observation: new ObservationStore(),
      signal: new AbortController().signal,
      supportsVision: false,
      skills: [],
      model,
      modelConfigId: 1,
      onSubagentSettled: (settlement) => settled.push(settlement)
    }
    const teamOff = await rejection(
      Promise.resolve().then(() =>
        manager.start(normalizeSubagentTask({ description: '团队关闭', prompt: '不应启动' }), {
          ...ctx,
          teamEnabled: false
        })
      )
    )
    assert(teamOff.includes('团队协作'), '关闭团队协作时执行期也拒绝委派')
    const first = manager.start(
      normalizeSubagentTask({ description: '任务一', prompt: '做第一件事' }),
      ctx
    )
    const second = manager.start(
      normalizeSubagentTask({ description: '任务二', prompt: '做第二件事' }),
      ctx
    )
    assert(first.name === 'agent-1' && second.name === 'agent-2', '同一父会话内名字按序递增')
    assert(first.sessionId !== second.sessionId, '每次委派拿到独立子会话 id')
    assert(started.length === 2, '两次后台委派没有互相等待，启动后立即返回')
    assert(manager.list('session-root').length === 2, '管理器按根会话列出全部子智能体')
    assert(
      managerEvents.filter((event) => event.type === 'started').length === 2,
      '每次启动都发布 started 事件（界面据此更新列表）'
    )
    gate.resolve()
    await waitFor(() => settled.length === 2)
    assert(
      settled.every((item) => item.stopReason === 'completed'),
      '两个子智能体都正常结算'
    )
    assert(
      settled.some((item) => item.description === '任务一' && item.text.includes('核对完成')),
      '结算通知带上对应任务的最终答复'
    )
    assert(
      managerEvents.filter((event) => event.type === 'settled').length === 2,
      '每次结算都发布 settled 事件'
    )
    assert(
      managerEvents.some(
        (event) =>
          event.type === 'settled' &&
          event.record.changes.some((change) => change.path === 'src/a.ts' && change.status === 'A')
      ),
      '结算记录带上改动文件统计（主会话据此显示变更文件）'
    )
    assert(
      managerEvents.some(
        (event) => event.type === 'child-event' && event.childSessionId === first.sessionId
      ),
      '子会话的思考与工具事件转发给子智能体视图'
    )
    assert(
      manager.list('session-root').every((record) => record.status === 'completed'),
      '管理器记录随结算更新为已完成'
    )
    const notice = settlementNoticeText({
      ...settled[0]!,
      files: ['src/a.ts']
    })
    assert(notice.includes('后台子智能体 agent-1'), '通知文本带子智能体名字')
    assert(notice.includes('src/a.ts'), '通知文本列出未审查的改动文件')

    const limitedGate = Promise.withResolvers<void>()
    const limitedSettled: SubagentSettlement[] = []
    const limited = new SubagentManager({
      ...deps,
      maxConcurrency: 1,
      runTurn: async (options: RunTurnOptions): Promise<AiTurnEndReason> => {
        await limitedGate.promise
        options.emit({ type: 'text-delta', text: '完成' })
        return 'done'
      }
    })
    const limitedCtx: ToolContext = {
      ...ctx,
      sessionId: 'session-limited',
      onSubagentSettled: (settlement) => limitedSettled.push(settlement)
    }
    limited.start(
      normalizeSubagentTask({ description: '占满容量', prompt: '做一件事' }),
      limitedCtx
    )
    const overLimit = await rejection(
      Promise.resolve().then(() =>
        limited.start(
          normalizeSubagentTask({ description: '超额任务', prompt: '再做一件事' }),
          limitedCtx
        )
      )
    )
    assert(overLimit.includes('上限'), '超过并发上限时明确拒绝')
    limitedGate.resolve()
    await waitFor(() => limitedSettled.length === 1)

    const configuredGate = Promise.withResolvers<void>()
    const configuredSettled: SubagentSettlement[] = []
    const configured = new SubagentManager({
      ...deps,
      getSettings: () => ({ ...DEFAULT_AI_RUNTIME_SETTINGS, maxActiveSubagents: 1 }),
      runTurn: async (options: RunTurnOptions): Promise<AiTurnEndReason> => {
        await configuredGate.promise
        options.emit({ type: 'text-delta', text: '完成' })
        return 'done'
      }
    })
    const configuredCtx: ToolContext = {
      ...ctx,
      sessionId: 'session-configured',
      onSubagentSettled: (settlement) => configuredSettled.push(settlement)
    }
    configured.start(
      normalizeSubagentTask({ description: '占满容量', prompt: '做一件事' }),
      configuredCtx
    )
    const configuredOver = await rejection(
      Promise.resolve().then(() =>
        configured.start(
          normalizeSubagentTask({ description: '超额任务', prompt: '再做一件事' }),
          configuredCtx
        )
      )
    )
    assert(configuredOver.includes('上限（1）'), '并发上限按设置里的 maxActiveSubagents 生效')
    configuredGate.resolve()
    await waitFor(() => configuredSettled.length === 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  checkChildRegistry()
  checkPrompts()
  checkNoticeInbox()
  await checkReasoningEffortFallback()
  await checkRealRun()
  await checkTeamDisabled()
  await checkDepthGuard()
  await checkFailureModes()
  await checkFinalTextRules()
  await checkTool()
  await checkManagerBackground()
  console.log('子智能体冒烟测试全部通过')
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
