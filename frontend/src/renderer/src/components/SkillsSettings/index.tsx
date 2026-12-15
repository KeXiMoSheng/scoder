import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Info, RefreshCw, Trash2, Upload } from 'lucide-react'
import type { SkillImportResult, SkillInstallTarget, SkillView } from '@shared/skills/types'
import { extractErrorMessage } from '../../lib/errorMessage'
import { previewSkillDescription } from '../../lib/skillPreview'
import { Button } from '../ui/button'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '../ui/card'
import { Skeleton } from '../ui/skeleton'
import { Switch } from '../ui/switch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip'
import MessageDialog from '../MessageDialog'
import type { SkillBusyName, SkillsSettingsProps, SkillTab } from './types'

/**
 * 技能设置分区：按来源分标签（全部 / 用户级 / 项目级）列出磁盘上发现的技能，
 * 逐条启用/停用、删除，也可以直接导入技能包。
 *
 * 与 MCP 设置页同一套形状：首屏用 invoke 拿全量列表，之后每次切换、导入或删除都由
 * 主进程返回新的完整列表（技能数量少，不值得为增量同步再引入推送通道）。
 * 启用偏好只在主进程落库，AI 每轮开头现读，所以改动从下一条消息开始生效；
 * 删除是不可恢复操作，走应用内确认框（与「记忆」的清空确认同一套）。
 */
export default function SkillsSettings({ projectPath }: SkillsSettingsProps): React.JSX.Element {
  const [views, setViews] = useState<SkillView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<SkillBusyName>(null)
  // 导入是「选文件 + 选位置 + 解压」三步，期间禁用按钮并保留上一句结果
  const [importing, setImporting] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [tab, setTab] = useState<SkillTab>('all')
  /** 等待确认删除的那一条：确认框里把真实路径写清楚 */
  const [pendingDelete, setPendingDelete] = useState<SkillView | null>(null)
  // 重新扫描只刷新列表数据：面板骨架屏留给首屏与切换项目，扫描时不整块替换
  const [scanning, setScanning] = useState(false)
  // 导入先问装到哪一级：与截图一致的下拉菜单，选完再弹系统的选文件框
  const [importMenuOpen, setImportMenuOpen] = useState(false)
  const importMenuRef = useRef<HTMLDivElement | null>(null)

  // 没有工作区时项目标签页不可用，统一回落到「全部」
  const activeTab: SkillTab = tab === 'project' && projectPath === null ? 'all' : tab
  const projectName = basenameOf(projectPath)
  /** 当前标签页里的列表：全部按名字混排，来源标签只留对应来源 */
  const visibleViews = views.filter((view) => activeTab === 'all' || view.source === activeTab)
  const counts = {
    all: views.length,
    user: views.filter((view) => view.source === 'user').length,
    project: views.filter((view) => view.source === 'project').length
  }

  // 首屏与切换项目：在异步回调里更新状态，避免 effect 内同步触发级联渲染
  useEffect(() => {
    let active = true
    window.api
      .listSkills(projectPath)
      .then((list) => {
        if (active) {
          setViews(list)
        }
      })
      .catch((reason) => {
        if (active) {
          setError(extractErrorMessage(reason))
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false)
        }
      })
    return () => {
      active = false
    }
  }, [projectPath])

  // 导入菜单：点面板以外的地方收起（pointerdown 比 click 早，不会漏掉拖拽选择）
  useEffect(() => {
    if (!importMenuOpen) {
      return
    }
    const closeOnOutside = (event: PointerEvent): void => {
      if (importMenuRef.current?.contains(event.target as Node) !== true) {
        setImportMenuOpen(false)
      }
    }
    document.addEventListener('pointerdown', closeOnOutside)
    return () => document.removeEventListener('pointerdown', closeOnOutside)
  }, [importMenuOpen])

  /** 重新扫描磁盘：新增、删除、改名后不用重启应用 */
  const rescan = useCallback(async (): Promise<void> => {
    setScanning(true)
    setError(null)
    setNotice(null)
    try {
      setViews(await window.api.listSkills(projectPath))
    } catch (reason) {
      setError(extractErrorMessage(reason))
    } finally {
      setScanning(false)
    }
  }, [projectPath])

  /** 切换一条技能：主进程落库后返回新列表，失败时保留原列表并展示原因 */
  const toggle = useCallback(
    async (view: SkillView, enabled: boolean): Promise<void> => {
      setBusy(view.name)
      setError(null)
      setNotice(null)
      try {
        setViews(await window.api.setSkillEnabled(projectPath, view.name, enabled))
      } catch (reason) {
        setError(extractErrorMessage(reason))
      } finally {
        setBusy(null)
      }
    },
    [projectPath]
  )

  /** 删除一条技能：确认框点「删除」后才真正删磁盘文件 */
  const removeSkill = useCallback(
    async (view: SkillView): Promise<void> => {
      setBusy(view.name)
      setError(null)
      setNotice(null)
      try {
        setViews(await window.api.deleteSkill(projectPath, view.name, view.source))
        setNotice(`已删除${view.source === 'project' ? '项目级' : '用户级'}技能：${view.name}`)
      } catch (reason) {
        setError(extractErrorMessage(reason))
      } finally {
        setBusy(null)
      }
    },
    [projectPath]
  )

  /** 导入技能包：主进程负责选文件与解压，这里只接结果 */
  const importArchive = useCallback(
    async (target: SkillInstallTarget): Promise<void> => {
      setImporting(true)
      setError(null)
      setNotice(null)
      try {
        const result = await window.api.importSkills(projectPath, target)
        if (result.canceled) {
          return
        }
        setViews(result.skills)
        setNotice(describeImport(result))
      } catch (reason) {
        setError(extractErrorMessage(reason))
      } finally {
        setImporting(false)
      }
    },
    [projectPath]
  )

  /** 下拉菜单里选完安装位置：先收起菜单，再走系统的选文件框 */
  const chooseImportTarget = useCallback(
    (target: SkillInstallTarget): void => {
      setImportMenuOpen(false)
      void importArchive(target)
    },
    [importArchive]
  )

  if (loading) {
    return (
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6">
        <Skeleton className="h-16 rounded-xl" />
        <Skeleton className="h-80 rounded-xl" />
      </div>
    )
  }

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-6">
      <div>
        <h1 className="text-lg font-semibold text-fg">技能</h1>
        <p className="mt-1 leading-[1.6] text-dim">
          技能是写在 SKILL.md 里的一组任务指令：系统提示只列名字与摘要，模型命中后才加载正文，
          也可以在输入框敲 <code className="text-fg">/</code> 直接点名一个技能。
          停用后它不会出现在提示里，也加载不到；改动从下一条消息开始生效。
        </p>
      </div>

      {error !== null ? (
        <div className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 leading-[1.6] text-danger">
          {error}
        </div>
      ) : null}
      {notice === null ? null : (
        <div className="rounded-md border border-line bg-elevated px-3 py-2 leading-[1.6] text-dim">
          {notice}
        </div>
      )}

      {/* 来源标签：与「记忆」的作用域标签同一套视觉，选中项带下划线 */}
      <div className="flex items-end gap-4 border-b border-line">
        <TabButton active={activeTab === 'all'} onClick={() => setTab('all')}>
          全部
        </TabButton>
        <TabButton active={activeTab === 'user'} onClick={() => setTab('user')}>
          用户级
        </TabButton>
        {projectPath === null ? null : (
          <TabButton active={activeTab === 'project'} onClick={() => setTab('project')}>
            项目级
          </TabButton>
        )}
      </div>

      {/* 项目名放在标签下面：项目级技能都属于当前工作区，一眼能确认列的是哪个项目 */}
      <p className="-mt-3 text-[12px] leading-[1.6] text-dim">
        {projectPath === null ? (
          '当前没有打开项目：只显示用户级技能'
        ) : (
          <>
            当前项目：<span className="text-fg">{projectName}</span>
            <span className="ml-1 break-all">{projectPath}</span>
          </>
        )}
      </p>

      {/* 外层不要边框：列表本身每行自带边框，再套一圈会显得重复（与记忆列表同款观感） */}
      <Card className="gap-3 border-0 bg-transparent py-0 shadow-none">
        {/* 去掉卡片自带的左右内边距：列表与标签页、项目行左对齐，不再多出那一条间隙 */}
        <CardHeader className="px-0">
          <CardTitle className="flex items-center gap-1.5 text-sm">
            技能列表
            {/* 目录约定收进一个 i 图标：默认不占版面，悬停/聚焦时给出完整说明 */}
            <TooltipProvider delayDuration={100}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="技能目录说明"
                    className="inline-flex items-center justify-center border-none bg-transparent p-0 text-dim transition-colors hover:text-fg"
                  >
                    <Info className="size-3.5" />
                  </button>
                </TooltipTrigger>
                <TooltipContent
                  // 挂在图标右下方：左边缘对齐图标，向下展开，与设置区的其它提示一致
                  side="bottom"
                  align="start"
                  sideOffset={6}
                  className="max-w-[320px] text-[12px] whitespace-normal leading-[1.6]"
                >
                  项目技能放在工作区的 .scoder/skills/（名字/SKILL.md 或扁平 名字.md），
                  用户级技能放在 ~/.scoder/skills/；同名时以项目内那份为准。
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </CardTitle>
          <CardAction className="flex items-center gap-2">
            {/* 导入先选装到哪一级（应用内下拉菜单），选完再弹系统的选文件框 */}
            <div className="relative" ref={importMenuRef}>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={importing || busy !== null || scanning}
                aria-haspopup="menu"
                aria-expanded={importMenuOpen}
                onClick={() => setImportMenuOpen((prev) => !prev)}
              >
                <Upload />
                {importing ? '导入中…' : '导入'}
              </Button>
              {importMenuOpen ? (
                <div
                  role="menu"
                  aria-label="导入技能包"
                  className="absolute top-full right-0 z-30 mt-1 w-56 overflow-hidden rounded-md border border-line bg-elevated shadow-lg"
                >
                  {projectPath === null ? null : (
                    <MenuItem onClick={() => chooseImportTarget('project')}>项目级技能</MenuItem>
                  )}
                  <MenuItem onClick={() => chooseImportTarget('user')}>用户级技能</MenuItem>
                  <p className="m-0 flex items-start gap-1.5 border-t border-line px-3 py-2 text-[11px] leading-[1.6] text-dim">
                    <Info className="mt-0.5 size-3.5 shrink-0" />
                    选择包含 Skills 的 .zip 压缩包
                  </p>
                </div>
              ) : null}
            </div>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={importing || busy !== null || scanning}
              onClick={() => void rescan()}
            >
              <RefreshCw className={scanning ? 'animate-spin' : undefined} />
              {scanning ? '扫描中…' : '重新扫描'}
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent
          className={`flex flex-col gap-2 px-0 transition-opacity ${
            scanning ? 'opacity-60' : 'opacity-100'
          }`}
        >
          <p className="text-[11px] text-dim">
            {tabLabel(activeTab)}共 {visibleViews.length} 个
            {activeTab === 'all' && views.length > 0
              ? `（用户级 ${counts.user} · 项目级 ${counts.project}）`
              : ''}
          </p>
          {visibleViews.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-line px-6 py-10 text-center">
              <p className="text-fg">{emptyTitle(activeTab)}</p>
              <p className="max-w-md text-[12px] leading-[1.6] text-dim">
                {emptyHint(activeTab, projectPath !== null)}
              </p>
            </div>
          ) : (
            visibleViews.map((view) => (
              <SkillRow
                key={`${view.source}:${view.name}`}
                view={view}
                busy={busy === view.name}
                disabled={busy !== null || importing || scanning}
                onToggle={(enabled) => void toggle(view, enabled)}
                onDelete={() => setPendingDelete(view)}
              />
            ))
          )}
        </CardContent>
      </Card>

      {pendingDelete === null ? null : (
        <MessageDialog
          title="删除技能"
          message={`将删除${pendingDelete.source === 'project' ? '项目级' : '用户级'}技能「${pendingDelete.name}」的全部文件，删除后无法恢复。`}
          detail={pendingDelete.path}
          actions={[
            { label: '取消', onClick: () => setPendingDelete(null) },
            {
              label: '删除',
              primary: true,
              onClick: () => {
                const target = pendingDelete
                setPendingDelete(null)
                void removeSkill(target)
              }
            }
          ]}
          onClose={() => setPendingDelete(null)}
        />
      )}
    </div>
  )
}

/** 单条技能：名字 + 来源 + 摘要 + 指令文件路径，右侧是删除与启用开关 */
function SkillRow({
  view,
  busy,
  disabled,
  onToggle,
  onDelete
}: {
  view: SkillView
  busy: boolean
  disabled: boolean
  onToggle: (enabled: boolean) => void
  onDelete: () => void
}): React.JSX.Element {
  // 被项目内同名技能压住的用户级条目：列出来但标清楚，避免误以为它会被加载
  const dimmed = view.enabled === false || view.shadowed === true
  return (
    <div className="flex items-start gap-3 rounded-lg border border-line px-3 py-2">
      <div className={`min-w-0 flex-1 ${dimmed ? 'opacity-60' : ''}`}>
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-[12px] text-fg" title={view.name}>
            {view.name}
          </span>
          <span className="shrink-0 rounded border border-line px-1 text-[10px] leading-4 text-dim">
            {view.source === 'project' ? '项目' : '用户'}
          </span>
          {view.enabled ? null : <span className="shrink-0 text-[11px] text-dim">已停用</span>}
          {view.shadowed === true ? (
            <span
              className="shrink-0 text-[11px] text-dim"
              title="同名项目技能优先，这条不会进系统提示"
            >
              被同名项目技能覆盖
            </span>
          ) : null}
        </div>
        {/* 摘要只给 30 个字的预览：列表要能一眼扫完，全文悬停可见 */}
        <p className="mt-1 text-[12px] leading-[1.6] text-dim" title={view.description}>
          {previewSkillDescription(view.description)}
        </p>
        <p className="mt-1 truncate font-mono text-[11px] text-dim" title={view.path}>
          {view.path}
        </p>
      </div>
      {/* 删除是不可恢复操作：先开确认框，确认后才调主进程删文件 */}
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="mt-1 shrink-0"
        aria-label={`删除技能 ${view.name}`}
        title={busy ? '处理中…' : '删除'}
        disabled={disabled}
        onClick={onDelete}
      >
        <Trash2 />
      </Button>
      <Switch
        className="mt-1"
        checked={view.enabled}
        // 被覆盖的条目不能单独启停：启用状态按名字存，改了会同时影响项目内那份
        disabled={disabled || view.shadowed === true}
        aria-label={`${view.enabled ? '停用' : '启用'}技能 ${view.name}`}
        title={
          view.shadowed === true
            ? '被同名项目技能覆盖，启用状态与项目内那份共用'
            : busy
              ? '保存中…'
              : view.enabled
                ? '停用'
                : '启用'
        }
        onCheckedChange={onToggle}
      />
    </div>
  )
}

/** 来源标签页：选中项带下划线，与列表的分隔线对齐（与「记忆」同一套） */
function TabButton({
  active,
  onClick,
  children
}: {
  active: boolean
  onClick: () => void
  children: ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        active
          ? '-mb-px border-b-2 border-link pb-2 text-sm font-medium text-fg'
          : '-mb-px border-b-2 border-transparent pb-2 text-sm text-dim transition-colors hover:text-fg'
      }
    >
      {children}
    </button>
  )
}

/** 导入下拉菜单里的一项：整行可点，悬停出底色 */
function MenuItem({
  onClick,
  children
}: {
  onClick: () => void
  children: ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="menuitem"
      className="flex w-full cursor-pointer items-center border-none bg-transparent px-3 py-2 text-left text-[13px] text-fg transition-colors hover:bg-hover"
      onClick={onClick}
    >
      {children}
    </button>
  )
}

/** 标签页名：用于「共 N 个」这类句子 */
function tabLabel(tab: SkillTab): string {
  if (tab === 'user') return '用户级'
  if (tab === 'project') return '项目级'
  return '全部'
}

/** 空列表标题：按标签页说清楚「哪一种」为空 */
function emptyTitle(tab: SkillTab): string {
  if (tab === 'user') return '还没有用户级技能'
  if (tab === 'project') return '当前项目还没有技能'
  return '还没有发现技能'
}

/** 空列表提示：按标签页给出对应的放置位置 */
function emptyHint(tab: SkillTab, hasProject: boolean): string {
  if (tab === 'user') {
    return '点「导入」装到用户级，或把技能放进 ~/.scoder/skills/（名字/SKILL.md 或扁平 名字.md），再点「重新扫描」。'
  }
  if (tab === 'project') {
    return hasProject
      ? '点「导入」装到项目级，或把技能放进工作区的 .scoder/skills/（名字/SKILL.md 或扁平 名字.md），再点「重新扫描」。'
      : '当前没有打开项目。'
  }
  return '点「导入」选一个 .zip（里面的每个技能目录各带一份 SKILL.md），或把技能放进 .scoder/skills/ 或 ~/.scoder/skills/，再点「重新扫描」。'
}

/**
 * 导入结果 → 一句人能直接读懂的说明：装到哪个技能根、装了哪些、覆盖了哪些。
 * @param result 主进程返回的导入结果（已排除取消）
 */
function describeImport(result: SkillImportResult): string {
  const target = result.target === 'project' ? '项目技能' : '用户级技能'
  const names = [...result.imported, ...result.replaced]
  if (names.length === 0) {
    return `已导入到${target}目录，但没有发现新的技能`
  }
  const replaced = result.replaced.length === 0 ? '' : `（覆盖同名：${result.replaced.join('、')}）`
  return `已导入到${target}：${names.join('、')}${replaced}`
}

/** 从工作区绝对路径取项目名：标签与提示里展示，取不到时回落到整条路径 */
function basenameOf(projectPath: string | null): string | null {
  if (projectPath === null) {
    return null
  }
  const parts = projectPath.split(/[\\/]/).filter((part) => part.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : projectPath
}
