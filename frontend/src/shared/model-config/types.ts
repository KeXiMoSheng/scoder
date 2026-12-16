/**
 * 模型配置域：数据库 model_configs 表在进程边界上的投影。
 * 这里是跨进程共享的“领域类型”，不是表结构本身——行映射（snake_case → camelCase）
 * 只在主进程 db/model-configs.ts 内发生。
 */

/**
 * 通用上下文窗口档位（token）：模型没有自带 context_windows 时使用，默认选中 300k。
 * 一键导入会为每个模型记录 /models 返回的 context_windows，实际可选值以那份为准。
 */
export const MODEL_CONTEXT_WINDOW_OPTIONS = [300_000, 600_000, 1_000_000] as const

/** 上下文窗口大小（token）；具体档位由模型的 contextWindows 决定，可能是 192k、512k 等 */
export type ModelContextWindow = number

/** 缺省上下文窗口：手工新建模型与未配置时的用量口径 */
export const DEFAULT_MODEL_CONTEXT_WINDOW: ModelContextWindow = 300_000

/** 没有自带 reasoning_efforts 时的默认档位：low / high / max */
export const MODEL_REASONING_EFFORT_OPTIONS = ['low', 'high', 'max'] as const

/** 思考深度；具体档位由模型的 reasoningEfforts 决定，可能是 xhigh、medium 等 */
export type ModelReasoningEffort = string

/** 缺省思考深度：没有更具体的默认值时用 low */
export const DEFAULT_MODEL_REASONING_EFFORT: ModelReasoningEffort = 'low'

/** 已保存的模型配置（对应数据库 model_configs 表的一行） */
export interface ModelConfig {
  /** 自增主键 */
  id: number
  /** 模型供应商名，如 OpenAI */
  providerName: string
  /** 模型服务地址（OpenAI 兼容的 base URL） */
  baseUrl: string
  /** 模型显示名称（界面上展示的名字） */
  displayName: string
  /** 模型名称（调用接口时使用的 model 参数） */
  modelName: string
  /** API Key（本地明文存储；主进程调用模型时读取，渲染进程只在设置页回填使用） */
  apiKey: string
  /** 上下文窗口大小（token）：用于对话页的上下文用量口径，不是请求参数 */
  contextWindow: ModelContextWindow
  /** 思考深度：作为 reasoning_effort 随请求发送 */
  reasoningEffort: ModelReasoningEffort
  /** 模型支持的上下文窗口档位（来自远程 /models）；空数组表示按通用档位展示（默认 300k） */
  contextWindows: number[]
  /** 模型支持的思考深度档位（来自远程 /models）；空数组表示按默认档位 low / high / max 展示 */
  reasoningEfforts: string[]
  /**
   * 是否开启智能体团队协作。
   * 开启后模型才能创建并操作子智能体（下发 subagent 工具与委派规则）；
   * 关闭时工具与提示词段一并隐藏，运行时也拒绝委派调用。
   */
  teamEnabled: boolean
  /** 消耗倍率，如 x0.69；空串表示服务商未提供 */
  credits: string
  /** 创建时间（UTC，ISO 字符串） */
  createdAt: string
  /** 最后更新时间（UTC，ISO 字符串） */
  updatedAt: string
}

/** 新建/更新模型配置时提交的字段 */
export interface ModelConfigInput {
  providerName: string
  baseUrl: string
  displayName: string
  modelName: string
  /** API Key；本地模型等场景允许为空字符串 */
  apiKey: string
  /**
   * 当前上下文窗口，必须是 contextWindows 里的一档（缺省时按通用档位）。
   * 缺省时取第一个档位：新建与一键导入都从第一个档位开始；
   * 设置页更新时保留表单提交的值，原值在新档位里不存在时同样取第一个档位。
   */
  contextWindow?: ModelContextWindow
  /** 当前思考深度；缺省语义与上下文窗口相同（取第一个档位） */
  reasoningEffort?: ModelReasoningEffort
  /**
   * 模型支持的上下文窗口档位，来自 /models 的 context_windows。
   * 缺省时：新建存空数组（走通用档位），更新保留库里原值；
   * 显式空数组表示清空元数据，按通用档位处理。
   */
  contextWindows?: number[]
  /**
   * 模型支持的思考深度档位，来自 /models 的 reasoning_efforts；
   * 缺省语义与 contextWindows 相同，显式空数组表示清空元数据、按默认档位处理。
   */
  reasoningEfforts?: string[]
  /**
   * 是否开启智能体团队协作；缺省时新建默认关闭，更新保留库里原值。
   */
  teamEnabled?: boolean
  /** 消耗倍率，来自 /models 的 credits，如 x0.69；空值表示本次不更新 */
  credits?: string
}

/**
 * 一键导入：拉取远程模型列表的参数。
 * 请求由主进程发起——渲染进程直连第三方地址会被 CORS 拦住。
 */
export interface RemoteModelListRequest {
  /** 模型请求地址：导入后写入每条配置的 baseUrl */
  baseUrl: string
  /** 模型列表地址（完整 URL，通常以 /models 结尾） */
  modelsUrl: string
  /** Authorization 头的值，如 Bearer sk-…；API Key 取 Bearer 之后的部分 */
  authorization: string
}

/** 一键导入的结果 */
export interface ModelImportResult {
  /** 本次新建的配置 */
  created: ModelConfig[]
  /** 因「供应商名 + 模型地址 + 模型名称」一致而被覆盖的配置 */
  updated: ModelConfig[]
}
