/**
 * 后台子智能体结算通知：纯数据与文本格式化。
 * 与执行、会话和 Electron 无关，主进程、工具与冒烟测试共用同一份规则。
 */

/** 一次后台子智能体执行的结局 */
export interface SubagentSettlement {
  /** 模型与界面看到的短名字：同一父会话内唯一（agent-1、agent-2…） */
  readonly name: string
  /** 任务说明里的短标题 */
  readonly description: string
  /** 子会话 id：日志在独立的子代理目录里 */
  readonly childSessionId: string
  /** 相对根的委派深度 */
  readonly depth: number
  /** completed：正常给出最终答复；error：执行失败；aborted：被中止 */
  readonly stopReason: 'completed' | 'error' | 'aborted'
  /** 成功时是最终答复，失败时是错误说明 */
  readonly text: string
  /** 子智能体改过的文件（相对工作区根，未审查） */
  readonly files: readonly string[]
}

/**
 * 结算通知进入父会话的文本：一条自包含的用户角色消息。
 * 父级只看这一条，因此要带上任务名称、最终答复与未审查的改动文件。
 * @param settlement 子智能体结算信息
 * @returns 写进父会话、同时展示给用户的文本
 */
export function settlementNoticeText(settlement: SubagentSettlement): string {
  const subject = `后台子智能体 ${settlement.name}（${settlement.description}）`
  if (settlement.stopReason === 'completed') {
    const lines = [`${subject}已完成。`, '', '它的最终答复：', '', settlement.text]
    if (settlement.files.length > 0) {
      lines.push(
        '',
        '它改动过、但还没有人审查的文件：',
        ...settlement.files.map((path) => `- ${path}`),
        '',
        '这些改动已经落在工作区：向用户汇报前自己看 diff 并跑相关测试，不要假设它们正确。'
      )
    }
    return lines.join('\n')
  }
  if (settlement.stopReason === 'aborted') {
    return `${subject}被中止了。`
  }
  return `${subject}执行失败：${settlement.text}`
}
