/**
 * 单会话的待发收件箱，对应 deepseek-harness 的 next-turn / next-step 双队列：
 *
 * - `steer`（插话）：下一次模型调用前并进正在跑的这一轮，轮次不结束；
 * - `queue`（排队）：当前这一轮结束后作为独立的一轮发送。
 *
 * 两条队列都不碰日志、不发事件：送达时的落盘与通知由循环完成，
 * 这样队列本身可以被单独测试。队列只存在主进程内存里，
 * 应用退出即丢弃；界面刷新后通过 loadMessages 取回仍是 pending 的行。
 */
import type { SessionBlock } from '../session/types'

/** 同时排队的插话上限：再多的插话应当等这一轮先把前面的送达 */
export const MAX_PENDING_STEERING = 8

/** 排队等下一轮的消息上限：避免无人消费时无限堆积 */
export const MAX_QUEUED_TURNS = 20

/** 后台任务通知（子智能体完成等）上限：通知优先并入下一步或唤醒新一轮 */
export const MAX_PENDING_NOTICES = 20

/** 一条待送达的消息：内容块已经按工作区解析、图片已经入库 */
export interface PendingMessage {
  /** 渲染进程生成的 id：送达时原样带回，界面据此收掉排队行 / 待送达气泡 */
  readonly requestId: string
  /** 可直接写进日志与模型请求的内容块 */
  readonly content: readonly SessionBlock[]
  /** 入队时间（Unix 毫秒） */
  readonly time: number
}

/**
 * 单会话的双队列。
 * 只做排队与取走；送达顺序、落盘与事件都由调用方决定。
 */
export class PendingInbox {
  /** 待并入当前这一轮的插话 */
  private readonly steers: PendingMessage[] = []
  /** 等当前这一轮结束后逐条成为新一轮的消息 */
  private readonly waiting: PendingMessage[] = []
  /** 后台任务结算通知：不是用户输入，优先并入当前步或唤醒新一轮 */
  private readonly notices: PendingMessage[] = []

  /** 待送达的插话条数 */
  get steerCount(): number {
    return this.steers.length
  }

  /** 排队中的消息条数 */
  get queuedCount(): number {
    return this.waiting.length
  }

  /** 是否还有待并入当前这一轮的插话 */
  get hasSteers(): boolean {
    return this.steers.length > 0
  }

  /** 是否还有排队等下一轮的消息 */
  get hasQueued(): boolean {
    return this.waiting.length > 0
  }

  /** 是否还有后台任务通知待注入 */
  get hasNotices(): boolean {
    return this.notices.length > 0
  }

  /** 两份队列是否都为空：空队列可以从会话表里清掉 */
  get isEmpty(): boolean {
    return this.steers.length === 0 && this.waiting.length === 0 && this.notices.length === 0
  }

  /** 排队中的消息（只读快照，按入队顺序） */
  queued(): readonly PendingMessage[] {
    return [...this.waiting]
  }

  /** 待并入当前这一轮的插话（只读快照，按入队顺序） */
  steering(): readonly PendingMessage[] {
    return [...this.steers]
  }

  /**
   * 排入一条插话。
   * @throws Error 队列已满或 id 重复；在 IPC 边界就把原因还给用户
   */
  steer(message: PendingMessage): void {
    this.assertNew(message)
    if (this.steers.length >= MAX_PENDING_STEERING) {
      throw new Error(`同时最多排队 ${MAX_PENDING_STEERING} 条插话，请等这一轮先送达`)
    }
    this.steers.push(message)
  }

  /**
   * 排入一条等下一轮的消息。
   * @throws Error 队列已满或 id 重复
   */
  enqueue(message: PendingMessage): void {
    this.assertNew(message)
    if (this.waiting.length >= MAX_QUEUED_TURNS) {
      throw new Error(`排队消息最多 ${MAX_QUEUED_TURNS} 条，请先处理已有队列`)
    }
    this.waiting.push(message)
  }

  /**
   * 排入一条后台任务通知。
   * @throws Error 队列已满或 id 重复
   */
  notice(message: PendingMessage): void {
    this.assertNew(message)
    if (this.notices.length >= MAX_PENDING_NOTICES) {
      throw new Error(`后台通知最多保留 ${MAX_PENDING_NOTICES} 条，请先处理已有通知`)
    }
    this.notices.push(message)
  }

  /** 取走全部待送达的插话：下一步开始前调用一次，按入队顺序并入请求 */
  claimSteers(): PendingMessage[] {
    return this.steers.splice(0, this.steers.length)
  }

  /** 取走全部后台任务通知：下一步开始前调用一次，按到达顺序注入 */
  claimNotices(): PendingMessage[] {
    return this.notices.splice(0, this.notices.length)
  }

  /** 取走最早一条后台通知：轮末收尾竞态里用来立即唤醒空闲会话 */
  shiftNotice(): PendingMessage | undefined {
    return this.notices.shift()
  }

  /** 取走最早的一条插话：轮末剩余时接续成下一轮 */
  shiftSteer(): PendingMessage | undefined {
    return this.steers.shift()
  }

  /** 取走最早的一条排队消息：轮末接续成下一轮 */
  shiftQueued(): PendingMessage | undefined {
    return this.waiting.shift()
  }

  /**
   * 轮末接续：插话优先（它本来就要并进这一轮），其次才是明确排队的消息。
   * @returns 下一条要开一轮的消息与投递方式；两份队列都空时返回 undefined
   */
  takeNext(): { message: PendingMessage; mode: 'queue' | 'steer' | 'notice' } | undefined {
    const steer = this.shiftSteer()
    if (steer !== undefined) {
      return { message: steer, mode: 'steer' }
    }
    const notice = this.notices[0]
    const queued = this.waiting[0]
    if (notice !== undefined && (queued === undefined || notice.time <= queued.time)) {
      this.notices.shift()
      return { message: notice, mode: 'notice' }
    }
    const nextQueued = this.shiftQueued()
    return nextQueued === undefined ? undefined : { message: nextQueued, mode: 'queue' }
  }

  /** 丢弃全部插话并返回它们：本轮中止时把文本还给输入框 */
  clearSteers(): PendingMessage[] {
    return this.steers.splice(0, this.steers.length)
  }

  /** 丢弃全部待发消息：会话被删除时调用 */
  clearAll(): PendingMessage[] {
    return [
      ...this.steers.splice(0, this.steers.length),
      ...this.waiting.splice(0, this.waiting.length),
      ...this.notices.splice(0, this.notices.length)
    ]
  }

  /**
   * 移除一条待发消息（队列条的「删除」）。
   * @returns 被移除的消息；已经送达或不存在时返回 undefined
   */
  remove(requestId: string): PendingMessage | undefined {
    const queuedIndex = this.waiting.findIndex((item) => item.requestId === requestId)
    if (queuedIndex !== -1) {
      return this.waiting.splice(queuedIndex, 1)[0]
    }
    const steerIndex = this.steers.findIndex((item) => item.requestId === requestId)
    return steerIndex === -1 ? undefined : this.steers.splice(steerIndex, 1)[0]
  }

  /**
   * 把一条排队消息挪进插话队列（队列条的「插话发送」）。
   * @returns 被挪动的消息；不在排队队列里时返回 undefined
   * @throws Error 插话队列已满
   */
  moveToSteer(requestId: string): PendingMessage | undefined {
    const index = this.waiting.findIndex((item) => item.requestId === requestId)
    if (index === -1) {
      return undefined
    }
    if (this.steers.length >= MAX_PENDING_STEERING) {
      throw new Error(`同时最多排队 ${MAX_PENDING_STEERING} 条插话，请等这一轮先送达`)
    }
    const [message] = this.waiting.splice(index, 1)
    if (message === undefined) {
      return undefined
    }
    this.steers.push(message)
    return message
  }

  /** 两条队列里的 id 必须唯一：重复提交同一条消息会让界面无法判断哪行该收掉 */
  private assertNew(message: PendingMessage): void {
    const duplicate = [...this.steers, ...this.waiting, ...this.notices].some(
      (item) => item.requestId === message.requestId
    )
    if (duplicate) {
      throw new Error('这条消息已经在队列里了')
    }
  }
}
