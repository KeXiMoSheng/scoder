/**
 * 常驻终端冒烟测试：验证不可见完成标记、输出清洗、前后台命令与中断。
 *
 * 直接起一个真实的 bash pty（node-pty 在纯 Node 下可用），
 * 不碰 Electron：终端服务的事件出口换成收集器，窗口只是一个假 id。
 */

import { TerminalService, terminalService } from '../src/main/terminal/service'
import {
  agentPromptCommand,
  cleanCommandOutput,
  cleanTerminalText,
  findPromptMarker,
  stripAnsi
} from '../src/main/terminal/output'
import { TERMINAL_CHANNELS } from '../src/shared/terminal/events'
import { buildSystemPrompt } from '../src/main/ai/prompt'
import { createTerminalTools } from '../src/main/ai/tools/terminal'
import type { ToolContext, ToolDefinition } from '../src/main/ai/tools/registry'

function assert(condition: boolean, message: string): void {
  if (!condition) {
    console.error(`✗ ${message}`)
    process.exit(1)
  }
  console.log(`✓ ${message}`)
}

const WINDOW_ID = 7
const events: Array<{ channel: string; payload: unknown }> = []

/** scoder agent 的 bash：提示符与用户终端一致，只在提示符前注入不可见标记 */
function agentShell(): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
  return {
    file: '/bin/bash',
    args: ['--noprofile', '--norc'],
    env: {
      PROMPT_COMMAND: agentPromptCommand(),
      PS1: '\\u@\\h:\\w\\$ ',
      PS2: '> '
    }
  }
}

function service(): TerminalService {
  const instance = new TerminalService()
  instance.configure({
    spawnShell: agentShell,
    describeShell: async () => ({ name: 'bash', version: null }),
    notify: (windowId, channel, payload) => {
      assert(windowId === WINDOW_ID, '事件发往绑定的窗口')
      events.push({ channel, payload })
    }
  })
  instance.bindWindow(WINDOW_ID)
  return instance
}

/** 轮询读取，直到命令结束或超时 */
async function readUntilIdle(
  svc: TerminalService,
  id: number,
  timeoutMs = 3_000
): Promise<{ output: string; exitCode: number | null }> {
  const deadline = Date.now() + timeoutMs
  const controller = new AbortController()
  let output = ''
  while (Date.now() < deadline) {
    const result = await svc.readOutput(id, { waitMs: 100, signal: controller.signal })
    output += result.output
    if (!result.running) {
      return { output, exitCode: result.exitCode }
    }
  }
  throw new Error('等待命令结束超时')
}

async function main(): Promise<void> {
  if (process.platform === 'win32') {
    // 这个冒烟测试直接起 /bin/bash；Windows 的 PowerShell 提示符由应用内手动验证
    console.log('Windows 上跳过：测试脚本使用 /bin/bash')
    return
  }

  // 纯函数：不可见标记与清洗
  const marker = '\u001b]1337;Scoder;1\u0007'
  const raw = `echo 'hello'\r\n\u001b[31mhello\u001b[0m\r\n${marker}jun@demo:~/demo$ `
  assert(findPromptMarker(raw)?.exitCode === 1, '从原始输出里解析提示符退出码')
  const cleaned = cleanCommandOutput(raw, "echo 'hello'")
  assert(cleaned === 'hello', '清洗输出时去掉回显、颜色与新提示符')
  assert(!cleaned.includes('\u001b'), '清洗输出时去掉 ANSI 转义')
  assert(cleanTerminalText('a\u001b[32mb\u001b[0m\r\n') === 'ab', '增量读取同样去掉 ANSI')
  // 模型侧只拿纯文字：颜色、光标控制、超链接、字符集切换、半截转义都不能漏
  const ansiSoup =
    '\u001b(B\u001b[?25l\u001b[38:5:196mred\u001b[0m' +
    '\u001b]8;;https://example.com\u001b\\link\u001b]8;;\u001b\\\u001b[1A\u001b[K'
  assert(stripAnsi(ansiSoup) === 'redlink', '剥离各种 ESC 序列后只剩可读文字')
  assert(stripAnsi('a\u001b]0;半截标题') === 'a', '半截 OSC 不会漏出正文')
  assert(stripAnsi('a\u001b[38;5;') === 'a', '结尾的半截颜色序列整段丢掉')
  assert(stripAnsi('a\u0007\u0008b') === 'ab', '孤立的控制字符一并清掉')

  // 提示词与工具描述：模型要知道长任务该走终端
  const prompt = buildSystemPrompt('/workspace/demo')
  assert(
    prompt.includes('terminal_open') &&
      prompt.includes('wait=false') &&
      prompt.includes('scoder agent'),
    '系统提示包含常驻终端规则与 scoder agent 名称'
  )
  const names = createTerminalTools().map((tool) => tool.name)
  for (const name of ['terminal_open', 'terminal_run', 'terminal_read', 'terminal_write']) {
    assert(names.includes(name), `注册了 ${name}`)
  }

  const svc = service()
  const created = await svc.create({ cwd: process.cwd(), owner: 'ai', cols: 80, rows: 24 })
  assert(created.id === 1 && created.shell.name === 'bash', '创建常驻终端并返回 shell')
  assert(
    events.some((event) => event.channel === TERMINAL_CHANNELS.opened),
    'AI 终端创建后推送 opened 事件'
  )

  const controller = new AbortController()
  const failed = await svc.runCommand(created.id, "printf 'hello\\n'; false", {
    background: false,
    signal: controller.signal
  })
  assert(failed.exitCode === 1, '前台命令返回真实退出码')
  assert(failed.output.includes('hello'), '前台命令返回输出')
  assert(!failed.output.includes('\u001b]1337;Scoder;'), '前台命令输出里没有完成标记')

  // 面板与模型的出口不同：面板拿原始输出（xterm 解释颜色），模型只拿文字
  const colored = await svc.runCommand(created.id, "printf '\\033[31mred\\033[0m\\n'", {
    background: false,
    signal: controller.signal
  })
  assert(colored.output === 'red', '模型侧输出里没有颜色转义')
  const panelChunks = events
    .filter((event) => event.channel === TERMINAL_CHANNELS.data)
    .map((event) => (event.payload as { data?: unknown }).data)
    .filter((data): data is string => typeof data === 'string')
  assert(
    panelChunks.some((data) => data.includes('\u001b[31m')),
    '推给终端面板的输出保留颜色转义'
  )

  const server = await svc.runCommand(created.id, "printf 'server ready\\n'; sleep 5", {
    background: true,
    signal: controller.signal
  })
  assert(server.running && server.output.includes('server ready'), '后台命令立即返回启动输出')

  const interrupted = await svc.interrupt(created.id)
  assert(interrupted.running === false && interrupted.ready, 'Ctrl+C 后命令结束且终端回到提示符')
  const stopped = await readUntilIdle(svc, created.id)
  assert(stopped.exitCode === 130, 'Ctrl+C 后命令以 130 结束')
  assert(!stopped.output.includes('\u001b]1337;Scoder;'), '读取输出里没有完成标记')

  const again = await svc.runCommand(created.id, "echo 'again'", {
    background: false,
    signal: controller.signal
  })
  assert(again.exitCode === 0 && again.output === 'again', '中断后终端仍可继续执行命令')

  // 后台短命令：结束标记到达后自动结算，不需要手动中断
  const quick = await svc.runCommand(created.id, "echo 'quick'", {
    background: true,
    signal: controller.signal
  })
  let quickEnd: { output: string; exitCode: number | null } = {
    output: quick.output,
    exitCode: quick.exitCode
  }
  if (quick.running) {
    quickEnd = await readUntilIdle(svc, created.id)
  }
  assert(
    quickEnd.exitCode === 0 && quickEnd.output.includes('quick'),
    '后台命令退出后自动结算并带回退出码'
  )

  const cd = await svc.runCommand(created.id, 'cd /tmp\npwd', {
    background: false,
    signal: controller.signal
  })
  assert(cd.exitCode === 0 && cd.output.includes('/tmp'), '多行命令依次执行')
  const pwd = await svc.runCommand(created.id, 'pwd', {
    background: false,
    signal: controller.signal
  })
  assert(pwd.output === '/tmp', 'cd 在同一个终端里保留')

  // 普通语法错误：shell 报错后回到提示符，命令应快速结算而不是卡死
  const syntax = await svc.runCommand(created.id, 'echo )', {
    background: false,
    signal: controller.signal
  })
  assert(
    syntax.exitCode === 2 && /语法错误|syntax error/i.test(syntax.output),
    '语法错误按失败返回'
  )
  const recovered = await svc.runCommand(created.id, "echo 'recovered'", {
    background: false,
    signal: controller.signal
  })
  assert(recovered.output === 'recovered', '语法错误后终端可以继续使用')

  // 交互式程序：后台启动后由 terminal_write 喂输入，Ctrl+C 结束再继续用同一个终端
  const repl = await svc.runCommand(created.id, 'cat', {
    background: true,
    signal: controller.signal
  })
  assert(repl.running, '交互式程序以后台方式启动')
  svc.sendInput(created.id, 'hello-repl', true)
  const replRead = await svc.readOutput(created.id, { waitMs: 500, signal: controller.signal })
  assert(replRead.output.includes('hello-repl'), 'terminal_write 能向交互式程序发送输入')
  await svc.interrupt(created.id)
  const afterRepl = await svc.runCommand(created.id, "echo 'after-repl'", {
    background: false,
    signal: controller.signal
  })
  assert(afterRepl.output === 'after-repl', '交互式程序中断后终端恢复可用')

  const exited = await svc.runCommand(created.id, 'exit 3', {
    background: false,
    signal: controller.signal
  })
  assert(exited.exitCode === 3, 'shell 自己退出时命令拿到退出码')
  assert(svc.info(created.id)?.exited === true, '退出的终端仍然可以查询与读取')
  const final = await svc.readOutput(created.id, { waitMs: 0, signal: controller.signal })
  assert(final.running === false && final.exitCode === 3, '退出后读取返回最终状态')

  svc.dispose(created.id)
  const exitDeadline = Date.now() + 2_000
  while (
    Date.now() < exitDeadline &&
    !events.some((event) => event.channel === TERMINAL_CHANNELS.exit)
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert(
    events.some((event) => event.channel === TERMINAL_CHANNELS.exit),
    '关闭终端时推送 exit 事件'
  )

  // 工具层：确认 terminal_* 能自动创建终端、执行命令并关闭
  terminalService.configure({
    spawnShell: agentShell,
    describeShell: async () => ({ name: 'bash', version: null }),
    notify: () => undefined
  })
  terminalService.bindWindow(WINDOW_ID)
  const tools = new Map<string, ToolDefinition>(
    createTerminalTools().map((definition) => [definition.name, definition])
  )
  const tool = (name: string): ToolDefinition => {
    const found = tools.get(name)
    if (!found) {
      throw new Error(`缺少工具 ${name}`)
    }
    return found
  }
  const toolCtx = {
    cwd: process.cwd(),
    sessionId: 'smoke-session',
    signal: new AbortController().signal
  } as unknown as ToolContext
  const auto = await tool('terminal_run').execute({ command: "echo 'auto'" }, toolCtx)
  assert(
    auto.text.includes('[exit code: 0]') && auto.text.includes('auto'),
    '工具可自动开终端并执行命令'
  )
  const autoId = (auto.meta as { terminalId: number }).terminalId
  const listed = await tool('terminal_list').execute({}, toolCtx)
  assert(listed.text.includes(`#${autoId} AI`), 'terminal_list 能列出 AI 终端')
  await tool('terminal_close').execute({ terminal_id: autoId }, toolCtx)
  assert(terminalService.info(autoId) === null, 'terminal_close 关闭终端')

  console.log('\n全部终端冒烟测试通过')
}

void main().catch((error: unknown) => {
  console.error('✗ 终端冒烟测试失败', error)
  process.exit(1)
})
