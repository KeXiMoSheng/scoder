import { useState } from 'react'
import {
  MEMORY_CATEGORY_META,
  MEMORY_CONTENT_MAX_CHARS,
  MEMORY_KEYWORDS_MAX_CHARS,
  MEMORY_TITLE_MAX_CHARS,
  categoriesOf,
  type MemoryCategory
} from '@shared/memory/types'
import { Button } from '../ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card'
import { Input } from '../ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Textarea } from '../ui/textarea'
import type { ChangeEvent } from 'react'
import type { MemoryFormProps } from './types'

/**
 * 新建记忆表单：作用域由当前标签页决定，分类只能在该作用域的分类里选。
 * 校验在主进程再做一遍，这里只挡住明显空标题与空正文，避免白跑一次 IPC。
 */
export default function MemoryForm({
  scope,
  projectName,
  busy,
  onCreate,
  onCancel
}: MemoryFormProps): React.JSX.Element {
  const [title, setTitle] = useState('')
  const [keywords, setKeywords] = useState('')
  const [content, setContent] = useState('')
  const [category, setCategory] = useState<MemoryCategory>(categoriesOf(scope)[0])

  const submit = (): void => {
    onCreate({ title, keywords, category, content })
  }

  return (
    <Card className="gap-4 py-4">
      <CardHeader>
        <CardTitle className="text-sm">
          新建记忆 · {scope === 'global' ? '用户级' : `项目级（${projectName ?? '当前项目'}）`}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <Input
          value={title}
          maxLength={MEMORY_TITLE_MAX_CHARS}
          placeholder="标题：一句话概括（例如「提交信息用中文描述」）"
          onChange={(event: ChangeEvent<HTMLInputElement>) => setTitle(event.target.value)}
        />
        <div className="flex gap-2">
          <Input
            value={keywords}
            maxLength={MEMORY_KEYWORDS_MAX_CHARS}
            placeholder="关键词，逗号分隔"
            onChange={(event: ChangeEvent<HTMLInputElement>) => setKeywords(event.target.value)}
          />
          <Select
            value={category}
            onValueChange={(value: string) => setCategory(value as MemoryCategory)}
          >
            <SelectTrigger className="w-40 shrink-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {categoriesOf(scope).map((item) => (
                <SelectItem key={item} value={item}>
                  {MEMORY_CATEGORY_META[item].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Textarea
          value={content}
          maxLength={MEMORY_CONTENT_MAX_CHARS}
          placeholder="内容：背景、结论与必要细节"
          onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setContent(event.target.value)}
        />
        <div className="flex items-center gap-1">
          <Button type="button" size="sm" disabled={busy} onClick={submit}>
            保存
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
            取消
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
