/**
 * 会话日志的数据模型：一行一个 JSON 记录，首行是会话头，其余是事件。
 *
 * 结构参考 deepseek-harness 的 session-format，但只保留本项目真正需要的一小部分：
 * 没有格式代际迁移、没有 surface 替换操作、没有流式 chunk 时间线。
 * 日志是唯一真相，发给模型的 ChatMessage 由重放得到（见 store.ts）。
 */
import type {
  AiAttachmentKind,
  AiSubagentStatus,
  AiTokenUsage,
  AiTurnEndReason,
  SubagentFileChange,
  ToolCardView
} from '../../../shared/ai/types'
import type { ToolImageRef } from '../images/types'

/**
 * 当前日志格式版本。
 * 只在“旧文件无法按新代码读取”时递增，并在 jsonl.ts 的读取分支里保留兼容；
 * 新增可选字段不算破坏性变更，不必升版本。
 */
export const SESSION_LOG_VERSION = 1

/** 会话头：文件首行，写出后不再修改（标题等可变信息走事件） */
export interface SessionLogHeader {
  type: 'session'
  version: number
  id: string
  /** 创建时间（Unix 毫秒） */
  createdAt: number
}

/**
 * 消息内容块。
 * 只保留文本、思考过程、用户附加文件与工具调用；后续加图片时在这里扩一个分支即可，
 * 不用改日志外层结构。
 */
export type SessionBlock =
  /**
   * 模型这一步的推理内容（思考过程），与正文分开保存：
   * 展示上单独一行，发给模型时默认不回放（DeepSeek 带 tools 的请求另行回传，见 llm/openai.ts）。
   */
  | { type: 'reasoning'; text: string }
  | { type: 'text'; text: string }
  /**
   * 用户附加的上下文：file/directory 只记录路径与类型，selection 额外记录选中行内容。
   * 展示层只渲染类型与路径（见 view.ts），重放时会展开给模型。
   */
  | {
      type: 'attachment'
      /** 相对工作区根的展示路径；粘贴的图片是展示名（如「粘贴的图片-1.webp」） */
      path: string
      kind: AiAttachmentKind
      /** kind 为 selection 时的起始行（1 起） */
      startLine?: number
      /** kind 为 selection 时的结束行（1 起，含） */
      endLine?: number
      /** kind 为 selection 时的选中文本 */
      text?: string
      /**
       * kind 为 image 时的图片引用：字节在 userData 的图片存储里，
       * 日志只记引用；重放时据此把图片重新放进用户消息。
       */
      image?: ToolImageRef
    }
  | { type: 'tool-call'; id: string; name: string; arguments: string }

/** 落盘的轮次结束原因：比 UI 的 turn-end 多一个「进程崩溃后补记」 */
export type StoredTurnEndReason = AiTurnEndReason | 'interrupted'

/** 事件载荷：键是事件类型，值是该类型的 data 结构 */
export interface SessionEventMap {
  /** 会话标题变更；取最后一条作为当前标题，auto 表示仍由自动流程管理（默认名/模型润色） */
  'session/title': { title: string; auto: boolean }
  /**
   * 一轮对话开始：cwd 与模型记在这里，同一会话换过项目也能追溯。
   * 模型调用设置同时保存一份快照：上下文窗口只用于本地用量与压缩口径，
   * 推理强度会随请求发出；模型配置之后被改掉或删除时，历史会话仍按当时的值展示。
   */
  'turn/start': {
    turn: number
    cwd: string
    modelConfigId: number
    /** 当时使用的模型名 */
    modelName?: string
    /** 当时的上下文窗口（token） */
    contextWindow?: number
    /** 当时的推理强度（reasoning_effort） */
    reasoningEffort?: string
  }
  /**
   * 用户输入（含文本、附件与图片引用）。
   * steering 表示这条输入是生成过程中插进来的：它落在某一轮内部，
   * 重开会话时仍能看出这层来源，与开新一轮的普通消息区分。
   */
  'user/message': {
    content: SessionBlock[]
    steering?: true
    /** 后台任务通知（如子智能体结算）：不是用户输入，展示为提示卡片 */
    notice?: true
  }
  /**
   * 后台子智能体启动：记在父会话日志里，历史重放时重建子智能体列表。
   * 子智能体自己的思考与工具过程写在独立的子会话日志里，按 childSessionId 关联。
   */
  'subagent/started': {
    childSessionId: string
    name: string
    description: string
    depth: number
  }
  /** 后台子智能体结算：补上终态、结束时间与改动文件清单 */
  'subagent/settled': {
    childSessionId: string
    status: Exclude<AiSubagentStatus, 'running'>
    /**
     * 子智能体改过的文件：带上首次改动轮次，主会话重放时生成改动清单，
     * 点击按子会话 id + 轮次打开基线 diff。
     */
    changes?: SubagentFileChange[]
  }
  /** 一次模型调用开始 */
  'step/start': { turn: number; step: number }
  /**
   * 模型这一步的输出：文本片段与它请求的工具调用。
   * interrupted 表示这条消息是被用户中止打断后补记的：内容只是中断前已流出的前缀，
   * 其中的工具调用一律不保留（中断发生在派发之前，保留就必须伪造结果）。
   */
  'assistant/message': {
    turn: number
    step: number
    content: SessionBlock[]
    interrupted?: true
  }
  /** 一次工具执行的结果，callId 与 assistant 消息里的 tool-call 块对应 */
  'tool/result': {
    turn: number
    step: number
    callId: string
    name: string
    ok: boolean
    text: string
    /**
     * 本次调用产出的图片（read_image）：
     * 只存内容寻址的引用，字节在 userData 的图片存储里。
     * 重放时据此在工具结果之后补一条图片消息，保证模型看到的历史与当初一致。
     */
    image?: ToolImageRef
    /** 用户中止本轮对话导致这次调用没有完成：重放时展示为「已停止」而不是失败 */
    stopped?: true
    /**
     * 执行后推导的展示卡片（工具私有载荷，核心不解释它）。
     * 存进日志才能保证历史重放与实时看到的卡片一致。
     */
    card?: ToolCardView
  }
  /**
   * 文件改动基线：本轮第一次写入/编辑某个文件之前的快照已落盘。
   * 只记录轮次、路径与 A/M 状态；文件内容在独立的快照目录里，
   * 避免整份文件内容把会话 jsonl 撑大。
   */
  'file/baseline': { turn: number; path: string; status: 'A' | 'M' }
  /** 一次模型调用结束（含其请求的工具执行） */
  'step/end': { turn: number; step: number; usage?: AiTokenUsage }
  /** 一轮对话结束：正常完成、用户中止、出错或上次崩溃补记 */
  'turn/end': { turn: number; reason: StoredTurnEndReason }
  /**
   * 上下文压缩：把 throughSeq 之前的消息折叠成一段摘要。
   *
   * 日志不删除任何原文——展示层照常按事件回放，用户还能回看完整对话；
   * 只有发给模型的重放（store.ts 的 replay）会以摘要消息替换被覆盖的部分。
   */
  'compaction/summary': {
    /** 摘要正文（模型输出，已清洗） */
    summary: string
    /** 被折叠的最后一个事件的 seq（含）；之后的原文继续原样发送 */
    throughSeq: number
    /** 折叠的模型可见消息条数（含上一次压缩的摘要） */
    shadowedMessages: number
    /** 自动（接近窗口上限）还是用户手动触发 */
    trigger: 'auto' | 'manual'
    /** 压缩后模型可见上下文的估算 token；真实 usage 回来之前面板用它 */
    estimatedTokens: number
  }
}

/** 事件类型名 */
export type SessionEventType = keyof SessionEventMap

/**
 * 一条持久化事件。
 * seq 在会话内从 0 起严格连续，读取时校验；发现断号说明文件被外部改动。
 * 用映射类型而不是泛型接口：这样 type 与 data 是真正的判别联合，
 * 读取后 switch(event.type) 能直接窄化 event.data，不需要断言。
 */
export type SessionEvent<T extends SessionEventType = SessionEventType> = {
  [K in SessionEventType]: {
    type: K
    seq: number
    /** 写入时间（Unix 毫秒） */
    time: number
    data: SessionEventMap[K]
  }
}[T]

/** 待写入的事件：seq 与 time 由仓库分配 */
export type SessionEventInput = {
  [K in SessionEventType]: { type: K; data: SessionEventMap[K] }
}[SessionEventType]

/** 一次读取的结果 */
export interface SessionLogContent {
  header: SessionLogHeader
  events: SessionEvent[]
  /** 尾部被丢弃的损坏行数：崩溃时可能只写入半行，属正常情况 */
  discarded: number
}
