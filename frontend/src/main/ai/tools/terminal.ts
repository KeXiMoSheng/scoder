/**
 * 常驻终端工具：AI 在底部命令行面板里的同一个 shell 中执行命令。
 *
 * 与 bash 工具的分工：
 * - bash 每次都是新 shell，命令结束（或超时）就整棵进程树被杀掉，适合构建、测试、git 等短命令；
 * - 这里的终端一直活着，cd、环境变量和启动的进程都会保留，适合 dev server、
 *   watch、REPL 这类要持续运行或需要连续交互的任务，等待命令结束本身不设超时。
 *
 * 终端会话显示在用户点击右上角终端按钮打开的命令行面板里，用户能看见、也能直接接管。
 */

import { relative } from 'path'
import { terminalService } from '../../terminal/service'
import type { ToolDefinition } from './registry'
import { optionalInteger, optionalString, requireString } from './registry'

/** 命令执行器随系统而变：Windows 是 PowerShell，其余通常是 bash / zsh */
const IS_WINDOWS = process.platform === 'win32'
/** 终端里实际运行的 shell 名称，用于工具说明 */
const SHELL_NAME = IS_WINDOWS ? 'PowerShell' : 'bash'
/** 单次读取最多等待的毫秒数：再长就该让用户先看到进展 */
const MAX_READ_WAIT_MS = 60_000
/** 新建 AI 终端的默认尺寸：与面板默认布局接近，重排前也能正常换行 */
const DEFAULT_COLS = 100
const DEFAULT_ROWS = 30

/**
 * 读取可选的 terminal_id。
 * 模型偶尔会传字符串或 0，这里统一拒绝，避免静默用到别的终端。
 */
function optionalTerminalId(args: Record<string, unknown>): number | undefined {
  const value = args.terminal_id
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value
  }
  throw new Error('参数 terminal_id 必须是正整数')
}

/** 把绝对路径显示成相对工作区的路径，与其它工具一致 */
function displayCwd(cwd: string, root: string): string {
  const rel = relative(root, cwd)
  return rel.length === 0 ? '.' : rel
}

/** 行式摘要只放一行：命令可能带换行 */
function firstLine(text: string): string {
  const line = text.split('\n', 1)[0].trim()
  return line.length > 0 ? line : '终端命令'
}

/** 补足默认终端：显式 id 优先，否则复用当前工作区最近使用的 AI 终端 */
async function resolveTerminalId(
  args: Record<string, unknown>,
  ctx: { cwd: string; sessionId: string },
  createIfMissing: boolean
): Promise<{ id: number; created: boolean }> {
  const requested = optionalTerminalId(args)
  if (requested !== undefined) {
    if (!terminalService.info(requested)) {
      throw new Error(`终端 #${requested} 不存在或已关闭（可用 terminal_list 查看现有终端）`)
    }
    return { id: requested, created: false }
  }
  const latest = terminalService.latestAiTerminal(ctx.cwd, ctx.sessionId)
  if (latest) {
    return { id: latest.id, created: false }
  }
  if (!createIfMissing) {
    throw new Error('当前没有可用的常驻终端：先用 terminal_open 打开一个')
  }
  const created = await terminalService.create({
    cwd: ctx.cwd,
    owner: 'ai',
    chatId: ctx.sessionId,
    cols: DEFAULT_COLS,
    rows: DEFAULT_ROWS
  })
  return { id: created.id, created: true }
}

/** 终端归属校验：写入类操作只能发生在 AI 自己打开的终端里 */
function requireAiTerminal(id: number): void {
  const info = terminalService.info(id)
  if (!info) {
    throw new Error(`终端 #${id} 不存在或已关闭`)
  }
  if (info.owner !== 'ai') {
    throw new Error(`终端 #${id} 是用户打开的，AI 不能直接操作它（可读取输出）`)
  }
}

/** 打开一个常驻终端 */
function createOpenTool(): ToolDefinition {
  return {
    name: 'terminal_open',
    description:
      '打开一个常驻终端（页签名 scoder agent，显示在底部命令行面板，用户可以看见并接管），返回 terminal_id。' +
      `终端里的 shell（${SHELL_NAME}）会一直运行：cd、环境变量与启动的进程都会保留。` +
      '需要长期运行的服务（dev server、watch）、REPL，或要连续执行多条命令时先用它；' +
      '一次性的短命令仍用 bash。',
    parameters: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: '终端的工作目录，默认工作区根；必须位于工作区内。'
        }
      },
      additionalProperties: false
    },
    async execute(args, ctx) {
      const cwdInput = optionalString(args, 'cwd')
      let cwd = ctx.cwd
      if (cwdInput !== undefined) {
        const target = await ctx.fs.resolve(cwdInput, ctx.cwd)
        const stat = await ctx.fs.stat(target)
        if (!stat || stat.type !== 'directory') {
          throw new Error(`不是目录：${cwdInput}`)
        }
        cwd = target.key
      }
      const created = await terminalService.create({
        cwd,
        owner: 'ai',
        chatId: ctx.sessionId,
        cols: DEFAULT_COLS,
        rows: DEFAULT_ROWS
      })
      return {
        text:
          `终端 #${created.id} 已打开（${created.shell.name}，工作目录 ${displayCwd(cwd, ctx.cwd)}）。` +
          '它显示在底部命令行面板里，后续 terminal_run 默认就在这个终端里执行。',
        meta: { terminalId: created.id }
      }
    },
    presentCall() {
      return { kind: 'generic', title: '打开常驻终端' }
    },
    presentResult(_args, outcome) {
      return { kind: 'generic', title: '打开常驻终端', body: outcome.text }
    }
  }
}

/** 在常驻终端里执行命令 */
function createRunTool(): ToolDefinition {
  return {
    name: 'terminal_run',
    description:
      '在一个常驻终端里执行命令，不设超时，命令结束后返回输出与退出码。' +
      `wait 默认 true：等命令结束再返回，适合构建、安装、测试等会自己结束的命令。` +
      '起 dev server / watch / REPL 这类不会结束或需要交互的命令时把 wait 设为 false：只等一小段输出就返回，' +
      '命令会继续在终端里跑，之后用 terminal_read 读取后续输出；它退出时终端会自动记录结束状态与退出码。' +
      '同一终端同一时刻只能有一条命令在跑；需要并发就再 terminal_open 一个。' +
      '命令运行本身不设超时；只有终端还没回到提示符时，下一条命令会等待就绪。' +
      '命令必须是完整的 shell 语法：未闭合的引号或 here-doc 会让 shell 停在续行提示符，需要用户停止本轮。' +
      `命令按 ${SHELL_NAME} 语法书写。省略 terminal_id 时使用当前工作区最近使用的 AI 终端（没有则自动打开一个）。`,
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: '要执行的命令（交互式 shell 语法），例如 npm run dev。可以带换行。'
        },
        terminal_id: {
          type: 'number',
          description: '终端 id；省略时用当前工作区最近使用的 AI 终端。'
        },
        wait: {
          type: 'boolean',
          description:
            '是否等命令结束再返回，默认 true。起长期运行的服务时设为 false，再用 terminal_read 读输出。'
        }
      },
      required: ['command'],
      additionalProperties: false
    },
    async execute(args, ctx) {
      const command = requireString(args, 'command')
      const { id } = await resolveTerminalId(args, ctx, true)
      requireAiTerminal(id)
      const wait = args.wait !== false
      const result = await terminalService.runCommand(id, command, {
        background: !wait,
        signal: ctx.signal
      })
      const parts: string[] = []
      if (result.running) {
        parts.push(
          `终端 #${id}：命令已启动，仍在运行（不设超时，进程会一直留着）。`,
          '用 terminal_read 读取后续输出，terminal_interrupt 发送 Ctrl+C，terminal_close 关闭终端。'
        )
      } else {
        parts.push(`终端 #${id}：命令结束，[exit code: ${result.exitCode ?? 'null'}]。`)
      }
      if (result.truncated) {
        parts.push('…(输出过长，仅保留末尾)')
      }
      parts.push(result.output.length > 0 ? result.output : '（暂无输出）')
      return {
        text: parts.join('\n\n'),
        meta: {
          terminalId: id,
          running: result.running,
          exitCode: result.exitCode
        }
      }
    },
    presentCall(args) {
      const command = args.command
      return {
        kind: 'generic',
        title:
          typeof command === 'string' && command.trim().length > 0 ? firstLine(command) : '终端命令'
      }
    },
    presentResult(args, outcome) {
      const exitCode =
        typeof outcome.meta === 'object' && outcome.meta !== null && !Array.isArray(outcome.meta)
          ? outcome.meta.exitCode
          : undefined
      const command = args.command
      return {
        kind: 'generic',
        title:
          typeof command === 'string' && command.trim().length > 0
            ? firstLine(command)
            : '终端命令',
        body: outcome.text,
        ...(typeof exitCode === 'number' ? { exitCode } : {})
      }
    }
  }
}

/** 读取终端新输出 */
function createReadTool(): ToolDefinition {
  return {
    name: 'terminal_read',
    description:
      '读取常驻终端里“上次读取之后”的新输出（终端 id 省略时用当前工作区最近使用的 AI 终端）。' +
      `${SHELL_NAME} 的输出已经去掉颜色与命令回显；同时返回命令是否仍在运行、终端是否回到提示符与最近一次退出码。` +
      'wait=false 启动的后台命令退出后，running 会自动变为 false，退出码也会更新。' +
      'wait_ms 大于 0 时会等待新输出（最多 60000 毫秒），用来等 dev server 的启动日志；' +
      '没有新输出时返回空，而不是重复旧内容。',
    parameters: {
      type: 'object',
      properties: {
        terminal_id: {
          type: 'number',
          description: '终端 id；省略时用当前工作区最近使用的 AI 终端。'
        },
        wait_ms: {
          type: 'number',
          description: '等待新输出的毫秒数，默认 0（立即返回）；上限 60000。'
        }
      },
      additionalProperties: false
    },
    async execute(args, ctx) {
      const { id } = await resolveTerminalId(args, ctx, false)
      const waitMs = optionalInteger(args, 'wait_ms', 0, MAX_READ_WAIT_MS)
      const result = await terminalService.readOutput(id, {
        waitMs,
        signal: ctx.signal
      })
      const status = result.running ? '运行中' : result.ready ? '空闲' : '等待终端就绪'
      const exit = result.exitCode === null ? '尚未执行过命令' : `最近退出码 ${result.exitCode}`
      const parts = [`终端 #${id}：${status}；${exit}。`]
      if (result.truncated) {
        parts.push('…(输出过长，仅保留末尾)')
      }
      parts.push(result.output.length > 0 ? result.output : '（暂无新输出）')
      return {
        text: parts.join('\n\n'),
        meta: {
          terminalId: id,
          running: result.running,
          ready: result.ready,
          exitCode: result.exitCode
        }
      }
    },
    presentCall() {
      return { kind: 'generic', title: '读取终端输出' }
    },
    presentResult(_args, outcome) {
      return { kind: 'generic', title: '读取终端输出', body: outcome.text }
    }
  }
}

/** 向交互式程序发送输入 */
function createWriteTool(): ToolDefinition {
  return {
    name: 'terminal_write',
    description:
      '向常驻终端里的交互式程序发送输入（REPL、确认提示、密码、TUI 的按键等）。' +
      `input 是要发送的文本，submit 默认 true 会补一个回车；${SHELL_NAME} 里普通命令请用 terminal_run，` +
      '它会在命令结束后返回输出。只对 AI 打开的终端有效。',
    parameters: {
      type: 'object',
      properties: {
        input: {
          type: 'string',
          description: '要发送的文本；可以是空串（只按回车）。'
        },
        terminal_id: {
          type: 'number',
          description: '终端 id；省略时用当前工作区最近使用的 AI 终端。'
        },
        submit: {
          type: 'boolean',
          description: '是否在文本后补一个回车，默认 true。'
        }
      },
      required: ['input'],
      additionalProperties: false
    },
    async execute(args, ctx) {
      const input = typeof args.input === 'string' ? args.input : ''
      const { id } = await resolveTerminalId(args, ctx, false)
      requireAiTerminal(id)
      const submit = args.submit !== false
      terminalService.sendInput(id, input, submit)
      return {
        text: `已向终端 #${id} 发送输入${submit ? '并回车' : ''}。用 terminal_read 查看程序的反应。`,
        meta: { terminalId: id }
      }
    },
    presentCall(args) {
      const input = typeof args.input === 'string' ? args.input : ''
      return {
        kind: 'generic',
        title: input.trim().length > 0 ? `终端输入：${firstLine(input)}` : '终端输入：回车'
      }
    },
    presentResult(_args, outcome) {
      return { kind: 'generic', title: '终端输入', body: outcome.text }
    }
  }
}

/** Ctrl+C：停止当前命令或交互式程序 */
function createInterruptTool(): ToolDefinition {
  return {
    name: 'terminal_interrupt',
    description:
      '向常驻终端发送 Ctrl+C，停止正在运行的命令或交互式程序（例如停掉 dev server）。' +
      '会等一小段时间确认结果；REPL / TUI 或忽略 Ctrl+C 的程序可能仍在运行，这时用 terminal_close 结束终端。' +
      '只对 AI 打开的终端有效。',
    parameters: {
      type: 'object',
      properties: {
        terminal_id: {
          type: 'number',
          description: '终端 id；省略时用当前工作区最近使用的 AI 终端。'
        }
      },
      additionalProperties: false
    },
    async execute(args, ctx) {
      const { id } = await resolveTerminalId(args, ctx, false)
      requireAiTerminal(id)
      const { ready, background } = await terminalService.interrupt(id)
      return {
        text: ready
          ? `终端 #${id} 已回到提示符，命令结束。用 terminal_read 查看残留输出与退出码。`
          : `已向终端 #${id}${background ? '的后台命令' : ''}发送 Ctrl+C，但终端还没有回到提示符` +
            '（REPL、TUI 或忽略中断的程序可能仍在运行）。后续命令会等待终端就绪；' +
            '确认不再需要时用 terminal_close 结束整个终端。',
        meta: { terminalId: id, ready }
      }
    },
    presentCall() {
      return { kind: 'generic', title: '中断终端命令' }
    },
    presentResult(_args, outcome) {
      return { kind: 'generic', title: '中断终端命令', body: outcome.text }
    }
  }
}

/** 关闭终端 */
function createCloseTool(): ToolDefinition {
  return {
    name: 'terminal_close',
    description:
      '关闭常驻终端：结束 shell 与其中所有进程（包括后台服务），页签随之消失。' +
      '只对 AI 打开的终端有效。',
    parameters: {
      type: 'object',
      properties: {
        terminal_id: {
          type: 'number',
          description: '终端 id；省略时用当前工作区最近使用的 AI 终端。'
        }
      },
      additionalProperties: false
    },
    async execute(args, ctx) {
      const { id } = await resolveTerminalId(args, ctx, false)
      requireAiTerminal(id)
      terminalService.dispose(id)
      return { text: `终端 #${id} 已关闭。`, meta: { terminalId: id } }
    },
    presentCall() {
      return { kind: 'generic', title: '关闭终端' }
    },
    presentResult(_args, outcome) {
      return { kind: 'generic', title: '关闭终端', body: outcome.text }
    }
  }
}

/** 列出终端 */
function createListTool(): ToolDefinition {
  return {
    name: 'terminal_list',
    description:
      '列出当前所有终端（用户打开的与 AI 打开的）：id、归属、shell、工作目录、是否有命令在跑与最近退出码。' +
      '上下文里弄丢了 terminal_id 时用它找回。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false
    },
    async execute(_args, ctx) {
      const sessions = terminalService.list()
      if (sessions.length === 0) {
        return { text: '当前没有打开的终端。需要常驻终端时先用 terminal_open 打开一个。' }
      }
      const lines = sessions.map((session) => {
        const owner = session.owner === 'ai' ? 'AI' : '用户'
        const status = session.exited
          ? '已退出'
          : session.running
            ? '运行中'
            : session.ready
              ? '空闲'
              : '等待终端就绪'
        const exit = session.exitCode === null ? '' : `，最近退出码 ${session.exitCode}`
        return `- #${session.id} ${owner}｜${session.shell.name}｜${displayCwd(session.cwd, ctx.cwd)}｜${status}${exit}`
      })
      return { text: [`终端列表（共 ${sessions.length} 个）：`, ...lines].join('\n') }
    },
    presentCall() {
      return { kind: 'generic', title: '查看终端列表' }
    },
    presentResult(_args, outcome) {
      return { kind: 'generic', title: '查看终端列表', body: outcome.text }
    }
  }
}

/** 装配全部常驻终端工具 */
export function createTerminalTools(): ToolDefinition[] {
  return [
    createOpenTool(),
    createRunTool(),
    createReadTool(),
    createWriteTool(),
    createInterruptTool(),
    createCloseTool(),
    createListTool()
  ]
}
