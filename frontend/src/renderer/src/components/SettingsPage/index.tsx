import { useCallback, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import AboutSettings from '../AboutSettings'
import AiSettings from '../AiSettings'
import FileSettings from '../FileSettings'
import GitSettings from '../GitSettings'
import McpSettings from '../McpSettings'
import MemorySettings from '../MemorySettings'
import ModelImport from '../ModelImport'
import ModelSettings from '../ModelSettings'
import SettingsSidebar from '../SettingsSidebar'
import SkillsSettings from '../SkillsSettings'
import TerminalSettings from '../TerminalSettings'
import ThemeSettings from '../ThemeSettings'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator
} from '../ui/breadcrumb'
import { Button } from '../ui/button'
import { Separator } from '../ui/separator'
import { SidebarInset, SidebarProvider, SidebarTrigger } from '../ui/sidebar'
import type { SettingsPageProps } from './types'
import type { SettingsSectionId } from '../SettingsSidebar/types'

/** 面包屑中展示的分区名：与 SettingsSidebar 的菜单文案保持一致 */
const SECTION_LABELS: Record<SettingsSectionId, string> = {
  models: '模型',
  import: '一键导入模型',
  ai: 'AI 助手',
  skills: '技能',
  memory: '记忆',
  mcp: 'MCP 服务',
  themes: '主题',
  files: '文件与编辑器',
  terminal: '终端',
  git: 'Git',
  about: '关于'
}

/** 系统配置页：左侧分区导航 + 右侧设置内容，嵌入在标题栏下方的工作区位置 */
export default function SettingsPage({
  onClose,
  initialSection,
  projectPath
}: SettingsPageProps): React.JSX.Element {
  const [section, setSection] = useState<SettingsSectionId>(initialSection ?? 'models')

  // 模型列表与导入页互相跳转：列表页的「导入模型」与导入成功后的「查看模型列表」
  const openImport = useCallback((): void => setSection('import'), [])
  const openModels = useCallback((): void => setSection('models'), [])

  return (
    <SidebarProvider className="relative min-h-0 flex-1">
      <SettingsSidebar activeSection={section} onSelectSection={setSection} />
      <SidebarInset className="min-h-0">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line px-4">
          <SidebarTrigger className="-ml-1" />
          <Separator orientation="vertical" className="mr-2 data-[orientation=vertical]:h-4" />
          <Breadcrumb>
            <BreadcrumbList>
              <BreadcrumbItem className="hidden md:block">系统配置</BreadcrumbItem>
              <BreadcrumbSeparator className="hidden md:block" />
              <BreadcrumbItem>
                <BreadcrumbPage>{SECTION_LABELS[section]}</BreadcrumbPage>
              </BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>
          <Button type="button" variant="ghost" size="sm" className="ml-auto" onClick={onClose}>
            <ArrowLeft />
            返回工作区
          </Button>
        </header>
        {/* relative 不可省略：Radix Select 会在表单内放一个绝对定位的隐藏原生 select，
            滚动容器未定位时它的包含块会上移到 SidebarInset，逃出滚动区把整个应用撑高 */}
        <div className="relative min-h-0 flex-1 overflow-y-auto p-6">
          {section === 'models' ? <ModelSettings onOpenImport={openImport} /> : null}
          {section === 'import' ? <ModelImport onOpenModels={openModels} /> : null}
          {section === 'ai' ? <AiSettings /> : null}
          {section === 'skills' ? <SkillsSettings projectPath={projectPath} /> : null}
          {section === 'memory' ? <MemorySettings projectPath={projectPath} /> : null}
          {section === 'mcp' ? <McpSettings /> : null}
          {section === 'themes' ? <ThemeSettings /> : null}
          {section === 'files' ? <FileSettings /> : null}
          {section === 'terminal' ? <TerminalSettings /> : null}
          {section === 'git' ? <GitSettings /> : null}
          {section === 'about' ? <AboutSettings /> : null}
        </div>
      </SidebarInset>
    </SidebarProvider>
  )
}
