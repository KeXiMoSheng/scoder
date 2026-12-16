import { useCallback, useState } from 'react'
import { ArrowLeft, Eye, EyeOff } from 'lucide-react'
import { formatContextWindow } from '@shared/ai/context'
import {
  contextWindowOptions,
  formatContextWindowList,
  formatReasoningEffortList,
  parseContextWindowList,
  parseReasoningEffortList,
  pickContextWindow,
  pickReasoningEffort,
  reasoningEffortOptions
} from '@shared/model-config/options'
import { extractErrorMessage } from '../../lib/errorMessage'
import { Button } from '../ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card'
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel
} from '../ui/field'
import { Input } from '../ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Switch } from '../ui/switch'
import type { ChangeEvent, FormEvent } from 'react'
import type { ModelConfigInput } from '@shared/model-config/types'
import type { ModelConfigFormProps } from './types'

/** 新建/编辑模型的表单：字段与主进程 model_configs 表一一对应 */
export default function ModelConfigForm({
  initial,
  onSubmit,
  onCancel
}: ModelConfigFormProps): React.JSX.Element {
  // 编辑时用该模型已保存的档位；手工新建时回退到通用档位
  const initialContextOptions = contextWindowOptions(initial)
  const initialEffortOptions = reasoningEffortOptions(initial)
  const [form, setForm] = useState<ModelConfigInput>(() => ({
    providerName: initial?.providerName ?? '',
    baseUrl: initial?.baseUrl ?? '',
    displayName: initial?.displayName ?? '',
    modelName: initial?.modelName ?? '',
    apiKey: initial?.apiKey ?? '',
    contextWindow: initial?.contextWindow ?? pickContextWindow(initialContextOptions),
    reasoningEffort: initial?.reasoningEffort ?? pickReasoningEffort(initialEffortOptions),
    // 新建默认关闭，与模型选择器里的调用设置保持同一口径
    teamEnabled: initial?.teamEnabled ?? false
  }))
  // 两组档位输入框：英文逗号分隔，保存时写回 model_configs
  const [contextWindowsText, setContextWindowsText] = useState(() =>
    formatContextWindowList(initialContextOptions)
  )
  const [reasoningEffortsText, setReasoningEffortsText] = useState(() =>
    formatReasoningEffortList(initialEffortOptions)
  )
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // API Key 默认掩码显示，点小眼睛临时切换为明文
  const [apiKeyVisible, setApiKeyVisible] = useState(false)

  // 输入框实时解析：合法时立即刷新下拉，非法时先保留上一次可用档位
  const contextOptions = parseContextWindowList(contextWindowsText) ?? initialContextOptions
  const effortOptions = parseReasoningEffortList(reasoningEffortsText) ?? initialEffortOptions
  const contextWindowValue = pickContextWindow(contextOptions, form.contextWindow)
  const reasoningEffortValue = pickReasoningEffort(effortOptions, form.reasoningEffort)

  const updateField = useCallback(
    (field: 'providerName' | 'baseUrl' | 'displayName' | 'modelName' | 'apiKey') =>
      (event: ChangeEvent<HTMLInputElement>): void => {
        const { value } = event.target
        setForm((prev) => ({ ...prev, [field]: value }))
      },
    []
  )

  // 两个下拉的值都来自模型档位，数字窗口转成 number，思考深度保持字符串
  const updateContextWindow = useCallback((value: string): void => {
    setError(null)
    setForm((prev) => ({ ...prev, contextWindow: Number(value) }))
  }, [])

  const updateReasoningEffort = useCallback((value: string): void => {
    setError(null)
    setForm((prev) => ({ ...prev, reasoningEffort: value }))
  }, [])

  const updateTeamEnabled = useCallback((checked: boolean): void => {
    setError(null)
    setForm((prev) => ({ ...prev, teamEnabled: checked }))
  }, [])

  const updateContextWindowsText = (value: string): void => {
    setContextWindowsText(value)
    setError(null)
    const options = parseContextWindowList(value)
    if (options) {
      setForm((prev) => ({
        ...prev,
        contextWindow: pickContextWindow(options, prev.contextWindow)
      }))
    }
  }

  const updateReasoningEffortsText = (value: string): void => {
    setReasoningEffortsText(value)
    setError(null)
    const options = parseReasoningEffortList(value)
    if (options) {
      setForm((prev) => ({
        ...prev,
        reasoningEffort: pickReasoningEffort(options, prev.reasoningEffort)
      }))
    }
  }

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault()
      if (saving) {
        return
      }
      const contextWindows = parseContextWindowList(contextWindowsText)
      if (!contextWindows) {
        setError('上下文窗口档位格式无效：请用英文逗号分隔，例如 300k,600k,1M')
        return
      }
      const reasoningEfforts = parseReasoningEffortList(reasoningEffortsText)
      if (!reasoningEfforts) {
        setError('思考深度档位格式无效：请用英文逗号分隔，例如 low,high,max')
        return
      }
      setSaving(true)
      setError(null)
      try {
        await onSubmit({
          ...form,
          contextWindow: pickContextWindow(contextWindows, form.contextWindow),
          reasoningEffort: pickReasoningEffort(reasoningEfforts, form.reasoningEffort),
          contextWindows,
          reasoningEfforts
        })
      } catch (reason) {
        setError(extractErrorMessage(reason))
      } finally {
        setSaving(false)
      }
    },
    [contextWindowsText, form, onSubmit, reasoningEffortsText, saving]
  )

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-3">
      <Button type="button" variant="ghost" size="sm" className="-ml-2 w-fit" onClick={onCancel}>
        <ArrowLeft />
        返回模型列表
      </Button>
      <Card className="gap-5 py-5">
        <CardHeader>
          <CardTitle className="text-sm">{initial ? '编辑模型' : '添加模型'}</CardTitle>
          <CardDescription className="text-[12px]">
            配置供应商、连接信息与模型档位，保存后写入本地数据库，仅保存在本机。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit}>
            <FieldGroup className="gap-5">
              <Field>
                <FieldLabel htmlFor="model-provider-name">供应商名</FieldLabel>
                <Input
                  id="model-provider-name"
                  value={form.providerName}
                  onChange={updateField('providerName')}
                  placeholder="例如 OpenAI"
                  autoComplete="off"
                  required
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="model-base-url">模型地址</FieldLabel>
                <Input
                  id="model-base-url"
                  value={form.baseUrl}
                  onChange={updateField('baseUrl')}
                  placeholder="https://api.openai.com/v1"
                  autoComplete="off"
                  required
                />
                <FieldDescription>
                  OpenAI 兼容接口的 base URL，调用时会在其后拼接 /chat/completions。
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="model-display-name">模型显示名称</FieldLabel>
                <Input
                  id="model-display-name"
                  value={form.displayName}
                  onChange={updateField('displayName')}
                  placeholder="例如 GPT-4o"
                  autoComplete="off"
                  required
                />
                <FieldDescription>展示在模型列表与对话界面中的名称。</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="model-name">模型名称</FieldLabel>
                <Input
                  id="model-name"
                  value={form.modelName}
                  onChange={updateField('modelName')}
                  placeholder="例如 gpt-4o"
                  autoComplete="off"
                  required
                />
                <FieldDescription>请求接口时传给 model 参数的值。</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="model-api-key">API Key</FieldLabel>
                <div className="relative">
                  <Input
                    id="model-api-key"
                    type={apiKeyVisible ? 'text' : 'password'}
                    value={form.apiKey}
                    onChange={updateField('apiKey')}
                    placeholder="sk-…"
                    autoComplete="off"
                    className="pr-9"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="absolute top-1/2 right-1 -translate-y-1/2 text-dim hover:text-fg"
                    title={apiKeyVisible ? '隐藏 API Key' : '显示 API Key'}
                    aria-label={apiKeyVisible ? '隐藏 API Key' : '显示 API Key'}
                    aria-pressed={apiKeyVisible}
                    onClick={() => setApiKeyVisible((prev) => !prev)}
                  >
                    {apiKeyVisible ? <EyeOff /> : <Eye />}
                  </Button>
                </div>
                <FieldDescription>
                  仅保存在本机数据库中；本地模型不需要鉴权时可留空。
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="model-context-windows">上下文窗口档位</FieldLabel>
                <Input
                  id="model-context-windows"
                  value={contextWindowsText}
                  onChange={(event) => updateContextWindowsText(event.target.value)}
                  placeholder="300k,600k,1M"
                  autoComplete="off"
                />
                <FieldDescription>
                  英文逗号分隔，支持 k / M 单位；保存后模型选择器只列这些档位。
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="model-context-window">上下文窗口大小</FieldLabel>
                <Select value={String(contextWindowValue)} onValueChange={updateContextWindow}>
                  <SelectTrigger id="model-context-window" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {contextOptions.map((option) => (
                      <SelectItem key={option} value={String(option)}>
                        {formatContextWindow(option)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldDescription>
                  用于对话页的上下文用量统计，不会改变服务商真实的窗口限制。
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="model-reasoning-efforts">思考深度档位</FieldLabel>
                <Input
                  id="model-reasoning-efforts"
                  value={reasoningEffortsText}
                  onChange={(event) => updateReasoningEffortsText(event.target.value)}
                  placeholder="low,high,max"
                  autoComplete="off"
                />
                <FieldDescription>
                  英文逗号分隔；保存后模型选择器只列这些思考深度。
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="model-reasoning-effort">思考深度</FieldLabel>
                <Select value={reasoningEffortValue} onValueChange={updateReasoningEffort}>
                  <SelectTrigger id="model-reasoning-effort" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {effortOptions.map((option) => (
                      <SelectItem key={option} value={option}>
                        {option}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldDescription>
                  作为 reasoning_effort 随 OpenAI 兼容请求发送；不支持的供应商会自动省略该参数。
                </FieldDescription>
              </Field>
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldLabel htmlFor="model-team-enabled">智能体团队协作</FieldLabel>
                  <FieldDescription>
                    开启后模型才能创建并操作子智能体；关闭时不下发 subagent
                    工具，运行期也拒绝委派调用。
                  </FieldDescription>
                </FieldContent>
                <Switch
                  id="model-team-enabled"
                  checked={form.teamEnabled ?? false}
                  onCheckedChange={updateTeamEnabled}
                />
              </Field>
              {error ? <FieldError>{error}</FieldError> : null}
              <Field orientation="horizontal" className="justify-end">
                <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>
                  取消
                </Button>
                <Button type="submit" disabled={saving}>
                  {saving ? '保存中…' : '保存'}
                </Button>
              </Field>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
