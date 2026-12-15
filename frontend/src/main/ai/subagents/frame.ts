/**
 * 子智能体委派栈：记录当前执行点在这棵委派树里的位置。
 *
 * 与 deepseek-harness 的 subagent 树同构的最小版本：不维护名字、容量与跨进程归属，
 * 只回答两个问题——「我是第几层」「我的根会话是谁」。
 * 用 AsyncLocalStorage 而不是按会话 id 查表：子智能体跑在父级工具调用的异步链路里，
 * 深度随调用栈自动带上，不需要在并发或嵌套时手工清理一张全局表。
 */
import { AsyncLocalStorage } from 'node:async_hooks'

/** 当前执行点的委派位置 */
export interface DelegationFrame {
  /** 相对根的深度：根为 0，直接子智能体为 1，以此类推 */
  readonly depth: number
  /** 整棵树的根会话 id：子级日志据此能串回最初的会话 */
  readonly rootSessionId: string
  /** 直接委派者的会话 id */
  readonly parentSessionId: string
}

/** 委派栈；普通根会话里没有 frame */
const storage = new AsyncLocalStorage<DelegationFrame>()

/**
 * 读取当前执行点所在的委派位置。
 * @returns 根会话或线程外调用时为 undefined
 */
export function currentDelegationFrame(): DelegationFrame | undefined {
  return storage.getStore()
}

/**
 * 在一个委派位置里执行任务：子智能体整轮对话（含它自己的工具调用）都在这个 frame 下。
 * @param frame 这个子智能体的位置
 * @param task 子智能体的执行函数
 * @returns 执行函数的返回值
 */
export function runInDelegationFrame<T>(
  frame: DelegationFrame,
  task: () => Promise<T>
): Promise<T> {
  return storage.run(frame, task)
}
