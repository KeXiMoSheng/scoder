import { ArrowLeft, ChevronDown } from 'lucide-react'
import AiMessageList from '../AiMessageList'
import SubagentStatusBadge from '../SubagentStatusBadge'
import { useAiChat } from '../../hooks/useAiChat'
import type { SubagentChatViewProps } from './types'

/**
 * 子智能体的思考过程视图：复用主对话的条目渲染，实时显示它的思考、
 * 工具调用、工具结果与图片；没有输入区，顶部可返回主智能体。
 */
export default function SubagentChatView({
  info,
  cwd,
  onBack,
  onSwitch,
  onOpenFile
}: SubagentChatViewProps): React.JSX.Element {
  const { messages, running, error, answerQuestion } = useAiChat(info.sessionId, cwd)
  const status = running ? 'running' : info.status

  return (
    <>
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-line px-2">
        <button
          type="button"
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-[3px] border-none bg-transparent px-1 py-0.5 text-[11px] text-dim transition-colors hover:bg-hover/60 hover:text-fg"
          aria-label="返回主智能体"
          title="返回主智能体"
          onClick={onBack}
        >
          <ArrowLeft className="size-3.5" />
          主智能体
        </button>
        <span className="shrink-0 text-[11px] text-dim/60" aria-hidden>
          /
        </span>
        <span
          className="min-w-0 max-w-[140px] shrink-0 truncate font-mono text-[11px] text-fg"
          title={info.name}
        >
          {info.name}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-dim" title={info.description}>
          {info.description}
        </span>
        {onSwitch === undefined ? null : (
          <button
            type="button"
            className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-[3px] border-none bg-transparent px-1 py-0.5 text-[11px] text-dim transition-colors hover:bg-hover/60 hover:text-fg"
            aria-label="切换子智能体"
            title="切换子智能体"
            onClick={onSwitch}
          >
            切换
            <ChevronDown className="size-3" />
          </button>
        )}
        <SubagentStatusBadge status={status} />
      </div>
      <AiMessageList
        messages={messages}
        running={running}
        error={error}
        pendingSteers={[]}
        emptyHint="子智能体还没有开始输出"
        cwd={cwd}
        onAnswerQuestion={answerQuestion}
        onOpenFile={onOpenFile}
      />
    </>
  )
}
