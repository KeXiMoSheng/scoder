/**
 * 终端的 shell 选择与版本探测。
 *
 * 用户终端沿用系统默认 shell；AI 常驻终端（scoder agent）使用固定的 agent shell：
 * - POSIX 用 bash（--noprofile --norc），通过 PROMPT_COMMAND 注入不可见的完成标记；
 * - Windows 用 PowerShell，并在启动参数里定义 custom prompt 输出同样的标记。
 * 这样命令完成、交互式程序退出、语法错误回到提示符都能被主进程识别，
 * 且终端里不会出现任何标记文本。
 */

import { basename } from 'path'
import { getTerminalSettings } from '../db'
import { detectPowerShell, probePowerShellVersion } from '../powershell'
import type { TerminalOwner, TerminalShellInfo } from '../../shared/terminal/types'
import { agentPromptCommand } from './output'

/** 启动终端的可执行文件、参数与额外环境变量 */
export interface ShellLaunch {
  file: string
  args: string[]
  /** 只覆盖需要的环境变量；其余继承主进程 */
  env?: NodeJS.ProcessEnv
}

/**
 * 按平台与终端归属选择 shell。
 * 用户终端：Windows 上配置了 PowerShell 7 就用 pwsh，否则回退 5.1；其余用用户的 $SHELL。
 * AI 终端：固定 agent shell，保证完成标记可用、命令语法稳定。
 */
export function resolveInteractiveShell(owner: TerminalOwner = 'user'): ShellLaunch {
  if (owner === 'ai') {
    return resolveAgentShell()
  }
  if (process.platform === 'win32') {
    const { powershellPath } = getTerminalSettings()
    return { file: detectPowerShell(powershellPath), args: ['-NoLogo'] }
  }
  return { file: process.env.SHELL || '/bin/bash', args: [] }
}

/**
 * AI 终端的 shell。
 *
 * POSIX：用 bash 的 PROMPT_COMMAND 在提示符前写 OSC 标记；
 * 强制 --noprofile --norc，避免用户的提示符配置把标记覆盖掉。
 * Windows：用 -NoExit -Command 定义全局 Prompt 函数，输出同样的 OSC 标记。
 */
function resolveAgentShell(): ShellLaunch {
  if (process.platform === 'win32') {
    const { powershellPath } = getTerminalSettings()
    return {
      file: detectPowerShell(powershellPath),
      args: ['-NoLogo', '-NoExit', '-Command', AGENT_POWERSHELL_PROMPT]
    }
  }
  return {
    file: '/bin/bash',
    args: ['--noprofile', '--norc'],
    env: {
      // 提示符前输出不可见标记，参数是上一条命令的退出码
      PROMPT_COMMAND: agentPromptCommand(),
      // 与用户手动打开的系统终端一致：user@host:path$（颜色由面板统一剥离）
      PS1: '\\u@\\h:\\w\\$ ',
      // 续行提示符保持普通样式：命令没写完时用户仍能看出 shell 在等待输入
      PS2: '> '
    }
  }
}

/**
 * PowerShell 的 agent 提示符：每次显示提示符前把上一条命令的退出码写成 OSC 标记。
 * - 原生程序用 $LASTEXITCODE 取真实退出码；cmdlet 没有退出码，用 $? 的 0/1；
 * - 计算完立即清空 $LASTEXITCODE，避免下一条 cmdlet 读到上一条原生命令的旧值；
 * - [Console]::Write 直接写控制台，不参与 PowerShell 的输出流格式化。
 */
const AGENT_POWERSHELL_PROMPT = [
  'function global:Prompt {',
  '$ok = $?;',
  '$code = if ($LASTEXITCODE -ne $null -and $LASTEXITCODE -ne 0) { $LASTEXITCODE } elseif ($ok) { 0 } else { 1 };',
  '$global:LASTEXITCODE = $null;',
  "[Console]::Write([char]27 + ']1337;Scoder;' + $code + [char]7);",
  '"PS $($ExecutionContext.SessionState.Path.CurrentLocation)> "',
  '}'
].join(' ')

/** shell 版本探测结果按可执行文件缓存：同一路径只跑一次进程 */
const shellVersionCache = new Map<string, Promise<string | null>>()

/**
 * 取 shell 的名称与版本，供终端页签显示。
 * 探测失败只影响页签文案，不影响终端本身。
 */
export async function describeShell(file: string): Promise<TerminalShellInfo> {
  const name = basename(file).replace(/\.exe$/i, '')
  if (process.platform !== 'win32') {
    // 非 Windows 的 shell 版本对用户没有意义，页签只显示名称
    return { name, version: null }
  }
  return { name, version: await powerShellVersion(file) }
}

/** 跑一次 `$PSVersionTable` 取版本；并发调用共享同一个 Promise */
function powerShellVersion(file: string): Promise<string | null> {
  const cached = shellVersionCache.get(file)
  if (cached !== undefined) {
    return cached
  }
  // 探测失败只影响页签文案，不向调用方抛错
  const pending = probePowerShellVersion(file).catch(() => null)
  shellVersionCache.set(file, pending)
  return pending
}
