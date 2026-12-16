/** AI 助手与渲染进程之间的公共契约：请求、事件、工具卡片 */

/** JSON 值：工具元数据必须可序列化，才能随 IPC 传递并写入会话日志 */
export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/** 工具参数 schema 的标量属性（P0 只使用模型真正需要的子集） */
export interface JsonSchemaScalarProperty {
  type: 'string' | 'number' | 'integer' | 'boolean'
  description: string
  enum?: string[]
}

/** 工具参数 schema 的数组属性：元素固定为对象（todo 清单这类结构化列表） */
export interface JsonSchemaArrayProperty {
  type: 'array'
  description: string
  items: JsonSchemaObject
}

/** 工具参数 schema 的单个属性 */
export type JsonSchemaProperty = JsonSchemaScalarProperty | JsonSchemaArrayProperty

/** 工具参数 schema：与 OpenAI function.parameters 兼容的对象形态 */
export interface JsonSchemaObject {
  type: 'object'
  properties: Record<string, JsonSchemaProperty>
  required?: string[]
  additionalProperties?: boolean
}

/**
 * 宽松的 JSON Schema 对象：MCP 服务端公布的 inputSchema 原样透传给模型。
 * 内置工具手写的 JsonSchemaObject 只覆盖真正用到的子集，
 * 外部 schema 可能带 enum/oneOf/$defs/anyOf 等关键字，裁剪会改变语义，因此不裁剪。
 */
export interface JsonSchemaLoose {
  type?: string
  properties?: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean | Record<string, unknown>
  /** 其余 JSON Schema 关键字按原样保留 */
  [keyword: string]: unknown
}

/** 工具参数 schema：内置工具的结构化形态，或 MCP 透传的外部 schema */
export type ToolParameterSchema = JsonSchemaObject | JsonSchemaLoose

/**
 * diff 卡片里的一行。
 * context 是未改动的上下文行，del 是被删掉的旧行，add 是新增行。
 * 由主进程算好行类型，渲染进程直接上色，不再自己算 diff。
 */
export type ToolHunkLine = {
  kind: 'context' | 'del' | 'add'
  text: string
}

/** diff 卡片的一个变更块（含上下文行） */
export type ToolHunk = {
  lines: ToolHunkLine[]
}

/**
 * 一次文件改动的统计，用于本轮改动清单。
 * status 对齐 git 的记号：A 本轮新建，M 本轮修改。
 */
export type ToolFileChange = {
  /** 相对工作区根的路径 */
  path: string
  /** 新增行数 */
  added: number
  /** 减少行数 */
  removed: number
  status: 'A' | 'M'
}

/**
 * 子智能体改过的文件及其在子会话里的首次改动轮次。
 * 主会话的变更文件面板据此展示子智能体的改动，点击时按子会话 id + 轮次取回基线。
 */
export type SubagentFileChange = ToolFileChange & {
  /** 子会话里第一次改动该文件的轮次 */
  turn: number
}

/**
 * 改动清单里的文件条目：子智能体改动会附带来源会话与轮次，
 * 同一个汇总清单因此可以同时容纳多个子智能体的文件。
 */
export type SourcedFileChange = ToolFileChange & {
  /** 来源子会话 id；缺省表示当前会话 */
  sessionId?: string
  /** 来源会话里第一次改动该文件的轮次；缺省使用清单条目的 turn */
  turn?: number
}

/**
 * 本轮某个文件的改动基线：第一次被 AI 写入/编辑之前的文件内容。
 * 由主进程在首次改动时落盘为快照（不写进会话日志，避免整份文件撑大 jsonl），
 * 点击对话里的改动文件时按 会话 + 轮次 + 路径 取回，交给 Monaco 做行内 diff。
 */
export interface AiFileChangeBaseline {
  /** 相对工作区根的路径 */
  path: string
  /**
   * 改动前内容（LF 换行）；新建文件为 ''。
   * null 表示当时文件太大/不是文本，无法作为 diff 基线。
   */
  before: string | null
  /** A 本轮新建，M 本轮修改 */
  status: 'A' | 'M'
  /** 该文件已保存的审查进度；从未打开过审查时为 null */
  review: AiFileReview | null
}

/**
 * 一个文件的审查进度。
 * 以 hunk 为计数单位：接受/拒绝各累加，remaining 是当前还没处理的 hunk 数。
 * 会话级面板据此显示「已接受 / 部分接受 / 已拒绝 / 待确认」。
 */
export interface AiFileReview {
  /** 相对工作区根的路径 */
  path: string
  /** 已采纳的 hunk 数 */
  accepted: number
  /** 已拒绝的 hunk 数 */
  rejected: number
  /** 当前仍待处理的 hunk 数 */
  remaining: number
  /** 最近一次更新时间（毫秒） */
  updatedAt: number
}

/**
 * 工具调用行的生命周期状态（对齐 deepseek-harness 的 ToolRowState）：
 * 参数流式生成中 → 执行中 → 成功 / 失败 / 被用户中止。
 * 状态只影响行的视觉与无障碍文案，不改变工具结果本身。
 */
export type ToolRowState = 'preparing' | 'running' | 'ok' | 'error' | 'stopped'

/** 任务清单条目的三态生命周期 */
export type TodoStatus = 'pending' | 'in_progress' | 'completed'

/**
 * 任务清单的一条：一句简短的祈使句加三态状态。
 * 清单每次整体替换，条目不需要稳定 id，因此刻意保持最小形状。
 */
export type TodoItem = {
  /** 任务内容，展示在卡片里的一行 */
  content: string
  status: TodoStatus
}

/**
 * 图片卡片的元信息：实际发给模型的格式、尺寸与字节数。
 * 渲染进程据此展示尺寸文案；图片字节另按卡片路径从工作区读取。
 */
export interface ToolImageMeta {
  mediaType: string
  width: number
  height: number
  bytes: number
}

/** ask_user_question 的一个可选项：标签会原样回传给模型，描述只用于展示 */
export interface AiQuestionOption {
  label: string
  /** 一句话说明取舍或影响 */
  description?: string
}

/**
 * 一次询问里的单个问题。
 * 由模型给出、主进程校验后写进工具卡片：卡片随调用参数与结果落进会话日志，
 * 历史重放时不需要再向模型要一遍问题。
 */
export interface AiQuestion {
  /** 问题 id：回答按它回填，同一次调用内唯一 */
  id: string
  question: string
  /** 可选短标题，如「确认」「选择方案」 */
  header?: string
  /** 可选的选择项；没有选项时用户只能自由输入 */
  options?: AiQuestionOption[]
  /** 是否允许选多个选项，默认单选 */
  multiSelect?: boolean
}

/** 用户对一个问题的回答：选中的选项标签与/或自由输入 */
export interface AiQuestionAnswer {
  /** 对应问题的 id */
  id: string
  /** 选中的选项标签；只输入了自由文本时为空数组 */
  selected: string[]
  /** 用户自己输入的回答；未输入时缺省 */
  custom?: string
}

/**
 * 工具卡片：主进程根据调用参数或结果推导出的展示意图。
 * 渲染进程只负责画卡片，不参与工具执行，也不解析文件内容。
 */
export interface ToolCardView {
  kind: 'generic' | 'read' | 'diff' | 'todo' | 'image' | 'question'
  title: string
  /** 卡片正文（read 为带行号的窗口；diff 卡片改用 hunks 渲染） */
  body?: string
  /** 涉及的文件（相对工作区根，供 UI 点击跳转） */
  path?: string
  /** 跳转行号（1 起） */
  line?: number
  /** kind 为 diff 时的逐块变更（由主进程算好并随日志保存，重放一致） */
  hunks?: ToolHunk[]
  /** kind 为 todo 时的清单快照：整表替换后模型认为的最新计划 */
  todos?: TodoItem[]
  /** kind 为 image 时的图片元信息（图片本体按 path 从工作区读取） */
  image?: ToolImageMeta
  /** kind 为 question 时模型提出的问题：渲染进程据此画交互卡片 */
  questions?: AiQuestion[]
  /** kind 为 question 且用户已回答时，按问题顺序记录的回答 */
  answers?: AiQuestionAnswer[]
  /**
   * bash 的退出码。非零退出码是「报告」而不是工具失败：
   * 行状态仍然是 ok，退出码单独标在行尾，供人判断这条命令是否真跑成功。
   */
  exitCode?: number
  /** 本次调用对这个文件的影响（增删行数与 A/M），供改动清单汇总 */
  change?: ToolFileChange
}

/**
 * 服务商返回的一次模型调用用量。
 * 字段名做了驼峰化，数值保持服务商原始计数，不再做任何估算。
 */
export interface AiTokenUsage {
  /** 本次请求的输入 token（包含系统提示、历史、工具声明与工具结果） */
  promptTokens: number
  /** 本次生成的输出 token */
  completionTokens: number
  /** 输入 + 输出 */
  totalTokens: number
}

/**
 * 上下文用量：直接取服务商返回的真实 usage，
 * 已用 = 输入 + 输出（输出会进入下一次请求，同样占用窗口）。
 */
export interface AiContextUsage {
  /** 已占用 token */
  usedTokens: number
  /** 上下文窗口上限 */
  limitTokens: number
  /**
   * 这个数字是本地估算而不是服务商计数。
   * 只在压缩刚完成、下一次模型调用还没有返回真实 usage 时出现，
   * 界面据此显示「约」，下一次 step/end 到达后自动变回真实值。
   */
  estimated?: boolean
}

/**
 * 用户附加给 AI 的上下文类型：
 * file/directory 只提供路径与类型，selection 额外携带选中的行内容，
 * image 是从剪切板粘贴的图片（字节随请求传给主进程，由主进程入库）。
 */
export type AiAttachmentKind = 'file' | 'directory' | 'selection' | 'image'

/**
 * 图片附件的元信息。
 * 主进程在入库时把实际发送的格式与尺寸写进会话日志，
 * 渲染进程只在点开时按 previewPath 交给编辑器预览。
 */
export interface AiImageAttachmentView {
  /** 实际发给模型的格式，如 image/webp */
  mediaType: string
  width?: number
  height?: number
  bytes?: number
  /** 会话历史里的只读预览路径：点开时由编辑器按图片预览打开 */
  previewPath?: string
}

/** 渲染进程传给主进程的附件：文件/目录为绝对路径（必须位于工作区内），图片为展示名 */
export interface AiAttachment extends AiAttachmentView {
  /** kind 为 selection 时的选中文本（整行内容）；其他类型缺省 */
  text?: string
  /** kind 为 image 时的 base64 字节（不含 data: 前缀）；其他类型缺省 */
  data?: string
  /** kind 为 image 时声明的格式；主进程会按字节重新识别，声明不符以字节为准 */
  mediaType?: string
}

/** 展示用附件：会话重放与本地回显共用，不包含可能很大的选中文本与图片字节 */
export interface AiAttachmentView {
  /** 文件/目录路径：发给模型的展示路径（相对工作区根）；图片为粘贴时的展示名 */
  path: string
  kind: AiAttachmentKind
  /** kind 为 selection 时的起始行（1 起） */
  startLine?: number
  /** kind 为 selection 时的结束行（1 起，含） */
  endLine?: number
  /** kind 为 image 时的图片元信息 */
  image?: AiImageAttachmentView
}

/** 粘贴图片入库的入参：渲染进程读到的 base64 字节与展示名 */
export interface AiStagedImageInput {
  /** 展示名（如「粘贴的图片-1.png」），同时决定预览页签的名字 */
  name: string
  /** 浏览器声明的格式；主进程按字节重新识别 */
  mediaType: string
  /** base64 字节（不含 data: 前缀） */
  data: string
}

/** 粘贴图片入库的结果：与消息里图片附件的展示信息一致 */
export interface AiStagedImage {
  mediaType: string
  width: number
  height: number
  bytes: number
  /** 可交给编辑器打开的绝对路径（带原文件名的别名） */
  previewPath: string
}

/** 发起一轮对话的请求：工作区由渲染进程按当前打开的项目传入 */
export interface AiSendRequest {
  /** 会话 id：同一 id 复用磁盘上的历史消息（一个会话一个 jsonl 文件） */
  sessionId: string
  /** 模型配置主键：API Key 不经过渲染进程，由主进程读库 */
  modelConfigId: number
  /** 工作区根目录的绝对路径，同时作为 AI 工具的边界 */
  cwd: string
  /** 用户本轮输入；本轮只发了图片时可以为空串 */
  prompt: string
  /**
   * 用户附加的上下文：file/directory 只带路径与类型，
   * selection 额外带选中行内容。
   */
  attachments?: AiAttachment[]
}

/**
 * 生成过程中一条消息的投递方式。
 * - queue：排进下一轮，等当前这一轮结束后作为独立的一轮发送；
 * - steer：插话，下一次模型调用前并进当前这一轮，模型带着它继续做。
 */
export type AiDeliveryMode = 'queue' | 'steer'

/**
 * 一轮对话执行期间提交消息的请求（排队或插话）。
 *
 * 与 {@link AiSendRequest} 的关键区别：
 * - 它不是「开一轮」：消息先排进该会话的收件箱，不打断正在执行的这一轮；
 * - queue 等这一轮结束后成为下一轮，steer 在下一个步边界并进当前这一轮；
 * - 沿用该轮已经选定的模型，因此不需要 modelConfigId。
 */
export interface AiEnqueueRequest {
  /** 会话 id：必须有一轮正在执行，否则消息无处排队 */
  sessionId: string
  /** 工作区根目录：附件按这个边界解析，需要与本轮一致 */
  cwd: string
  /**
   * 渲染进程生成的消息 id。
   * 送达时随 delivery 事件原样带回，界面据此把排队行 / 待送达气泡换成对话里的正式气泡。
   */
  requestId: string
  /** 消息正文；只发图片时可以为空串 */
  prompt: string
  /** 随消息一起发送的上下文，语义与普通消息的 attachments 相同 */
  attachments?: AiAttachment[]
  /** 排队等下一轮，还是插进当前这一轮；缺省按 queue 处理 */
  mode?: AiDeliveryMode
}

/**
 * 对一条排队消息的操作。
 * steer 即界面上的「插话发送」：把它从下一轮队列挪进当前这一轮的下一步。
 */
export type AiQueueAction = { kind: 'remove' } | { kind: 'steer' }

/**
 * 主进程推送给渲染进程的事件。
 * 约定：tool-call 在工具开始执行前发出，tool-result 在其结束后发出，
 * 两者用 callId 关联，UI 据此把挂起卡片替换为完成卡片。
 */
export type AiEvent =
  | { type: 'turn-start'; sessionId: string; turn: number }
  | { type: 'step-start'; step: number }
  | { type: 'text-delta'; text: string }
  /**
   * 思考过程增量：服务商把推理内容与正文分开返回（DeepSeek 的 reasoning_content、
   * 部分网关的 reasoning），界面据此实时追加一段「思考」行。
   * 没有推理内容的模型不会发这个事件。
   */
  | { type: 'reasoning-delta'; text: string }
  /**
   * 一条排队 / 插话消息已经进入对话：主进程已写进日志、追加到下一条请求。
   * 界面据此把排队行（queue）或待送达气泡（steer）收掉，换成正式的用户气泡。
   */
  | {
      type: 'delivery'
      /** 与 enqueue 请求里的 requestId 一致 */
      requestId: string
      /** queue：作为新一轮的开场消息；steer：并在当前这一轮里 */
      mode: AiDeliveryMode
      /** 消息正文（只发图片时为空串） */
      text: string
      /** 随消息发送的上下文，用于气泡里的附件标签 */
      attachments: AiAttachmentView[]
    }
  /**
   * 一条后台任务通知（如子智能体结算）已经写进会话日志并作为用户角色消息进入对话。
   * 不是用户敲的输入，界面按提示卡片展示。
   */
  | { type: 'notice'; text: string }
  /** 一个后台子智能体启动：父会话收到，界面据此把子智能体列进列表并显示运行中 */
  | { type: 'subagent-started'; subagent: AiSubagentInfo }
  /** 一个后台子智能体结算（完成 / 失败 / 中止）：界面更新该子智能体的状态与耗时 */
  | { type: 'subagent-settled'; subagent: AiSubagentInfo }
  /**
   * 尚未送达的插话被丢弃：本轮被中止、出错或结束后没有再接续。
   * 文本随事件带回，界面把它们还给输入框，避免用户敲的字无声消失。
   */
  | { type: 'steering-cleared'; texts: string[] }
  /**
   * 工具调用行先以「准备中」出现：模型仍在流式生成参数时，界面就能看到
   * 即将执行哪个工具。callId 与随后的 tool-call 一致，后者把同一行升级为执行中。
   */
  | { type: 'tool-preparing'; callId: string; name: string }
  | {
      type: 'tool-call'
      callId: string
      name: string
      args: unknown
      turn: number
      card?: ToolCardView
    }
  | {
      type: 'tool-result'
      callId: string
      ok: boolean
      text: string
      /** 所属轮次：界面据此自动打开本轮的改动审查（与日志里的轮次一致） */
      turn: number
      /** 用户中止本轮对话导致这次调用没有完成：行状态展示为「已停止」 */
      stopped?: true
      card?: ToolCardView
    }
  /** 写工具落盘后的通知：渲染进程据此刷新文件树与已打开的编辑器 */
  | { type: 'file-changed'; paths: string[] }
  /** 自动标题润色完成：标签栏与历史列表据此更新标题 */
  | { type: 'session-title'; title: string }
  /** 上下文用量变化：服务商返回真实 usage 后推送 */
  | { type: 'context-usage'; usage: AiContextUsage }
  /**
   * 一次上下文压缩完成：较早的历史已经折叠成摘要并写进会话日志。
   * 界面据此插入一条压缩标记，不必重新载入整个会话。
   */
  | {
      type: 'compaction'
      /** 自动（接近窗口上限）或用户手动触发 */
      trigger: 'auto' | 'manual'
      summary: string
      /** 折叠进摘要的模型可见消息条数 */
      shadowedMessages: number
    }
  | { type: 'approval-request'; requestId: string; toolName: string; reason: string }
  | { type: 'error'; message: string }
  | { type: 'turn-end'; reason: 'done' | 'aborted' | 'error' }

/** 一轮对话的终止原因（turn-end 事件的载荷） */
export type AiTurnEndReason = Extract<AiEvent, { type: 'turn-end' }>['reason']

/**
 * 主进程推送的单条事件：带会话 id。
 * 同一进程可能同时跑多个会话，渲染进程据此只更新当前打开的那个。
 */
export interface AiEventEnvelope {
  sessionId: string
  event: AiEvent
}

/**
 * 会话中的一条展示条目：由磁盘事件整理而来，渲染进程直接可用。
 * 助手文本与工具卡片是分开的条目，按发生顺序排列：
 * 流式追加时只需在尾部新建或更新最后一个，不必回改前面的结构。
 */
export type AiMessageView =
  | {
      kind: 'user'
      id: string
      time: number
      text: string
      /** 本轮附加的上下文（文件/目录/选中行）；没有附件时缺省 */
      attachments?: AiAttachmentView[]
      /**
       * 这条消息是生成过程中插进来的：
       * 它落在某一轮内部（不是开新一轮的普通消息），重开会话时仍能看出这层来源。
       */
      steering?: true
    }
  /**
   * 后台任务通知：非用户输入，以提示卡片展示；模型按用户角色消息读取。
   */
  | { kind: 'notice'; id: string; time: number; text: string }
  /**
   * 一段思考过程（reasoning）：模型在给出回答或调用工具前流出的推理内容。
   * 展示上与助手正文分开（默认收起），但同属一步输出，历史重放时按原顺序排在正文之前。
   */
  | {
      kind: 'reasoning'
      id: string
      time: number
      /** 所属轮次：实时条目带上它，历史条目来自 assistant/message 事件 */
      turn?: number
      /** 思考全文；流式期间持续追加 */
      text: string
      /** 仍在流式生成：行尾显示进行中的提示，收起摘要跟着最新一段走 */
      streaming?: boolean
    }
  | {
      kind: 'assistant'
      id: string
      time: number
      /** 所属轮次：回合结束页脚按轮次汇总 AI 文本，旧日志也可能缺省 */
      turn?: number
      text: string
      /**
       * 这段回复是被用户中止打断的：文本只保留中断前已流出的前缀。
       * 来自日志里的 interrupted 标记（历史）或 turn-end 的 aborted（实时）。
       */
      interrupted?: boolean
    }
  /** 每一轮结束的页脚：当前时间 + 复制本轮 AI 文本（Markdown） */
  | { kind: 'turn-footer'; id: string; time: number; turn: number; text: string }
  /**
   * 上下文压缩标记：这条之前的较早消息已经折叠成摘要。
   * 原文仍完整保留在日志里，界面照旧展示；模型之后只读摘要与其后的消息。
   */
  | {
      kind: 'compaction'
      id: string
      time: number
      trigger: 'auto' | 'manual'
      summary: string
      shadowedMessages: number
    }
  | {
      kind: 'tool'
      id: string
      time: number
      /** 所属轮次：点击改动文件时据此取回本轮基线；旧日志或准备中的行可能缺省 */
      turn?: number
      callId: string
      name: string
      /** 模型给出的原始参数 JSON 字符串；参数尚未生成完时为空串 */
      arguments: string
      /** 行状态：准备中 → 执行中 → 成功 / 失败 / 被中止 */
      status: ToolRowState
      /** 工具结果文本（展示用，可能较长）；执行结束后才有 */
      resultText?: string
      /** 卡片展示意图：主进程按工具定义推导并随日志保存，历史与实时一致 */
      card?: ToolCardView
    }
  /** 本轮改动清单：一轮对话结束时附着在消息末尾 */
  | {
      kind: 'changes'
      id: string
      time: number
      /** 所属轮次：点击文件时据此取回本轮基线；旧日志可能缺省 */
      turn?: number
      /**
       * 由多个子智能体改动汇总而成：主对话只显示一张清单，不按子会话拆成多轮。
       * 每个文件的来源会话与轮次在 files 里单独携带。
       */
      origin?: 'subagent'
      files: SourcedFileChange[]
    }

/**
 * 一条还在收件箱里、尚未进入对话的消息。
 * 排队（queue）显示在输入区上方的队列条里，插话（steer）显示为对话末尾的待送达气泡。
 */
export interface AiPendingDeliveryView {
  requestId: string
  mode: AiDeliveryMode
  /** 入队时间（Unix 毫秒） */
  time: number
  /** 消息正文；只发图片时为空串 */
  text: string
  /** 随消息发送的上下文 */
  attachments: AiAttachmentView[]
}

/** 子智能体状态：running 表示仍在后台执行，其余为终态 */
export type AiSubagentStatus = 'running' | 'completed' | 'error' | 'aborted'

/**
 * 列表与切换视图用的子智能体摘要。
 * 内容本身在独立的子会话日志里；这里只保留列表展示与定位所需的元信息。
 */
export interface AiSubagentInfo {
  /** 子会话 id：点击进入子智能体思考过程时按它读取子会话日志与事件流 */
  sessionId: string
  /** 模型与界面引用的名字：同一父会话内唯一（agent-1、agent-2…） */
  name: string
  /** 任务说明里的短标题 */
  description: string
  /** 相对根的委派深度 */
  depth: number
  status: AiSubagentStatus
  /** 启动时间（Unix 毫秒） */
  startedAt: number
  /** 结算时间（Unix 毫秒）；运行中缺省 */
  endedAt?: number
  /** 子智能体改过的文件与统计（含首次改动轮次）；没有则缺省 */
  changes?: SubagentFileChange[]
}

/** 打开会话时载入的内容：磁盘历史 + 执行状态 + 按日志重放出的上下文用量 */
export interface AiLoadedSession {
  messages: AiMessageView[]
  running: boolean
  /** 打开会话时的上下文用量；从未调用过模型时为 0 */
  usage: AiContextUsage
  /** 还排在收件箱里的消息：刷新界面后队列条与待送达气泡照旧 */
  pending: AiPendingDeliveryView[]
  /** 当前会话的历史及正在执行的子智能体（子会话本身载入时为空） */
  subagents: AiSubagentInfo[]
}

/**
 * 会话摘要：主进程扫描会话目录后汇总，供渲染进程恢复标签栏与历史列表。
 * 与磁盘日志的对应关系：title 取最后一条 session/title 事件，
 * updatedAt 取最后一条事件的时间。
 */
export interface AiSessionSummary {
  id: string
  title: string
  /**
   * 标题是否仍由自动生成（默认名或模型润色）。
   * 用户手工重命名后置 false：此后自动标题不再覆盖它。
   */
  autoTitle: boolean
  /** 创建时间（毫秒时间戳） */
  createdAt: number
  /** 最后活动时间（毫秒时间戳） */
  updatedAt: number
}

/** 手动压缩一个会话的结果：被折叠的消息条数与摘要正文 */
export interface AiCompactionResult {
  /** 折叠进摘要的模型可见消息条数 */
  shadowedMessages: number
  /** 摘要正文（同时已经写入会话日志） */
  summary: string
}

/**
 * 导出会话日志的结果：
 * - exported：已复制到 path；
 * - canceled：用户在目录选择框里取消；
 * - empty：会话还没有落盘内容（新建后没发过消息）。
 * 失败原因（无权限、磁盘错误等）通过异常抛出，由渲染进程弹应用内对话框。
 */
export type AiSessionExportResult =
  { status: 'exported'; path: string } | { status: 'canceled' } | { status: 'empty' }

/**
 * 批量导出会话日志的结果：
 * - exported：目录已选定，paths 为复制出的文件；missing 为没有落盘内容的会话 id（跳过，不算失败）；
 * - canceled：用户在目录选择框里取消；
 * - empty：选中的会话都还没有落盘内容，未弹出目录选择框。
 * 失败原因（无权限、磁盘错误等）通过异常抛出，由渲染进程弹应用内对话框。
 */
export type AiSessionsExportResult =
  | { status: 'exported'; dir: string; paths: string[]; missing: string[] }
  | { status: 'canceled' }
  | { status: 'empty' }

/** 批量删除里没有删掉的会话及原因（例如本轮对话仍在执行） */
export interface AiSessionDeleteSkip {
  /** 没有删除的会话 id */
  id: string
  /** 面向用户的原因说明 */
  reason: string
}

/**
 * 批量删除会话日志的结果：
 * deleted 为真正删掉的会话 id，skipped 为没能删除的会话及原因。
 * 删除前的确认由渲染进程的应用内对话框完成，与单条删除保持一致。
 */
export interface AiSessionsDeleteResult {
  /** 真正删掉的会话 id */
  deleted: string[]
  /** 没有删除的会话及原因（例如本轮对话仍在执行） */
  skipped: AiSessionDeleteSkip[]
}

/** 经 preload 暴露给渲染进程的 AI 能力（白名单方法） */
export interface AiAPI {
  /** 启动一轮对话；立即返回，后续进展通过 onEvent 推送 */
  send: (request: AiSendRequest) => Promise<void>
  /**
   * 在一轮对话执行期间提交消息：排队等下一轮，或插进当前这一轮。
   * 没有正在执行的一轮时抛错，界面把文本还给输入框。
   */
  enqueue: (request: AiEnqueueRequest) => Promise<void>
  /**
   * 修改一条排队消息：删除，或「插话发送」挪进当前这一轮。
   * 消息已经送达 / 已经开始发送时抛错。
   */
  updateQueue: (sessionId: string, requestId: string, action: AiQueueAction) => Promise<void>
  /** 中止指定会话正在执行的一轮对话 */
  abort: (sessionId: string) => void
  /**
   * 把一张粘贴的图片先存进图片存储，返回可打开的预览路径。
   * 粘贴时就会调用：这样草稿里的图片标签已经能点开预览，不等消息发送。
   */
  stageImage: (input: AiStagedImageInput) => Promise<AiStagedImage>
  /** 回应一次审批请求（P1 的写操作会用到） */
  respondApproval: (requestId: string, approved: boolean) => void
  /**
   * 回答一次 ask_user_question：把该调用所有问题的答案一次性交给主进程，
   * 挂起的工具调用随继续执行。问题已结束（本轮中止、会话结束或已答复）时抛错。
   */
  answerQuestion: (sessionId: string, callId: string, answers: AiQuestionAnswer[]) => Promise<void>
  /** 订阅主进程事件；返回取消订阅函数。回调带会话 id，供多会话并发时过滤 */
  onEvent: (listener: (payload: AiEventEnvelope) => void) => () => void
  /** 读取一个会话的历史消息（从 jsonl 日志重放）与执行状态 */
  loadMessages: (cwd: string, sessionId: string) => Promise<AiLoadedSession>
  /**
   * 手动压缩当前会话的较早历史：把已经结束的轮次折叠成一段摘要。
   * 会话正在执行或没有可压缩的轮次时抛错。
   */
  compactSession: (cwd: string, sessionId: string) => Promise<AiCompactionResult>
  /**
   * 读取某轮对话中某个文件的改动基线（本轮第一次改动前的内容）。
   * 没有记录（旧会话、通过 bash 等工具改动）时返回 null。
   */
  readChangeBaseline: (
    cwd: string,
    sessionId: string,
    turn: number,
    path: string
  ) => Promise<AiFileChangeBaseline | null>
  /**
   * 覆盖某轮某文件的 diff 基线。
   * 「接受」一处改动时调用：把已接受的内容并进基线，重新打开 diff 时不再重复展示。
   */
  saveChangeBaseline: (
    cwd: string,
    sessionId: string,
    turn: number,
    path: string,
    before: string
  ) => Promise<void>
  /** 读取一个会话里所有文件的审查进度 */
  readReviews: (cwd: string, sessionId: string) => Promise<AiFileReview[]>
  /** 保存一个文件的审查进度（会话级面板与 diff 视图共用） */
  saveReview: (cwd: string, sessionId: string, review: AiFileReview) => Promise<void>
  /** 列出某个项目下的全部会话（按最后活动时间倒序） */
  listSessions: (cwd: string) => Promise<AiSessionSummary[]>
  /** 删除一个会话日志；确认由渲染进程的应用内对话框完成 */
  deleteSession: (cwd: string, id: string) => Promise<void>
  /**
   * 批量删除会话日志：逐个删除选中会话的日志与改动快照。
   * 正在执行的一轮对话所在的会话会被跳过，并在结果里说明原因。
   */
  deleteSessions: (cwd: string, ids: string[]) => Promise<AiSessionsDeleteResult>
  /** 保存会话标题；autoTitle 为 true 表示仍是自动生成的标题 */
  updateSessionTitle: (cwd: string, id: string, title: string, autoTitle: boolean) => Promise<void>
  /**
   * 导出会话日志：主进程弹出目录选择框，把该会话的 jsonl 复制过去。
   * 取消与空会话以结果状态返回，不抛异常。
   */
  exportSession: (cwd: string, id: string) => Promise<AiSessionExportResult>
  /**
   * 批量导出会话日志：只弹一次目录选择框，与单条导出使用同一套选择参数，
   * 把选中会话的 jsonl 全部复制过去；没有落盘内容的会话跳过并在结果里列出。
   */
  exportSessions: (cwd: string, ids: string[]) => Promise<AiSessionsExportResult>
}
