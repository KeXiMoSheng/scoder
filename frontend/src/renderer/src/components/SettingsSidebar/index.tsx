import {
  Brain,
  BookOpen,
  Bot,
  Download,
  FileText,
  GitBranch,
  Info,
  Palette,
  Plug,
  Settings2,
  Sparkles,
  SquareTerminal
} from 'lucide-react'
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarSeparator
} from '../ui/sidebar'
import type { SettingsSection, SettingsSidebarProps } from './types'

/** 设置分区清单：后续新增分区（如聊天、快捷键）时在此追加即可 */
const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  { id: 'models', label: '模型', icon: Bot },
  { id: 'import', label: '一键导入模型', icon: Download },
  { id: 'ai', label: 'AI 助手', icon: Sparkles },
  { id: 'skills', label: '技能', icon: BookOpen },
  { id: 'memory', label: '记忆', icon: Brain },
  { id: 'mcp', label: 'MCP 服务', icon: Plug },
  { id: 'themes', label: '主题', icon: Palette },
  { id: 'files', label: '文件与编辑器', icon: FileText },
  { id: 'terminal', label: '终端', icon: SquareTerminal },
  { id: 'git', label: 'Git', icon: GitBranch },
  { id: 'about', label: '关于', icon: Info }
]

/** 设置页左侧导航：顶部为页面标题，下方按分区清单渲染菜单 */
export default function SettingsSidebar({
  activeSection,
  onSelectSection
}: SettingsSidebarProps): React.JSX.Element {
  return (
    <Sidebar>
      <SidebarHeader>
        <div className="flex items-center gap-2 px-2 py-1.5">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-md bg-selection">
            <Settings2 className="size-4" />
          </div>
          <span className="truncate text-sm font-semibold">系统配置</span>
        </div>
      </SidebarHeader>
      <SidebarSeparator />
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>配置</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {SETTINGS_SECTIONS.map(({ id, label, icon: Icon }) => (
                <SidebarMenuItem key={id}>
                  <SidebarMenuButton
                    isActive={activeSection === id}
                    tooltip={label}
                    onClick={() => onSelectSection(id)}
                  >
                    <Icon />
                    <span>{label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
    </Sidebar>
  )
}
