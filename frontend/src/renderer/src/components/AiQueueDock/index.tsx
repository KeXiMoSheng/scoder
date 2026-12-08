import { useCallback, useState } from 'react'
import { ChevronDown, ChevronUp, ListOrdered, SendHorizontal, Trash2 } from 'lucide-react'
import { attachmentKey } from '@shared/ai/attachments'
import { attachmentLabel } from '../../lib/aiAttachment'
import type { AiQueueDockProps } from './types'

/** 行内动作按钮：与 DSH 队列条的圆形图标按钮同一套交互 */
const ACTION_CLASS =
  'inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border-none bg-transparent p-0 text-dim transition-colors hover:bg-hover hover:text-fg disabled:cursor-default disabled:opacity-40'

/**
 * 排队消息条：生成中提交的消息先排在这里，等当前这一轮结束后逐条成为新一轮。
 *
 * 显示结构参照 DeepSeek Harness 的 QueueDock：
 * - 只有一条时直接显示该行，不铺一层计数表头；
 * - 多条时默认收起为「N 条排队消息」表头，点开才列出每一行；
 * - 每行右侧提供「插话发送」与删除；插话发送仅在生成中可用。
 */
export default function AiQueueDock({
  items,
  running,
  onSteer,
  onRemove
}: AiQueueDockProps): React.JSX.Element | null {
  const [collapsed, setCollapsed] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)

  const steer = useCallback(
    (requestId: string): void => {
      setBusyId(requestId)
      void onSteer(requestId).finally(() => {
        setBusyId((current) => (current === requestId ? null : current))
      })
    },
    [onSteer]
  )

  const remove = useCallback(
    (requestId: string): void => {
      setBusyId(requestId)
      void onRemove(requestId).finally(() => {
        setBusyId((current) => (current === requestId ? null : current))
      })
    },
    [onRemove]
  )

  if (items.length === 0) {
    return null
  }

  const single = items.length === 1
  const expanded = single || !collapsed

  return (
    <div
      className="shrink-0 rounded-t-md border-t border-line bg-elevated pt-0.5"
      aria-label="排队消息"
      data-queue-dock=""
    >
      {single ? null : (
        <button
          type="button"
          className="flex h-9 w-full cursor-pointer items-center gap-2.5 border-none bg-transparent px-3 text-left text-[13px] font-medium text-fg"
          aria-expanded={expanded}
          onClick={() => {
            setCollapsed((value) => !value)
          }}
        >
          <span className="grid shrink-0 place-items-center text-dim" aria-hidden>
            <ListOrdered className="size-3.5" />
          </span>
          <span className="min-w-0 flex-1 truncate">{items.length} 条排队消息</span>
          <span className="grid size-3.5 shrink-0 place-items-center text-dim" aria-hidden>
            {expanded ? <ChevronDown className="size-3.5" /> : <ChevronUp className="size-3.5" />}
          </span>
        </button>
      )}
      {expanded ? (
        <ul className="m-0 max-h-[180px] list-none overflow-y-auto p-0">
          {items.map((item, index) => (
            <li
              key={item.requestId}
              className={`flex min-h-9 items-center gap-2.5 px-3 py-1${
                index === 0 ? '' : ' border-t border-line'
              }`}
            >
              {single ? (
                <span className="grid shrink-0 place-items-center text-dim" aria-hidden>
                  <ListOrdered className="size-3.5" />
                </span>
              ) : null}
              {item.attachments.length > 0 ? (
                <span className="flex min-w-0 max-w-[55%] shrink-0 items-center gap-1 overflow-hidden">
                  {item.attachments.slice(0, 3).map((attachment) => (
                    <span
                      key={attachmentKey(attachment)}
                      className="inline-flex h-6 max-w-[140px] shrink-0 items-center truncate rounded-[3px] border border-line bg-base px-1 text-[11px] text-dim"
                      title={attachment.path}
                    >
                      {attachmentLabel(attachment)}
                    </span>
                  ))}
                  {item.attachments.length > 3 ? (
                    <span className="shrink-0 text-[11px] text-dim">
                      +{item.attachments.length - 3}
                    </span>
                  ) : null}
                </span>
              ) : null}
              <span
                className="min-w-0 flex-1 truncate text-[13px] leading-6 text-fg"
                title={item.text}
              >
                {item.text.length > 0 ? item.text : `[${item.attachments.length} 个附件]`}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  className={ACTION_CLASS}
                  aria-label="插话发送"
                  title={running ? '插话发送：并入当前这一轮' : '插话发送仅在生成中可用'}
                  disabled={!running || busyId !== null}
                  onClick={() => {
                    steer(item.requestId)
                  }}
                >
                  <SendHorizontal className="size-3.5" />
                </button>
                <button
                  type="button"
                  className={ACTION_CLASS}
                  aria-label="删除排队消息"
                  title="删除排队消息"
                  disabled={busyId !== null}
                  onClick={() => {
                    remove(item.requestId)
                  }}
                >
                  <Trash2 className="size-3.5" />
                </button>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
