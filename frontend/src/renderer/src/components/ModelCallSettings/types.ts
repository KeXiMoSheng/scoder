/** 调用设置（上下文窗口、思考深度与智能体团队协作）的对外类型定义 */
import type {
  ModelConfig,
  ModelContextWindow,
  ModelReasoningEffort
} from '@shared/model-config/types'

/** 一次保存提交的调用参数 */
export interface ModelCallSettingsValue {
  contextWindow: ModelContextWindow
  reasoningEffort: ModelReasoningEffort
  /** 是否开启智能体团队协作：只有开启时模型才能创建并操作子智能体 */
  teamEnabled: boolean
}

/** 两组单选项的表单：作用于单个模型 */
export interface CallSettingsFieldsProps {
  model: ModelConfig
  onSave: (id: number, settings: ModelCallSettingsValue) => Promise<void>
}
