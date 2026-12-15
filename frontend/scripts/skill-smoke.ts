/**
 * 技能冒烟测试：验证发现（两个根、目录/扁平两种形态、frontmatter 子集、重名与非法条目）
 * 以及 skill 工具的加载结果与卡片。
 *
 * 与 test:question / test:image 同样的理由：项目没有前端测试运行器，
 * 用 rolldown 把不依赖 Electron 的主进程模块打成 CJS 后直接跑（见 package.json 的 test:skill）。
 * 用户级技能根通过 discoverSkills 的 home 参数注入临时目录，不读真实的 ~/.scoder。
 */

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import {
  discoverSkillEntries,
  discoverSkills,
  parseSkillMarkdown,
  selectEnabledSkills
} from '../src/main/ai/skills/discover'
import type { SkillRecord } from '../src/main/ai/skills/discover'
import { renderSkillCatalog, renderSkillContent } from '../src/main/ai/skills/render'
import {
  parseSkillCommands,
  renderSkillInstructions,
  unknownSkillMessage
} from '../src/main/ai/skills/command'
import { buildSystemPrompt, DEFAULT_MEMORY_CONTEXT } from '../src/main/ai/prompt'
import { createSkillTool } from '../src/main/ai/tools/skill'
import type { ToolContext } from '../src/main/ai/tools/registry'
import {
  installSkillBundles,
  readSkillBundles,
  SKILL_IMPORT_LIMITS
} from '../src/main/skills/archive'
import { locateSkillFiles, removeSkillFiles } from '../src/main/skills/remove'
import { previewSkillDescription } from '../src/renderer/src/lib/skillPreview'

/** 断言失败即退出，避免后续断言给出误导性的连锁错误 */
function assert(condition: boolean, message: string): void {
  if (!condition) {
    console.error(`✗ ${message}`)
    process.exit(1)
  }
  console.log(`✓ ${message}`)
}

/** 取 Promise 的拒绝消息；没有拒绝时返回空串 */
async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/** 取同步调用的抛错消息：与 rejection 对应，用于会 throw 的纯函数 */
function syncFailure(run: () => unknown): string {
  try {
    run()
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

async function write(path: string, content: string): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content, 'utf8')
}

/** 路径是否存在：删除用例里用来确认「删掉了 / 没动别的」 */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function main(): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), 'scoder-skill-ws-'))
  const home = await mkdtemp(join(tmpdir(), 'scoder-skill-home-'))
  try {
    // 1) 目录型技能：frontmatter 带 name / description / whenToUse
    await write(
      join(workspace, '.scoder/skills/office-report/SKILL.md'),
      [
        '---',
        'name: office-report',
        'description: 用模板生成周报，包含数据核对与图表检查',
        'whenToUse: 用户要求写周报或月报时',
        '---',
        '',
        '# 周报流程',
        '',
        '1. 先读模板',
        '2. 再填数据'
      ].join('\n')
    )
    await write(join(workspace, '.scoder/skills/office-report/assets/template.md'), '模板')

    // 2) 扁平技能：不写 name 时用文件名；description 用块标量
    await write(
      join(workspace, '.scoder/skills/release-note.md'),
      [
        '---',
        'description: |',
        '  整理本次发布的变更',
        '  并检查版本号',
        '---',
        '',
        '按 git log 归纳。'
      ].join('\n')
    )

    // 3) 用户级技能；与项目内同名时项目优先
    await write(
      join(home, '.scoder/skills/release-note.md'),
      ['---', 'description: 用户级版本（不应胜出）', '---', '', '用户级正文'].join('\n')
    )
    await write(
      join(home, '.scoder/skills/user-only/SKILL.md'),
      ['---', 'description: 只在用户目录里的技能', '---', '', '用户级正文'].join('\n')
    )

    // 4) 该被跳过的条目：非法名字、缺 description、没有 frontmatter、隐藏目录
    await write(
      join(workspace, '.scoder/skills/Bad Name/SKILL.md'),
      ['---', 'description: 名字不合法', '---', '', '正文'].join('\n')
    )
    await write(
      join(workspace, '.scoder/skills/no-description/SKILL.md'),
      ['---', 'name: no-description', '---', '', '正文'].join('\n')
    )
    await write(
      join(workspace, '.scoder/skills/no-frontmatter.md'),
      ['没有 frontmatter 的文件'].join('\n')
    )
    await write(
      join(workspace, '.scoder/skills/.hidden/SKILL.md'),
      ['---', 'description: 隐藏目录里的技能', '---', '', '正文'].join('\n')
    )

    const skills = await discoverSkills(workspace, home)
    const names = skills.map((skill) => skill.name)
    assert(names.join(',') === 'office-report,release-note,user-only', `只收合法技能：${names}`)
    const office = skills.find((skill) => skill.name === 'office-report') as SkillRecord
    assert(office.baseDir?.endsWith('office-report') === true, '目录型技能带上资源基准目录')
    assert(office.whenToUse === '用户要求写周报或月报时', 'whenToUse 被解析出来')
    assert(!office.content.startsWith('---'), '正文已去掉 frontmatter')
    const releaseNote = skills.find((skill) => skill.name === 'release-note') as SkillRecord
    assert(releaseNote.source === 'project', '同名技能以工作区内那份为准')
    assert(releaseNote.baseDir === undefined, '扁平技能没有资源基准目录')
    assert(
      skills.find((skill) => skill.name === 'user-only')?.source === 'user',
      '用户级技能也能被发现'
    )

    // 4.1) 设置页的完整清单：被项目内同名技能压住的用户级那份也要能看到
    const entries = await discoverSkillEntries(workspace, home)
    const shadowedReleaseNote = entries.find(
      (entry) => entry.record.name === 'release-note' && entry.record.source === 'user'
    )
    assert(shadowedReleaseNote?.shadowed === true, '被同名项目技能压住的用户级条目也能列出')
    assert(
      entries.filter((entry) => !entry.shadowed).length === skills.length,
      '未被覆盖的条目数量与可用技能一致'
    )

    // 5) frontmatter 解析的子集：块标量、引号、注释、缺收尾分隔符
    assert(
      parseSkillMarkdown('---\nname: "quoted"\ndescription: >\n  折叠\n  成一行\n---\n正文\n')
        ?.fields.description === '折叠 成一行',
      '折叠块标量压成一行'
    )
    assert(
      parseSkillMarkdown('---\ndescription: >-\n  折叠\n  成一行\n---\n正文\n')?.fields
        .description === '折叠 成一行',
      '块标量带 chomping 指示符（>-）也按折叠解释'
    )
    assert(
      parseSkillMarkdown('---\n# 注释\nname: plain\n---\n正文')?.fields.name === 'plain',
      '整行注释被忽略'
    )
    assert(parseSkillMarkdown('---\nname: broken\n\n正文') === undefined, '没有收尾分隔符视为无效')

    // 5.1) 启用偏好：停用的技能不进清单，名单里多余的名字不影响
    const enabledOnly = selectEnabledSkills(skills, ['release-note', 'deleted-long-ago'])
    assert(
      enabledOnly.map((skill) => skill.name).join(',') === 'office-report,user-only',
      '停用的技能被过滤，已删除技能留在名单里也不影响'
    )

    // 5.2) 没有打开项目时只列用户级技能
    const userOnly = await discoverSkills(null, home)
    assert(
      userOnly.length === 2 && userOnly.every((skill) => skill.source === 'user'),
      '没有项目时只列出用户级技能'
    )

    // 6) 清单渲染：只有名字与摘要，不含正文
    const catalog = renderSkillCatalog(skills)
    assert(
      catalog.includes('- `office-report`：用模板生成周报') && !catalog.includes('周报流程'),
      '清单给名字与摘要，不给正文'
    )
    assert(catalog.includes('skill 工具'), '清单说明了用 skill 工具加载')

    // 6.1) 装配：清单进系统提示；没有技能时整段不出现
    const promptWithSkills = buildSystemPrompt(
      workspace,
      'linux',
      [],
      { vision: false },
      DEFAULT_MEMORY_CONTEXT,
      skills
    )
    assert(promptWithSkills.includes('- `office-report`：用模板生成周报'), '系统提示里出现技能清单')
    const promptWithoutSkills = buildSystemPrompt(
      workspace,
      'linux',
      [],
      { vision: false },
      DEFAULT_MEMORY_CONTEXT,
      []
    )
    assert(!promptWithoutSkills.includes('技能（Skills）'), '没有技能时不出现技能段落')

    // 7) 正文渲染：资源基准 + 指令都在固定标签里
    const loaded = renderSkillContent(office)
    assert(
      loaded.includes('<skill_content name="office-report">') &&
        loaded.includes('<skill_instructions>') &&
        loaded.includes('1. 先读模板'),
      '加载结果包在 skill_content 标签里'
    )
    assert(
      loaded.includes(office.baseDir ?? '\u0000'),
      '加载结果给出资源基准目录，相对路径有据可依'
    )

    // 8) 工具：按名字加载、未知名字带可用清单、卡片标题与正文
    const tool = createSkillTool()
    const ctx = {
      cwd: workspace,
      sessionId: 'session-skill',
      callId: 'call-skill',
      signal: new AbortController().signal,
      skills
    } as unknown as ToolContext
    const outcome = await tool.execute({ name: 'office-report' }, ctx)
    assert(outcome.text.includes('<skill_content name="office-report">'), '工具返回技能正文')
    assert(
      JSON.stringify(outcome.meta).includes('office-report'),
      '工具结果的 meta 记下技能名与来源'
    )
    const unknown = await rejection(tool.execute({ name: 'nope' }, ctx))
    assert(
      unknown.includes('未知技能') && unknown.includes('office-report'),
      '未知名字列出可用技能'
    )
    const stopped = await rejection(
      tool.execute({ name: 'release-note' }, {
        ...ctx,
        skills: enabledOnly
      } as unknown as ToolContext)
    )
    assert(
      stopped.includes('未知技能') && stopped.includes('可用：office-report、user-only'),
      '停用的技能加载失败，报错里也不再列出它'
    )
    const empty = await rejection(
      tool.execute({ name: 'office-report' }, { ...ctx, skills: [] } as unknown as ToolContext)
    )
    assert(empty.includes('当前没有可用技能'), '没有技能时给出明确说明')
    const callCard = tool.presentCall?.({ name: 'office-report' })
    assert(callCard?.title === '加载技能 office-report', '挂起卡片标题用技能名')
    const resultCard = tool.presentResult?.({ name: 'office-report' }, outcome)
    assert(
      resultCard?.body !== undefined && !resultCard.body.includes('<skill_resources>'),
      '完成卡片只展示指令正文'
    )

    // 9) 输入框的 /名字 命令：只认消息开头、可连续多个、未知名字给可用清单
    const single = parseSkillCommands('/office-report 写一份周报', skills)
    assert(
      single.invoked.map((skill) => skill.name).join(',') === 'office-report' &&
        single.unknown.length === 0,
      '/名字 命令命中技能'
    )
    const multiple = parseSkillCommands('/office-report /release-note 先写周报再发版', skills)
    assert(multiple.invoked.length === 2, '一条消息可以点名多个技能')
    assert(
      parseSkillCommands('/office-report /office-report 重复', skills).invoked.length === 1,
      '重复的命令只算一次'
    )
    const unknownCommand = parseSkillCommands('/nope 写周报', skills)
    assert(unknownCommand.unknown.join(',') === 'nope', '未知命令被识别')
    assert(
      unknownSkillMessage(unknownCommand.unknown, skills).includes('可用：office-report'),
      '未知命令的提示里列出可用技能'
    )
    assert(
      parseSkillCommands('/tmp/a.md 看这个文件', skills).invoked.length === 0,
      '斜杠路径不会被当成命令'
    )
    assert(
      parseSkillCommands('帮我看看 /office-report', skills).invoked.length === 0,
      '只认消息开头的命令'
    )
    assert(
      parseSkillCommands('/Office 写周报', skills).invoked.length === 0,
      '大写名字不是合法的技能命令'
    )
    const instructions = renderSkillInstructions(single.invoked)
    assert(
      instructions?.includes('<skill_content name="office-report">') === true &&
        renderSkillInstructions([]) === undefined,
      '/名字 下发的正文与 skill 工具同源'
    )
    assert(
      renderSkillInstructions(multiple.invoked)?.includes('<skill_content name="release-note">') ===
        true,
      '多个技能的正文拼在同一条里'
    )

    // 10) 技能包：ZIP 里每个含 SKILL.md 的目录是一个技能，资源按相对路径保留
    const bundleZip = buildZip([
      {
        path: 'office-report/SKILL.md',
        content: [
          '---',
          'name: office-report',
          'description: 打包进来的周报技能',
          '---',
          '',
          '按模板写周报'
        ].join('\n'),
        deflate: true
      },
      // 真实 zip（zip -r、GitHub 导出）都会带目录条目：以 / 结尾，不能被当成文件落盘
      { path: 'office-report/assets/', content: '' },
      { path: 'office-report/assets/template.md', content: '模板' },
      { path: '__MACOSX/office-report/._SKILL.md', content: 'macOS 打包垃圾' },
      {
        path: 'release-note/SKILL.md',
        content: ['---', 'description: 发版说明', '---', '', '整理变更'].join('\n')
      },
      { path: 'release-note/', content: '' }
    ])
    const bundles = readSkillBundles(bundleZip, 'skills.zip')
    assert(
      bundles.map((bundle) => bundle.name).join(',') === 'office-report,release-note',
      `包内多个技能目录都被识别：${bundles.map((bundle) => bundle.name).join(',')}`
    )
    const officeBundle = bundles[0]
    assert(
      officeBundle?.files.has('SKILL.md') === true &&
        officeBundle.files.has('assets/template.md') &&
        officeBundle.files.size === 2,
      '技能目录下的资源按相对路径保留，macOS 垃圾被跳过'
    )
    assert(
      officeBundle?.files.has('assets') === false && officeBundle?.files.has('assets/') === false,
      '目录条目不会被当成文件（否则落盘时会与同名目录冲突）'
    )

    // 根级 SKILL.md：整包一个技能，名字缺省时由压缩包名规范化而来
    const rootZip = buildZip([
      {
        path: 'SKILL.md',
        content: ['---', 'description: 整包一个技能', '---', '', '按这里做'].join('\n')
      },
      { path: 'scripts/run.sh', content: 'echo run' }
    ])
    const rootBundles = readSkillBundles(rootZip, 'Weekly Report.zip')
    assert(
      rootBundles.length === 1 && rootBundles[0]?.name === 'weekly-report',
      '根级 SKILL.md 按压缩包名兜底命名'
    )
    assert(rootBundles[0]?.files.has('scripts/run.sh') === true, '整包形态的资源文件不丢')

    // 拒绝：没有 SKILL.md、越界路径、非法名字、缺 description、超过体积上限
    assert(
      syncFailure(() =>
        readSkillBundles(buildZip([{ path: 'README.md', content: '没有技能' }]), 'x.zip')
      ).includes('SKILL.md'),
      '没有 SKILL.md 的包被拒绝'
    )
    assert(
      syncFailure(() =>
        readSkillBundles(
          buildZip([{ path: '../evil/SKILL.md', content: '---\ndescription: 越界\n---\n' }]),
          'x.zip'
        )
      ).includes('越界'),
      '越界路径被拒绝'
    )
    assert(
      syncFailure(() =>
        readSkillBundles(
          buildZip([
            { path: 'bad/SKILL.md', content: '---\nname: BadName\ndescription: 非法\n---\n' }
          ]),
          'x.zip'
        )
      ).includes('技能名不合法'),
      '非法技能名被拒绝'
    )
    assert(
      syncFailure(() =>
        readSkillBundles(
          buildZip([{ path: 'no-desc/SKILL.md', content: '---\nname: no-desc\n---\n' }]),
          'x.zip'
        )
      ).includes('description'),
      '缺 description 的技能被拒绝'
    )
    assert(
      syncFailure(() =>
        readSkillBundles(
          buildZip([
            { path: 'conflict/SKILL.md', content: '---\ndescription: 冲突\n---\n' },
            { path: 'conflict/a', content: '文件' },
            { path: 'conflict/a/b.md', content: '子文件' }
          ]),
          'x.zip'
        )
      ).includes('路径冲突'),
      '同一路径既当文件又当目录时给出明确报错'
    )
    assert(
      syncFailure(() =>
        readSkillBundles(bundleZip, 'skills.zip', { ...SKILL_IMPORT_LIMITS, maxFileBytes: 4 })
      ).includes('上限'),
      '单文件超过上限时拒绝并说明原因'
    )

    // 10.1) 单个资源文件允许超过 4 MB：真实技能包常带几 MB 的演示图（如 5.5 MB 的 hero.gif）
    const bigAsset = buildZip([
      {
        path: 'with-hero/SKILL.md',
        content: ['---', 'description: 带演示图的技能', '---', '', '正文'].join('\n')
      },
      { path: 'with-hero/assets/hero.gif', content: 'G'.repeat(5 * 1024 * 1024) }
    ])
    const withHero = readSkillBundles(bigAsset, 'with-hero.zip')
    assert(
      withHero[0]?.files.get('assets/hero.gif')?.length === 5 * 1024 * 1024,
      '单个资源文件超过 4 MB 也能导入（默认单文件上限 20 MB）'
    )

    // 11) 落盘：装进技能根，同名整体覆盖，装完能被发现
    const importProject = await mkdtemp(join(tmpdir(), 'scoder-skill-import-'))
    try {
      const importRoot = join(importProject, '.scoder/skills')
      const firstInstall = await installSkillBundles(bundles, importRoot)
      assert(
        firstInstall.imported.join(',') === 'office-report,release-note' &&
          firstInstall.replaced.length === 0,
        '首次导入报告为新装'
      )
      assert(
        (await readFile(join(importRoot, 'office-report/SKILL.md'), 'utf8')).includes(
          '按模板写周报'
        ),
        '技能正文落到目标目录'
      )
      assert(
        (await readFile(join(importRoot, 'office-report/assets/template.md'), 'utf8')) === '模板',
        '资源文件按原样落盘'
      )
      const secondInstall = await installSkillBundles(bundles.slice(0, 1), importRoot)
      assert(
        secondInstall.replaced.join(',') === 'office-report' && secondInstall.imported.length === 0,
        '同名技能被整体覆盖'
      )
      const discovered = await discoverSkills(importProject, home)
      assert(
        discovered.some((skill) => skill.name === 'office-report' && skill.source === 'project') &&
          discovered.some((skill) => skill.name === 'release-note' && skill.source === 'project'),
        '导入的技能能被发现（下一条消息即可用）'
      )
    } finally {
      await rm(importProject, { recursive: true, force: true })
    }

    // 12) 摘要预览：最多 30 个字，超出用省略号，全文仍留在数据里
    const longDescription = '一'.repeat(40)
    assert(
      previewSkillDescription(longDescription) === `${'一'.repeat(30)}…`,
      '摘要预览只显示 30 个字'
    )
    assert(previewSkillDescription('短摘要') === '短摘要', '不超长的摘要原样展示')
    assert(previewSkillDescription('  两\n行  ') === '两 行', '预览把换行与多余空白压成一行')

    // 13) 删除：目录型整删、扁平只删一个文件、来源对得上、只允许技能根的直接子项
    const removeRoot = await mkdtemp(join(tmpdir(), 'scoder-skill-remove-'))
    const removeHome = join(removeRoot, 'home')
    try {
      const projectSkills = join(removeRoot, '.scoder/skills')
      await write(
        join(projectSkills, 'dir-skill/SKILL.md'),
        ['---', 'description: 目录型技能', '---', '', '正文'].join('\n')
      )
      await write(join(projectSkills, 'dir-skill/assets/a.txt'), '资源')
      await write(
        join(projectSkills, 'flat-skill.md'),
        ['---', 'description: 扁平技能', '---', '', '正文'].join('\n')
      )
      await write(
        join(removeHome, '.scoder/skills', 'user-skill/SKILL.md'),
        ['---', 'description: 用户级技能', '---', '', '正文'].join('\n')
      )

      const flatLocation = await locateSkillFiles(
        removeRoot,
        { name: 'flat-skill', source: 'project' },
        removeHome
      )
      assert(
        flatLocation.bundle === false && flatLocation.path.endsWith('flat-skill.md'),
        '扁平技能定位到那一个 .md 文件'
      )
      assert(
        (await locateSkillFiles(removeRoot, { name: 'dir-skill', source: 'project' }, removeHome))
          .bundle === true,
        '目录型技能定位到技能目录'
      )

      await removeSkillFiles(removeRoot, { name: 'dir-skill', source: 'project' }, removeHome)
      assert(
        (await exists(join(projectSkills, 'dir-skill'))) === false,
        '目录型技能连同资源文件整体删除'
      )
      assert(
        await exists(join(projectSkills, 'flat-skill.md')),
        '只删选中的那一条，其它技能不受影响'
      )

      await removeSkillFiles(removeRoot, { name: 'flat-skill', source: 'project' }, removeHome)
      assert(
        (await exists(join(projectSkills, 'flat-skill.md'))) === false,
        '扁平技能只删那一个文件'
      )
      await removeSkillFiles(removeRoot, { name: 'user-skill', source: 'user' }, removeHome)
      assert(
        (await exists(join(removeHome, '.scoder/skills/user-skill'))) === false,
        '用户级技能按来源删除，不影响工作区'
      )

      const missing = await rejection(
        removeSkillFiles(removeRoot, { name: 'flat-skill', source: 'project' }, removeHome)
      )
      assert(missing.includes('没有找到技能'), '已经删掉的技能再删会报找不到')
      const wrongSource = await rejection(
        removeSkillFiles(removeRoot, { name: 'dir-skill', source: 'user' }, removeHome)
      )
      assert(wrongSource.includes('没有找到技能'), '来源对不上时不会误删另一个来源')
    } finally {
      await rm(removeRoot, { recursive: true, force: true })
    }

    console.log('全部技能冒烟测试通过')
  } finally {
    await rm(workspace, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  }
}

/** 构造最小 ZIP：覆盖 store / deflate 两种方式，CRC 留 0（读取端不校验） */
function buildZip(files: { path: string; content: string; deflate?: boolean }[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.path, 'utf8')
    const raw = Buffer.from(file.content, 'utf8')
    const method = file.deflate ? 8 : 0
    const data = file.deflate ? deflateRawSync(raw) : raw

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, name, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)

    offset += local.length + name.length + data.length
  }

  const centralDirectory = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralDirectory.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, centralDirectory, eocd])
}

void main()
