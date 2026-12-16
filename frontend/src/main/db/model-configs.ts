import {
  type ModelConfig,
  type ModelConfigInput,
  type ModelContextWindow,
  type ModelImportResult,
  type ModelReasoningEffort
} from '../../shared/model-config/types'
import {
  contextWindowOptions,
  pickContextWindow,
  pickReasoningEffort,
  reasoningEffortOptions
} from '../../shared/model-config/options'
import { requireDatabase } from './connection'
import { DbError } from './errors'

/** 查询列固定列出，避免 SELECT * 在加字段后把多余列带进映射 */
const MODEL_CONFIG_COLUMNS =
  'id, provider_name, base_url, display_name, model_name, api_key, context_window, reasoning_effort, context_windows, reasoning_efforts, team_enabled, credits, created_at, updated_at'

/** 新增行的语句：单条新建与批量导入共用同一份列顺序 */
const INSERT_MODEL_CONFIG_SQL = `
  INSERT INTO model_configs (
    provider_name, base_url, display_name, model_name, api_key,
    context_window, reasoning_effort, context_windows, reasoning_efforts, team_enabled, credits
  )
  VALUES (
    @providerName, @baseUrl, @displayName, @modelName, @apiKey,
    @contextWindow, @reasoningEffort, @contextWindows, @reasoningEfforts, @teamEnabled, @credits
  )
`

/**
 * 覆盖已有行的语句：单条更新与批量导入共用同一份列顺序。
 * 档位列表与倍率用 COALESCE：调用方没传（如设置页表单）时保留一键导入写入的元数据；
 * 窗口与思考深度在写入前已按模型档位解析，直接落库。
 */
const UPDATE_MODEL_CONFIG_SQL = `
  UPDATE model_configs
  SET provider_name = @providerName,
      base_url = @baseUrl,
      display_name = @displayName,
      model_name = @modelName,
      api_key = @apiKey,
      context_window = @contextWindow,
      reasoning_effort = @reasoningEffort,
      context_windows = COALESCE(@contextWindows, context_windows),
      reasoning_efforts = COALESCE(@reasoningEfforts, reasoning_efforts),
      team_enabled = COALESCE(@teamEnabled, team_enabled),
      credits = COALESCE(@credits, credits),
      updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE id = @id
`

/** 单次一键导入允许的最大条数：防止一次塞入过多记录 */
const MAX_IMPORT_BATCH = 500

/** model_configs 表的原始行（snake_case，仅在本文件出现） */
interface ModelConfigRow {
  id: number
  provider_name: string
  base_url: string
  display_name: string
  model_name: string
  api_key: string
  context_window: number
  reasoning_effort: string
  context_windows: string
  reasoning_efforts: string
  team_enabled: number
  credits: string
  created_at: string
  updated_at: string
}

/** 行记录 → 渲染进程共享类型（snake_case → camelCase） */
function toModelConfig(row: ModelConfigRow): ModelConfig {
  const contextWindows = parseNumberList(row.context_windows)
  const reasoningEfforts = parseStringList(row.reasoning_efforts)
  return {
    id: row.id,
    providerName: row.provider_name,
    baseUrl: row.base_url,
    displayName: row.display_name,
    modelName: row.model_name,
    apiKey: row.api_key,
    contextWindow: pickContextWindow(contextWindowOptions({ contextWindows }), row.context_window),
    reasoningEffort: pickReasoningEffort(
      reasoningEffortOptions({ reasoningEfforts }),
      row.reasoning_effort
    ),
    contextWindows,
    reasoningEfforts,
    teamEnabled: row.team_enabled === 1,
    credits: row.credits ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/** JSON 列 → 数组；列损坏或不是数组时按空数组处理，不让整张列表失败 */
function parseJsonArray(value: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/** 读库时的兜底：只认正整数档位，去重后升序 */
function parseNumberList(value: string): number[] {
  const result: number[] = []
  for (const item of parseJsonArray(value)) {
    if (typeof item === 'number' && Number.isInteger(item) && item > 0 && !result.includes(item)) {
      result.push(item)
    }
  }
  return result.sort((left, right) => left - right)
}

/** 读库时的兜底：只认非空字符串档位，按原顺序去重 */
function parseStringList(value: string): string[] {
  const result: string[] = []
  for (const item of parseJsonArray(value)) {
    const option = typeof item === 'string' ? item.trim() : ''
    if (option && !result.includes(option)) {
      result.push(option)
    }
  }
  return result
}

/** 写入时的校验：上下文窗口必须是正整数；缺省（undefined/null）表示沿用原值 */
function normalizeContextWindow(value: unknown): ModelContextWindow | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new DbError('上下文窗口大小无效', 'INVALID_ARGUMENT')
  }
  return value
}

/** 写入时的思考深度校验：去空白后不允许为空 */
function normalizeReasoningEffort(value: unknown): ModelReasoningEffort | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DbError('思考深度无效', 'INVALID_ARGUMENT')
  }
  return value.trim()
}

/** 档位列表校验：只接受正整数，去重后升序；空数组表示没有元数据 */
function normalizeNumberList(value: unknown, label: string): number[] | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (!Array.isArray(value)) {
    throw new DbError(`${label}无效`, 'INVALID_ARGUMENT')
  }
  const result: number[] = []
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isInteger(item) || item <= 0) {
      throw new DbError(`${label}无效`, 'INVALID_ARGUMENT')
    }
    if (!result.includes(item)) {
      result.push(item)
    }
  }
  return result.sort((left, right) => left - right)
}

/** 思考深度档位校验：只接受非空字符串，按原顺序去重 */
function normalizeStringList(value: unknown, label: string): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (!Array.isArray(value)) {
    throw new DbError(`${label}无效`, 'INVALID_ARGUMENT')
  }
  const result: string[] = []
  for (const item of value) {
    const option = typeof item === 'string' ? item.trim() : ''
    if (!option) {
      throw new DbError(`${label}无效`, 'INVALID_ARGUMENT')
    }
    if (!result.includes(option)) {
      result.push(option)
    }
  }
  return result
}

/** 倍率是展示字符串（如 x0.69），去空白即可；空串表示本次不更新 */
function normalizeCredits(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value !== 'string') {
    throw new DbError('消耗倍率无效', 'INVALID_ARGUMENT')
  }
  return value.trim()
}

/** 智能体团队协作开关校验：缺省表示本次不更新 */
function normalizeTeamEnabled(value: unknown): boolean | undefined {
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'boolean') {
    throw new DbError('智能体团队协作开关无效', 'INVALID_ARGUMENT')
  }
  return value
}

/**
 * 校验并清洗表单输入：除 API Key 外均不允许为空。
 * 清洗放在仓储入口，IPC、命令行或测试等任何调用方都得到同一套规则。
 */
function normalizeInput(input: ModelConfigInput): ModelConfigInput {
  if (!input || typeof input !== 'object') {
    throw new DbError('参数无效', 'INVALID_ARGUMENT')
  }
  const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
  const contextWindow = normalizeContextWindow(input.contextWindow)
  const reasoningEffort = normalizeReasoningEffort(input.reasoningEffort)
  const contextWindows = normalizeNumberList(input.contextWindows, '上下文窗口档位')
  const reasoningEfforts = normalizeStringList(input.reasoningEfforts, '思考深度档位')
  const teamEnabled = normalizeTeamEnabled(input.teamEnabled)
  const credits = normalizeCredits(input.credits)
  const normalized: ModelConfigInput = {
    providerName: text(input.providerName),
    baseUrl: text(input.baseUrl),
    displayName: text(input.displayName),
    modelName: text(input.modelName),
    apiKey: text(input.apiKey),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    // 数组缺省表示“本次没有携带元数据”：新建落空值，更新保留库里原值；
    // 显式空数组表示服务商不再提供档位，需要清空元数据
    ...(contextWindows !== undefined ? { contextWindows } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    ...(teamEnabled !== undefined ? { teamEnabled } : {}),
    ...(credits ? { credits } : {})
  }
  if (!normalized.providerName) {
    throw new DbError('供应商名不能为空', 'INVALID_ARGUMENT')
  }
  if (!normalized.baseUrl) {
    throw new DbError('模型地址不能为空', 'INVALID_ARGUMENT')
  }
  if (!normalized.displayName) {
    throw new DbError('模型显示名称不能为空', 'INVALID_ARGUMENT')
  }
  if (!normalized.modelName) {
    throw new DbError('模型名称不能为空', 'INVALID_ARGUMENT')
  }
  return normalized
}

/** 主键必须是正整数 */
function assertId(id: number): void {
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    throw new DbError('参数无效', 'INVALID_ARGUMENT')
  }
}

/** 读取全部模型配置（按创建时间倒序，即 id 倒序） */
export function listModelConfigs(): ModelConfig[] {
  const rows = requireDatabase()
    .prepare(`SELECT ${MODEL_CONFIG_COLUMNS} FROM model_configs ORDER BY id DESC`)
    .all() as ModelConfigRow[]
  return rows.map(toModelConfig)
}

/**
 * 按主键读取模型配置。
 * AI 主进程直接调用它取连接信息，API Key 因此不经过渲染进程。
 * @throws DbError 记录不存在
 */
export function findModelConfigById(id: number): ModelConfig {
  assertId(id)
  const row = requireDatabase()
    .prepare(`SELECT ${MODEL_CONFIG_COLUMNS} FROM model_configs WHERE id = ?`)
    .get(id) as ModelConfigRow | undefined
  if (!row) {
    throw new DbError('模型配置不存在', 'MODEL_CONFIG_NOT_FOUND')
  }
  return toModelConfig(row)
}

/** 新建/导入插入时的参数：窗口与思考深度从该模型自带的档位里挑默认值 */
function insertValues(input: ModelConfigInput): Record<string, unknown> {
  const contextWindows = input.contextWindows ?? []
  const reasoningEfforts = input.reasoningEfforts ?? []
  return {
    providerName: input.providerName,
    baseUrl: input.baseUrl,
    displayName: input.displayName,
    modelName: input.modelName,
    apiKey: input.apiKey,
    contextWindow: pickContextWindow(contextWindowOptions({ contextWindows }), input.contextWindow),
    reasoningEffort: pickReasoningEffort(
      reasoningEffortOptions({ reasoningEfforts }),
      input.reasoningEffort
    ),
    contextWindows: JSON.stringify(contextWindows),
    reasoningEfforts: JSON.stringify(reasoningEfforts),
    teamEnabled: input.teamEnabled === true ? 1 : 0,
    credits: input.credits ?? ''
  }
}

/**
 * 更新参数。
 * - 设置页表单（preferInputCallSettings）：窗口与思考深度以表单提交值为准；
 * - 一键导入（false）：当前档位重置为新档位的第一个，手改动过的值会被本次导入覆盖。
 * 档位列表与倍率缺省时传 null，SQL 里的 COALESCE 会保留库里原值。
 */
function updateValues(
  input: ModelConfigInput,
  existing: ModelConfig,
  preferInputCallSettings: boolean
): Record<string, unknown> {
  const contextWindows =
    input.contextWindows !== undefined ? input.contextWindows : existing.contextWindows
  const reasoningEfforts =
    input.reasoningEfforts !== undefined ? input.reasoningEfforts : existing.reasoningEfforts
  const desiredWindow = preferInputCallSettings
    ? (input.contextWindow ?? existing.contextWindow)
    : input.contextWindow
  const desiredEffort = preferInputCallSettings
    ? (input.reasoningEffort ?? existing.reasoningEffort)
    : input.reasoningEffort
  return {
    providerName: input.providerName,
    baseUrl: input.baseUrl,
    displayName: input.displayName,
    modelName: input.modelName,
    apiKey: input.apiKey,
    contextWindow: pickContextWindow(contextWindowOptions({ contextWindows }), desiredWindow),
    reasoningEffort: pickReasoningEffort(
      reasoningEffortOptions({ reasoningEfforts }),
      desiredEffort
    ),
    contextWindows:
      input.contextWindows !== undefined ? JSON.stringify(input.contextWindows) : null,
    reasoningEfforts:
      input.reasoningEfforts !== undefined ? JSON.stringify(input.reasoningEfforts) : null,
    teamEnabled: input.teamEnabled === undefined ? null : input.teamEnabled ? 1 : 0,
    credits: input.credits ?? null,
    id: existing.id
  }
}

/** 新建模型配置，返回落库后的完整记录 */
export function createModelConfig(input: ModelConfigInput): ModelConfig {
  const data = normalizeInput(input)
  const result = requireDatabase().prepare(INSERT_MODEL_CONFIG_SQL).run(insertValues(data))
  return findModelConfigById(Number(result.lastInsertRowid))
}

/**
 * 批量写入一键导入的模型配置：同一事务内完成。
 * 按「供应商名 + 模型地址 + 模型名称」判断：已存在则覆盖该条配置，否则新增。
 * 重复导入同一批模型不会堆出一模一样的卡片。
 * @param inputs 待导入的配置（已由远程模型列表归一化）
 * @returns 本次新建与覆盖的记录
 * @throws DbError 参数非法或条数超出上限
 */
export function createModelConfigs(inputs: ModelConfigInput[]): ModelImportResult {
  if (!Array.isArray(inputs)) {
    throw new DbError('参数无效', 'INVALID_ARGUMENT')
  }
  if (inputs.length === 0) {
    return { created: [], updated: [] }
  }
  if (inputs.length > MAX_IMPORT_BATCH) {
    throw new DbError(`一次最多导入 ${MAX_IMPORT_BATCH} 个模型`, 'INVALID_ARGUMENT')
  }
  const db = requireDatabase()
  // 手工填写过的地址可能带末尾斜杠，比较时一并去掉
  const findByKey = db.prepare(
    "SELECT id FROM model_configs WHERE provider_name = ? AND RTRIM(base_url, '/') = ? AND model_name = ? LIMIT 1"
  )
  const insert = db.prepare(INSERT_MODEL_CONFIG_SQL)
  const update = db.prepare(UPDATE_MODEL_CONFIG_SQL)
  // 事务内逐条校验：任一条非法就整体回滚，不会留下半批记录
  return db.transaction((items: ModelConfigInput[]): ModelImportResult => {
    const created: ModelConfig[] = []
    const updated: ModelConfig[] = []
    for (const item of items) {
      const data = normalizeInput(item)
      const existing = findByKey.get(
        data.providerName,
        data.baseUrl.replace(/\/+$/, ''),
        data.modelName
      ) as { id: number } | undefined
      if (existing) {
        const current = findModelConfigById(existing.id)
        update.run(updateValues(data, current, false))
        updated.push(findModelConfigById(existing.id))
        continue
      }
      const result = insert.run(insertValues(data))
      created.push(findModelConfigById(Number(result.lastInsertRowid)))
    }
    return { created, updated }
  })(inputs)
}

/** 更新模型配置，返回更新后的完整记录 */
export function updateModelConfig(id: number, input: ModelConfigInput): ModelConfig {
  assertId(id)
  const data = normalizeInput(input)
  const existing = findModelConfigById(id)
  const result = requireDatabase()
    .prepare(UPDATE_MODEL_CONFIG_SQL)
    .run(updateValues(data, existing, true))
  if (result.changes === 0) {
    throw new DbError('模型配置不存在', 'MODEL_CONFIG_NOT_FOUND')
  }
  return findModelConfigById(id)
}

/** 删除模型配置；确认交互属于 IPC 层，这里只做数据操作 */
export function deleteModelConfig(id: number): void {
  assertId(id)
  const result = requireDatabase().prepare('DELETE FROM model_configs WHERE id = ?').run(id)
  if (result.changes === 0) {
    throw new DbError('模型配置不存在', 'MODEL_CONFIG_NOT_FOUND')
  }
}

/** 删除全部模型配置；确认交互同样属于 IPC 层，返回实际删除的条数 */
export function deleteAllModelConfigs(): number {
  return requireDatabase().prepare('DELETE FROM model_configs').run().changes
}
