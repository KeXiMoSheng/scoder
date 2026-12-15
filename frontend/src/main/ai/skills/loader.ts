import { getDisabledSkills } from '../../db'
import { discoverSkills, selectEnabledSkills } from './discover'
import type { SkillRecord } from './discover'

/**
 * 本轮可用的技能：磁盘发现（每轮现扫）+ 用户启用偏好过滤。
 *
 * 把「发现」与「用户偏好」分开是刻意的：
 * - discover.ts 保持纯函数，不碰数据库，冒烟测试可以直接跑；
 * - 禁用名单只有设置页与这里两处读者，读库的时机跟 getAiRuntimeSettings 一样——每轮开头现读，
 *   用户在设置页关掉一个技能，下一条消息就不再下发它。
 * @param cwd 会话的工作区根目录
 */
export async function loadActiveSkills(cwd: string): Promise<SkillRecord[]> {
  return selectEnabledSkills(await discoverSkills(cwd), getDisabledSkills())
}
