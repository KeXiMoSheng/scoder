import { createContext, useContext } from 'react'
import type { ConfirmFn } from './types'

/** 确认需求的分发入口：由 ConfirmProvider 提供，其余组件只通过 useConfirm 取用 */
export const ConfirmContext = createContext<ConfirmFn | null>(null)

/** 在组件里请求一次应用内确认；必须在 ConfirmProvider 内使用 */
export function useConfirm(): ConfirmFn {
  const confirm = useContext(ConfirmContext)
  if (confirm === null) {
    throw new Error('useConfirm 必须在 ConfirmProvider 内使用')
  }
  return confirm
}
