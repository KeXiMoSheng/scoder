import { useId, useState } from 'react'
import { ChevronDown, ChevronRight, ListTree } from 'lucide-react'
import type { AiWorkGroupRowProps } from './types'

/**
 * 一段已完成 AI 工作过程的外层折叠开关。
 *
 * 原来的思考行、命令行、工具行和中间说明全部保持原样，只在外层决定显示还是隐藏：
 * - 收起和展开都只显示处理了多少个操作，不额外概括具体做了什么；
 * - 展开时逐条恢复原始组件，样式和顺序不变；
 * - 内部条目保持挂载，收起再展开不会丢失工具行自身的展开状态。
 */
export default function AiWorkGroupRow({
  count,
  children
}: AiWorkGroupRowProps): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const bodyId = useId()
  const label = `已处理 ${count} 个操作`

  const toggle = (): void => {
    setExpanded((previous) => !previous)
  }

  return (
    <div className="mb-0.5" data-work-group={expanded ? 'expanded' : 'collapsed'}>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={bodyId}
        title={expanded ? '收起操作记录' : '展开操作记录'}
        className="flex h-6 w-full cursor-pointer items-center gap-1.5 rounded border-none bg-transparent px-1 text-left outline-none hover:bg-hover/60 focus-visible:ring-1 focus-visible:ring-line"
        onClick={toggle}
      >
        <span className="flex size-4 shrink-0 items-center justify-center text-dim">
          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        </span>
        <ListTree className="size-3.5 shrink-0 text-dim" aria-hidden />
        <span className="shrink-0 text-[13px] leading-6 text-dim">{label}</span>
      </button>
      <div
        id={bodyId}
        className={expanded ? 'mt-0.5' : 'hidden'}
        data-work-group-body={expanded ? 'expanded' : 'collapsed'}
      >
        {children}
      </div>
    </div>
  )
}
