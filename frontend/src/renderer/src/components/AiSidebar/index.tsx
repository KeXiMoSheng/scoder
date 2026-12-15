import { useCallback, useState } from 'react'
import { History, Plus } from 'lucide-react'
import AiChatPanel from '../AiChatPanel'
import AiSessionHistory from '../AiSessionHistory'
import AiSessionTabs from '../AiSessionTabs'
import { useConfirm } from '../ConfirmDialog/context'
import MessageDialog from '../MessageDialog'
import PromptDialog from '../PromptDialog'
import { Button } from '../ui/button'
import { cn } from '../../lib/utils'
import type { AiSidebarProps } from './types'

/** 导出会话后的提示：null 表示没有待展示的对话框 */
type ExportNotice =
  | { kind: 'empty'; many: boolean }
  | { kind: 'error'; message: string }
  | { kind: 'exported'; path: string }
  | { kind: 'exportedMany'; dir: string; firstPath: string; count: number; skipped: number }

/** 批量删除后的提示：只在有会话没删掉时出现，全部成功就安静地收起来 */
type DeleteNotice = { kind: 'info' | 'error'; message: string; detail: string }

/**
 * 右侧 AI 边栏：
 * 顶部工具栏（新建会话 / 对话历史）+ 会话标签栏 + 对话区 + 底部输入区。
 * 会话列表由 App 持有，面板隐藏再打开时标签与历史记录保持不丢；
 * 对话区按会话 id 重建，切换标签即重新载入对应会话的磁盘历史。
 */
export default function AiSidebar({
  width,
  sessions,
  cwd,
  attachments,
  onRemoveAttachment,
  onAttachAttachment,
  onAttachmentsSent,
  onOpenFile,
  onOpenChange,
  reviewsVersion
}: AiSidebarProps): React.JSX.Element {
  const {
    sessions: list,
    history,
    activeId,
    activeSession,
    create,
    activate,
    open,
    refreshHistory,
    rename,
    remove,
    removeMany,
    exportSession,
    exportSessions,
    close,
    closeOthers,
    touch
  } = sessions
  const [historyOpen, setHistoryOpen] = useState(false)
  // 导出结果提示：用应用内对话框展示，原生弹窗不跟随应用主题
  const [exportNotice, setExportNotice] = useState<ExportNotice | null>(null)
  // 批量删除的结果提示：只有部分会话没删掉时才展示
  const [deleteNotice, setDeleteNotice] = useState<DeleteNotice | null>(null)
  // 正在重命名的会话 id；null 表示未打开重命名对话框
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const confirm = useConfirm()
  const renamingSession = renamingId
    ? (list.find((session) => session.id === renamingId) ?? null)
    : null

  /** 发出消息后更新会话活动时间（标题不再取消息内容，由模型润色或用户改名决定） */
  const handleUserSend = useCallback((): void => {
    if (activeId) {
      touch(activeId)
    }
  }, [activeId, touch])

  const handleCreate = useCallback((): void => {
    create()
    setHistoryOpen(false)
  }, [create])

  /** 打开历史弹层：每次展开都重新读盘，保证标题与时间是新的 */
  const toggleHistory = useCallback((): void => {
    const next = !historyOpen
    setHistoryOpen(next)
    if (next) {
      refreshHistory()
    }
  }, [historyOpen, refreshHistory])

  /** 点击历史会话：关闭过的标签也能重新打开（open 负责把它加回标签栏） */
  const handleSelectHistory = useCallback(
    (id: string): void => {
      open(id)
      setHistoryOpen(false)
    },
    [open]
  )

  const closeExportNotice = useCallback((): void => setExportNotice(null), [])
  const closeDeleteNotice = useCallback((): void => setDeleteNotice(null), [])

  /**
   * 删除单个历史会话：先经应用内对话框确认，再交给会话状态落盘。
   * 标题取历史列表里的最新值，找不到时退回 id。
   */
  const handleDelete = useCallback(
    (id: string): void => {
      const title = history.find((session) => session.id === id)?.title ?? id
      void (async (): Promise<void> => {
        const choice = await confirm({
          title: '删除会话',
          message: `确定要删除会话「${title}」吗？`,
          detail: '该会话的全部消息将被永久删除，且无法恢复。',
          actions: [
            { label: '取消', value: 'cancel' },
            { label: '删除', value: 'delete', primary: true }
          ]
        })
        if (choice === 'delete') {
          remove(id)
        }
      })()
    },
    [confirm, history, remove]
  )

  /**
   * 导出会话：目录选择由主进程弹出，结果用应用内对话框提示。
   * 用户取消目录选择时不打扰；复制失败在对话框里展示原因。
   */
  const handleExport = useCallback(
    (id: string): void => {
      void exportSession(id)
        .then((result) => {
          if (result.status === 'exported') {
            setExportNotice({ kind: 'exported', path: result.path })
          } else if (result.status === 'empty') {
            setExportNotice({ kind: 'empty', many: false })
          }
        })
        .catch((error: unknown) => {
          setExportNotice({
            kind: 'error',
            message: error instanceof Error ? error.message : String(error)
          })
        })
    },
    [exportSession]
  )

  /**
   * 批量导出选中的会话：主进程只弹一次目录选择框（与单条导出同一套参数），
   * 没有落盘内容的会话被跳过，结果里一并提示数量。
   */
  const handleExportMany = useCallback(
    (ids: string[]): void => {
      void exportSessions(ids)
        .then((result) => {
          if (result.status === 'exported') {
            setExportNotice({
              kind: 'exportedMany',
              dir: result.dir,
              firstPath: result.paths[0] ?? result.dir,
              count: result.paths.length,
              skipped: result.missing.length
            })
          } else if (result.status === 'empty') {
            setExportNotice({ kind: 'empty', many: true })
          }
        })
        .catch((error: unknown) => {
          setExportNotice({
            kind: 'error',
            message: error instanceof Error ? error.message : String(error)
          })
        })
    },
    [exportSessions]
  )

  /**
   * 批量删除选中的历史会话：先经应用内对话框确认（与单条删除一致）。
   * 有会话没删掉（正在执行或写入失败）时用应用内对话框说明原因；
   * 全部删除成功则不再打扰，历史列表里的行已经消失。
   */
  const handleDeleteMany = useCallback(
    async (ids: string[]): Promise<boolean> => {
      const titles = ids.map((id) => history.find((session) => session.id === id)?.title ?? id)
      const choice = await confirm({
        title: '批量删除会话',
        message: `确定要删除选中的 ${ids.length} 个会话吗？`,
        detail:
          `${titles
            .slice(0, 5)
            .map((title) => `「${title}」`)
            .join('、')}${titles.length > 5 ? ' 等' : ''}\n` +
          '这些会话的全部消息将被永久删除，且无法恢复。',
        actions: [
          { label: '取消', value: 'cancel' },
          { label: '删除', value: 'delete', primary: true }
        ]
      })
      if (choice !== 'delete') {
        return false
      }
      try {
        const result = await removeMany(ids)
        if (result === null) {
          return false
        }
        if (result.skipped.length > 0) {
          // 同一原因只说一次：多个会话同时执行时不必重复同一句话
          const reasons = [...new Set(result.skipped.map((item) => item.reason))].join('；')
          setDeleteNotice({
            kind: 'info',
            message:
              result.deleted.length > 0
                ? `已删除 ${result.deleted.length} 个会话`
                : '选中的会话没有删除',
            detail:
              result.deleted.length > 0
                ? `另有 ${result.skipped.length} 个会话未删除（${reasons}），仍保留在列表中。已删除的会话无法恢复。`
                : `${result.skipped.length} 个会话未删除：${reasons}。`
          })
        }
        return result.deleted.length > 0
      } catch (error) {
        setDeleteNotice({
          kind: 'error',
          message: '批量删除会话失败',
          detail: error instanceof Error ? error.message : String(error)
        })
        return false
      }
    },
    [confirm, history, removeMany]
  )

  /** 在系统文件管理器中定位导出文件；失败时就地改为错误提示 */
  const revealExported = useCallback((path: string): void => {
    void window.api.revealEntry(path).catch((error: unknown) => {
      setExportNotice({
        kind: 'error',
        message: error instanceof Error ? error.message : String(error)
      })
    })
  }, [])

  return (
    <aside className="flex shrink-0 flex-col border-l border-line bg-elevated" style={{ width }}>
      {/* 工具栏行：会话页签占满左侧，新建/历史按钮固定在右侧；历史弹层从该行下方展开 */}
      <div className="relative shrink-0 border-b border-line">
        <header className="flex h-9 items-stretch">
          {list.length === 0 ? (
            // 没有会话时页签区让位给面板标题，新建后由页签接管
            <span className="flex min-w-0 flex-1 items-center truncate pl-3 text-[12px] font-medium text-dim">
              AI 助手
            </span>
          ) : (
            <AiSessionTabs
              sessions={list}
              activeId={activeId}
              onActivate={activate}
              onClose={close}
              onCloseOthers={closeOthers}
              onRename={setRenamingId}
            />
          )}
          <div className="flex shrink-0 items-center gap-0.5 px-1.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-dim hover:text-fg"
              title={cwd === null ? '先打开一个项目' : '新建会话'}
              aria-label="新建会话"
              disabled={cwd === null}
              onClick={handleCreate}
            >
              <Plus className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className={cn('text-dim hover:text-fg', historyOpen && 'bg-hover text-fg')}
              title="对话历史"
              aria-label="对话历史"
              aria-expanded={historyOpen}
              onClick={toggleHistory}
            >
              <History className="size-3.5" />
            </Button>
          </div>
        </header>
        {historyOpen ? (
          <AiSessionHistory
            sessions={history}
            activeId={activeId}
            onSelect={handleSelectHistory}
            onDelete={handleDelete}
            onDeleteMany={handleDeleteMany}
            onExport={handleExport}
            onExportMany={handleExportMany}
            onClose={() => setHistoryOpen(false)}
          />
        ) : null}
      </div>
      <AiChatPanel
        key={activeSession?.id ?? 'no-session'}
        sessionId={activeSession?.id ?? null}
        cwd={cwd}
        disabled={activeSession === null}
        emptyHint={
          cwd === null
            ? '请先打开一个项目；AI 会话与项目绑定'
            : activeSession
              ? '输入消息开始对话；回复与代码块会按当前主题渲染'
              : '点击顶部「+」新建会话开始对话'
        }
        onUserSend={handleUserSend}
        onCreateSession={handleCreate}
        attachments={attachments}
        onRemoveAttachment={onRemoveAttachment}
        onAttachAttachment={onAttachAttachment}
        onAttachmentsSent={onAttachmentsSent}
        onOpenFile={onOpenFile}
        onOpenChange={onOpenChange}
        reviewsVersion={reviewsVersion}
      />
      {renamingSession ? (
        <PromptDialog
          title="重命名会话"
          placeholder="会话名称"
          confirmLabel="保存"
          defaultValue={renamingSession.title}
          onConfirm={(title) => {
            rename(renamingSession.id, title)
            setRenamingId(null)
          }}
          onCancel={() => setRenamingId(null)}
        />
      ) : null}
      {deleteNotice ? (
        <MessageDialog
          title="删除会话"
          tone={deleteNotice.kind === 'error' ? 'error' : 'info'}
          message={deleteNotice.message}
          detail={deleteNotice.detail}
          actions={[{ label: '好', primary: true, onClick: closeDeleteNotice }]}
          onClose={closeDeleteNotice}
        />
      ) : null}
      {exportNotice ? (
        <MessageDialog
          title="导出会话"
          tone={exportNotice.kind === 'error' ? 'error' : 'info'}
          message={
            exportNotice.kind === 'exported'
              ? '会话文件已导出'
              : exportNotice.kind === 'exportedMany'
                ? `已导出 ${exportNotice.count} 个会话文件`
                : exportNotice.kind === 'empty'
                  ? exportNotice.many
                    ? '选中的会话还没有可导出的内容'
                    : '该会话还没有可导出的内容'
                  : '导出会话失败'
          }
          detail={
            exportNotice.kind === 'exported'
              ? exportNotice.path
              : exportNotice.kind === 'exportedMany'
                ? exportNotice.skipped > 0
                  ? `${exportNotice.dir}；${exportNotice.skipped} 个会话没有内容，已跳过`
                  : exportNotice.dir
                : exportNotice.kind === 'empty'
                  ? exportNotice.many
                    ? '发送第一条消息后，会话才会写入磁盘日志；所选会话都还没有内容。'
                    : '发送第一条消息后，会话才会写入磁盘日志。'
                  : exportNotice.message
          }
          actions={
            exportNotice.kind === 'exported' || exportNotice.kind === 'exportedMany'
              ? [
                  { label: '完成', primary: true, onClick: closeExportNotice },
                  {
                    label: '打开所在文件夹',
                    onClick: () => {
                      revealExported(
                        exportNotice.kind === 'exported'
                          ? exportNotice.path
                          : exportNotice.firstPath
                      )
                      closeExportNotice()
                    }
                  }
                ]
              : [{ label: '好', primary: true, onClick: closeExportNotice }]
          }
          onClose={closeExportNotice}
        />
      ) : null}
    </aside>
  )
}
