import { useCallback, useRef, useState } from 'react'
import MessageDialog from '../MessageDialog'
import type { ReactNode } from 'react'
import { ConfirmContext } from './context'
import type { ConfirmAction, ConfirmFn, ConfirmOptions } from './types'

/** 没有显式给按钮时的缺省组合：取消 / 确定 */
const DEFAULT_ACTIONS: ConfirmAction[] = [
  { label: '取消', value: 'cancel' },
  { label: '确定', value: 'confirm', primary: true }
]

interface PendingConfirm {
  options: ConfirmOptions
  resolve: (value: string | null) => void
  /** 已经做出选择：重复点击（双击）时不再二次兑现 */
  settled: boolean
}

/**
 * 应用内确认对话框的宿主：包在应用最外层，任意组件用 useConfirm() 请求确认。
 *
 * 选择在主进程弹 showMessageBox 时，各条删除路径都要把窗口、按钮与确认逻辑抄一遍，
 * 而且原生弹窗不跟随应用主题；统一成应用内对话框后，文案由调用方按自己的数据拼，
 * 主进程的 IPC 只负责真正落盘 / 落库。
 * 请求按到达顺序排队，前一个关闭后才显示下一个，避免两个确认框互相覆盖。
 */
export function ConfirmProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [current, setCurrent] = useState<PendingConfirm | null>(null)
  // 队列与「当前等待中的 resolve」放在 ref 里：从事件回调里同步取用，不受渲染时机影响
  const queueRef = useRef<PendingConfirm[]>([])
  const resolveRef = useRef<((value: string | null) => void) | null>(null)

  /** 显示队首的请求；队列为空时收起对话框 */
  const showNext = useCallback((): void => {
    const next = queueRef.current.shift()
    if (next === undefined) {
      resolveRef.current = null
      setCurrent(null)
      return
    }
    resolveRef.current = next.resolve
    setCurrent(next)
  }, [])

  const confirm = useCallback<ConfirmFn>(
    (options) =>
      new Promise<string | null>((resolve) => {
        queueRef.current.push({ options, resolve, settled: false })
        // 已经有对话框在展示时只排队，等 settle 后再轮到它
        if (resolveRef.current === null) {
          showNext()
        }
      }),
    [showNext]
  )

  /** 用户做出选择（或关闭对话框）：兑现 Promise 后切到下一个请求；同一请求只兑现一次 */
  const settle = useCallback(
    (request: PendingConfirm, value: string | null): void => {
      if (request.settled || resolveRef.current !== request.resolve) {
        return
      }
      request.settled = true
      resolveRef.current = null
      showNext()
      request.resolve(value)
    },
    [showNext]
  )

  const options = current?.options
  const actions = options?.actions ?? DEFAULT_ACTIONS

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {current === null || options === undefined ? null : (
        <MessageDialog
          title={options.title}
          message={options.message}
          {...(options.detail === undefined ? {} : { detail: options.detail })}
          tone={options.tone ?? 'info'}
          actions={actions.map((action) => ({
            label: action.label,
            ...(action.primary === true ? { primary: true } : {}),
            onClick: () => settle(current, action.value)
          }))}
          onClose={() => settle(current, null)}
        />
      )}
    </ConfirmContext.Provider>
  )
}
