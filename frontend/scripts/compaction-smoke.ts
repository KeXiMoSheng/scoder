/**
 * 会话压缩冒烟测试：验证边界选择、摘要输入、日志重放与展示层标记。
 *
 * 与 test:image / test:question 同样的理由：项目没有前端测试运行器，
 * 用 rolldown 把主进程模块打成 CJS 后直接跑（见 package.json 的 test:compaction）。
 * 摘要生成器用假实现注入，测试不访问网络；SessionStore 在临时目录里跑真实文件。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lastContextUsage } from '../src/main/ai/context'
import type { OpenAiConfig } from '../src/main/ai/llm/openai'
import {
  buildTranscript,
  compactBeforeTurn,
  compactSession,
  estimateTokens,
  planCompaction
} from '../src/main/ai/session/compaction'
import { SessionStore } from '../src/main/ai/session/store'
import type { SessionEventInput } from '../src/main/ai/session/types'
import { toMessageViews } from '../src/main/ai/session/view'
import { MANUAL_COMPACT_MIN_RATIO } from '../src/shared/ai/context'
import type { AiEvent } from '../src/shared/ai/types'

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

/** 被测会话所属的项目根目录：只作为日志目录的键，不需要真实存在 */
const PROJECT = '/workspace/compaction-demo'

const MODEL: OpenAiConfig = {
  baseUrl: 'http://127.0.0.1:1',
  apiKey: '',
  modelName: 'smoke',
  contextWindow: 200_000,
  reasoningEffort: 'high'
}

/** 造一轮完整的对话：用户消息、带工具调用的助手消息、工具结果与真实用量 */
function turnEvents(turn: number): SessionEventInput[] {
  return [
    { type: 'turn/start', data: { turn, cwd: PROJECT, modelConfigId: 1 } },
    {
      type: 'user/message',
      data: {
        content: [{ type: 'text', text: `第 ${turn} 轮：请重构模块 ${turn}，保持行为不变` }]
      }
    },
    {
      type: 'assistant/message',
      data: {
        turn,
        step: 1,
        content: [
          { type: 'text', text: `第 ${turn} 轮回复：先读取相关文件` },
          {
            type: 'tool-call',
            id: `call-${turn}`,
            name: 'read',
            arguments: `{"path":"src/module-${turn}.ts"}`
          }
        ]
      }
    },
    {
      type: 'tool/result',
      data: {
        turn,
        step: 1,
        callId: `call-${turn}`,
        name: 'read',
        ok: true,
        text: `模块 ${turn} 的内容：${'x'.repeat(4000)}`
      }
    },
    {
      type: 'step/end',
      data: {
        turn,
        step: 1,
        usage: {
          promptTokens: 20_000 * turn,
          completionTokens: 500,
          totalTokens: 20_500 * turn
        }
      }
    },
    { type: 'turn/end', data: { turn, reason: 'done' } }
  ]
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'scoder-compaction-'))
  try {
    const store = new SessionStore(() => root)
    for (let turn = 1; turn <= 4; turn += 1) {
      await store.record(PROJECT, 'session-1', turnEvents(turn))
    }

    const events = await store.events(PROJECT, 'session-1')
    const turnEnds = events.filter((event) => event.type === 'turn/end')
    assert(turnEnds.length === 4, '日志里记录了四轮完整对话')

    // 1) 边界：只切在整轮结束处；自动压缩保留最近两轮，手动折叠全部
    const autoPlan = planCompaction(events, 2)
    assert(
      autoPlan !== null && autoPlan.throughSeq === turnEnds[1].seq,
      '自动压缩保留最近两轮，边界落在第二轮结束'
    )
    const manualPlan = planCompaction(events, 0)
    assert(
      manualPlan !== null && manualPlan.throughSeq === turnEnds[3].seq,
      '手动压缩折叠全部已完成轮次'
    )
    assert(planCompaction(events, 4) === null, '没有可折叠的轮次时不产生计划')

    // 2) 摘要输入：工具名与结果可读，超长结果被截断
    const transcript = buildTranscript(await store.history(PROJECT, 'session-1'), 100_000)
    assert(transcript.includes('## 工具结果 read'), '摘要输入里带工具名与结果')
    assert(transcript.includes('已截断'), '超长工具结果被截断')
    assert(!transcript.includes('x'.repeat(3000)), '截断后不再包含大段原文')
    assert(
      estimateTokens('中文上下文压缩') > estimateTokens('abcdefghijklmnop'),
      '中文比等长 ASCII 占更多 token'
    )

    // 3) 手动压缩：写一条 compaction/summary，原文一条不删
    let captured = ''
    const outcome = await compactSession({
      sessions: store,
      cwd: PROJECT,
      sessionId: 'session-1',
      model: MODEL,
      trigger: 'manual',
      retainTurns: 0,
      signal: new AbortController().signal,
      summarize: async ({ transcript: input }) => {
        captured = input
        return '## 主要请求与意图\n- 重构四个模块并保持行为不变'
      }
    })
    assert(outcome !== null, '手动压缩返回结果')
    assert(captured.includes('第 1 轮'), '摘要输入覆盖最早的一轮')

    const afterEvents = await store.events(PROJECT, 'session-1')
    assert(
      afterEvents.length === events.length + 1 &&
        afterEvents.some((event) => event.type === 'compaction/summary'),
      '压缩只追加一条事件，不删除原文'
    )

    // 4) 重放：模型只看到一条摘要消息
    const history = await store.history(PROJECT, 'session-1')
    assert(history.length === 1, '全部折叠后模型只收到一条消息')
    assert(
      history[0].role === 'user' &&
        typeof history[0].content === 'string' &&
        history[0].content.includes('<compacted-summary>'),
      '摘要以用户消息的形式成为新历史的开头'
    )

    // 5) 展示层：原文照旧回放，压缩处插入标记
    const views = toMessageViews(afterEvents)
    const marker = views.find((view) => view.kind === 'compaction')
    assert(marker !== undefined, '展示层插入压缩标记')
    assert(
      marker !== undefined &&
        marker.kind === 'compaction' &&
        marker.shadowedMessages === outcome?.shadowedMessages,
      '标记里的折叠条数与压缩结果一致'
    )
    assert(
      views.filter((view) => view.kind === 'user').length === 4,
      '展示层仍保留全部四轮用户消息'
    )

    // 6) 用量：压缩后先展示估算值，真实调用返回后才会被覆盖
    const usage = lastContextUsage(afterEvents, MODEL.contextWindow)
    assert(usage.estimated === true && usage.usedTokens > 0, '压缩后用量标记为估算值')

    // 7) 压缩后继续对话：摘要 + 新消息，且不会重复压缩
    assert(planCompaction(afterEvents, 0) === null, '没有新的已完成轮次时不再压缩')
    await store.record(PROJECT, 'session-1', [
      { type: 'turn/start', data: { turn: 5, cwd: PROJECT, modelConfigId: 1 } },
      { type: 'user/message', data: { content: [{ type: 'text', text: '继续' }] } },
      {
        type: 'assistant/message',
        data: { turn: 5, step: 1, content: [{ type: 'text', text: '好的' }] }
      },
      { type: 'turn/end', data: { turn: 5, reason: 'done' } }
    ])
    const continued = await store.history(PROJECT, 'session-1')
    assert(
      continued.length === 3 &&
        typeof continued[0].content === 'string' &&
        continued[0].content.includes('<compacted-summary>') &&
        continued[1].role === 'user' &&
        continued[2].role === 'assistant',
      '压缩后的新消息接在摘要之后'
    )

    // 8) 自动触发：用量超过窗口 80% 时保留最近两轮，摘要之后的原文照旧重放
    const smallModel: OpenAiConfig = { ...MODEL, contextWindow: 100_000 }
    for (let turn = 1; turn <= 4; turn += 1) {
      await store.record(PROJECT, 'session-2', turnEvents(turn))
    }
    const emitted: AiEvent[] = []
    await compactBeforeTurn({
      sessions: store,
      cwd: PROJECT,
      sessionId: 'session-2',
      model: smallModel,
      signal: new AbortController().signal,
      emit: (event) => emitted.push(event),
      summarize: async () => '## 主要请求与意图\n- 自动压缩摘要'
    })
    assert(
      emitted.some((event) => event.type === 'compaction' && event.trigger === 'auto'),
      '用量超过阈值时自动压缩并推送标记事件'
    )
    const autoHistory = await store.history(PROJECT, 'session-2')
    assert(
      autoHistory.length === 7 &&
        typeof autoHistory[0].content === 'string' &&
        autoHistory[0].content.includes('<compacted-summary>') &&
        typeof autoHistory[1].content === 'string' &&
        autoHistory[1].content.includes('第 3 轮'),
      '自动压缩保留最近两轮原文'
    )

    // 9) 手动压缩阈值：用量不足窗口 50% 时拒绝，且不写任何事件
    for (let turn = 1; turn <= 4; turn += 1) {
      await store.record(PROJECT, 'session-3', turnEvents(turn))
    }
    const beforeThreshold = (await store.events(PROJECT, 'session-3')).length
    const blocked = await rejection(
      compactSession({
        sessions: store,
        cwd: PROJECT,
        sessionId: 'session-3',
        model: MODEL,
        trigger: 'manual',
        retainTurns: 0,
        minUsageRatio: MANUAL_COMPACT_MIN_RATIO,
        signal: new AbortController().signal,
        summarize: async () => '不应被调用'
      })
    )
    assert(blocked.includes('50%'), '用量低于 50% 时手动压缩被拒绝并说明原因')
    assert(
      (await store.events(PROJECT, 'session-3')).length === beforeThreshold,
      '被拒绝时不写任何事件'
    )

    // 10) 同一会话换个更小的窗口，越过 50% 后即可手动压缩
    const mediumModel: OpenAiConfig = { ...MODEL, contextWindow: 150_000 }
    const manualOutcome = await compactSession({
      sessions: store,
      cwd: PROJECT,
      sessionId: 'session-3',
      model: mediumModel,
      trigger: 'manual',
      retainTurns: 0,
      minUsageRatio: MANUAL_COMPACT_MIN_RATIO,
      signal: new AbortController().signal,
      summarize: async () => '## 主要请求与意图\n- 用量达标后的手动摘要'
    })
    assert(manualOutcome !== null, '用量达到窗口 50% 后手动压缩放行')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
