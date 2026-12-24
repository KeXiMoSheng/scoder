# scoder

scoder（全称 **Super Coder**）是一款本地运行的 AI 编码桌面应用：以工作区为边界，把 AI 对话、代码编辑、文件管理与集成终端整合在同一个窗口里。

- `frontend/`：Electron + React + TypeScript 桌面端。AI 能力在 Electron 主进程内实现，通过 OpenAI 兼容接口直连模型服务；模型配置、API Key、会话与设置全部保存在本机。
- `backend/`：Flask API 服务（uv 管理依赖与环境），当前提供健康检查与连通性接口，桌面端运行不依赖它。

## 功能特性

### AI 编码助手

- 兼容 OpenAI `chat/completions` 协议，流式输出，可接入任意 OpenAI 兼容服务或本地模型
- 思考过程：服务商把推理内容与正文分开返回时（DeepSeek 的 `reasoning_content`、部分网关的 `reasoning`），对话里出现一行「思考」，与工具调用行同高同款；点击整行展开完整推理，流式期间收起行跟随最新一行并显示流光。思考随会话日志保存，重开会话按原顺序回放；带工具的 DeepSeek 请求会把历史 `reasoning_content` 原样回传，其它服务商不发送该字段
- 模型配置可增删改，支持从远程 `/models` 接口一键导入；导入时记录每个模型实际提供的上下文窗口档位（`context_windows`）、思考深度档位（`reasoning_efforts`）与消耗倍率（`credits`），选择器与设置页只列该模型的档位，倍率随摘要展示（如 `x0.69 1M · high`）。导入后当前档位默认取列表的第一个；没有 `context_windows` 时按默认档位 300k / 600k / 1M（取第一个 300k），没有 `reasoning_efforts` 时按默认档位 low / high / max（取第一个 low）；两组档位都可以在设置页编辑，英文逗号分隔。模型选择器每行的调用设置浮层里还有「开启智能体团队协作」开关（默认关闭）：只有开启的模型才会下发 `subagent` 工具与委派规则，执行期也会拒绝关闭状态下的委派调用
- 内置工具调用：`read` / `read_image` / `list` / `glob` / `grep` / `bash` / `write` / `edit` / `ask_user_question` / `todo_write` / `terminal_open` / `terminal_run` / `terminal_read` / `terminal_write` / `terminal_interrupt` / `terminal_close` / `terminal_list` / `memory_write` / `memory_search` / `memory_forget` / `skill` / `browser_open` / `browser_snapshot` / `browser_click` / `browser_type` / `browser_screenshot` / `browser_close`
- 常驻终端：AI 可以用 `terminal_open` 在底部命令行面板里打开一个常驻 shell，再用 `terminal_run` 执行命令。完成信号由 shell 在提示符前输出的不可见标记提供，等待本身不设超时，`cd`、环境变量与启动的进程都会保留；起 dev server 时传 `wait=false`，接着用 `terminal_read`（可等待新输出）读取启动日志；服务退出时结束状态与退出码会自动更新。`terminal_write` 用于 REPL / 确认提示，`terminal_interrupt` 发 Ctrl+C，`terminal_close` 结束终端。终端就在用户点击右上角终端按钮打开的命令行面板里，页签名是 **scoder agent**，用户可以随时接管；面板里按 Ctrl+C 与工具中断等价
- 技能（Skills）：把一组长指令写成 `SKILL.md`，只在任务匹配时才加载，不常驻提示词。工作区放 `.scoder/skills/<名字>/SKILL.md`（可带同目录资源文件），或扁平写成 `.scoder/skills/<名字>.md`；用户级技能放 `~/.scoder/skills/`，同名时以工作区内那份为准。frontmatter 至少要写 `description`，`name` 省略时取目录名 / 文件名（要求小写字母、数字与连字符），可选 `whenToUse`。系统提示只列名字与一句摘要，模型命中后用 `skill` 工具按确切名字取回完整正文；正文上限 64 KB，超出截断并注明。清单每轮现扫，新增或删除技能下一条消息就生效，不需要重启或登记。也可以在输入框敲 `/` 从**已启用**的技能里挑一个：选中后草稿里落成 `/名字 `，发送时主进程按名字把正文直接下发，模型不必自己决定要不要加载；正文随本轮请求走、不落盘，会话日志里留的是你敲的那行
- 技能开关：设置页「技能」按来源分三个标签页——**全部 / 用户级 / 项目级**（项目级标签页上方显示当前项目名），列表里给出名字、来源、摘要与指令文件路径（摘要只预览 30 个字，悬停看全文）；被同名项目技能压住的用户级条目也会列出来并标注「被同名项目技能覆盖」（它不会进系统提示，`/` 列表里也不出现）。每条右侧一个开关，停用后它不再出现在系统提示里，`skill` 工具也加载不到、`/` 列表里也不再出现。禁用名单存在本地库（`app_settings` 的 `skills.disabled`），只记名字，所以技能被删掉后名单里的残留自然失效；改动从下一条消息生效。「重新扫描」可在增删技能文件后立即刷新列表，不用重启
- 删除技能：列表每行右侧的删除按钮走应用内确认框（与「记忆」的清空确认同一套），确认后删掉磁盘上那一份——目录型技能整目录连资源一起删，扁平技能只删那一个 `.md`，用户级与项目级按来源区分、不会误删另一个来源；顺手把禁用名单里残留的同名条目清掉，免得以后再装同名技能一上来就是停用状态
- 技能包导入：设置页「技能」里的「导入」是个下拉菜单——先选装到**项目级**（工作区 `.scoder/skills/`，只在这个工作区可见）还是**用户级**（`~/.scoder/skills/`，所有项目可见），再选一个包含 Skills 的 `.zip`。包内每个含 `SKILL.md` 的目录是一个技能（整包只有根级 `SKILL.md` 时整包算一个技能，资源文件按原样保留），技能名取 frontmatter 的 `name`、缺省取目录名并规范成小写连字符；装完立即出现在列表里、下一条消息生效，同名技能整体覆盖。越界路径（`..`、盘符）、加密条目与超过体积上限（50 MB 压缩包 / 100 MB 解压后 / 单文件 20 MB，与 `read_image` 的源文件上限对齐）的包一律拒绝
- 主动询问：模型不清楚需求、需要在几个方案里取舍，或即将做不可逆的改动时，调用 `ask_user_question` 提出带选项的问题（支持多问题、多选与自由输入）；多个问题用分页逐题切换，不把整组问题平铺出来，等待回答、已停止和已回答之后都可以翻页回看，本轮暂停并等待用户回答后再继续；问题与回答随工具卡片进入会话日志，重开会话时按原样回放
- 子智能体：模型可以调用 `subagent` 把一件范围明确、可以独立完成的事交给后台子智能体，调用立即返回子智能体名字（`agent-1`、`agent-2`…），不阻塞当前这一轮；子智能体有自己的上下文与独立会话，看不到本会话历史，只能用任务说明工作；除 `ask_user_question` 外沿用同一套工具，默认只允许一层（子智能体不能再委派，到上限时连委派工具一起隐藏）。子智能体沿用主智能体同一份模型配置（模型名、上下文窗口与推理强度），与 deepseek-harness 的子级模型路由继承一致：委派时取一份快照，之后修改模型配置不影响已在运行的子级；子会话日志的 `turn/start` 也会记下当时的模型名、上下文窗口与推理强度，重开会话时用量面板按同一口径展示。多个互不依赖的委派可以放在同一条消息里并行；父级继续做其他工作，也可以先结束本轮——子智能体完成后，最终答复与改动文件清单会作为一条「后台子智能体已完成」通知回到会话（父级还在执行就在下一个步边界并入，空闲时自动唤醒新一轮）；同一根会话同时最多 8 个子智能体（并行上限可在「设置 → AI 助手」调整，默认 8，当前上限会直接写进系统提示的委派规则）。主智能体主轮次已结束但子智能体仍在运行时，AI 面板保持「子智能体运行中」状态并保留停止入口；聊天区顶部提供子智能体入口，点击从顶部弹出抽屉列出本会话全部子智能体（含主智能体、运行中与已完成及耗时），点击任一项后抽屉收起并在主会话面板切换到对应视图（子智能体视图实时显示它的思考、工具调用与图片，可随时点「主智能体」或再次点「切换」换回/切换）。子智能体的流式过程不进入主对话，文件改动会照常刷新文件树，并汇总到主会话底部的「变更文件」面板（点击时按子会话的轮次基线打开 diff）——父级收到通知后要先看 diff、跑测试再向用户汇报；多个子智能体共享工作区，由模型自行划分互不重叠的改动范围

- 识图：`read_image` 把工作区里的 PNG / JPEG / WebP / GIF 直接交给视觉模型查看（不是文字描述）。单张源文件上限 20 MB；超过 2048 px 的长边或 4 MB 的编码体积会自动缩小/重编码（PNG、JPEG 可本地缩放，WebP / GIF 超限时提示转格式）。图片按内容寻址存在 `userData/ai-images`，会话日志只记引用，历史重放时图片与当初完全一致
- 浏览器自测：AI 打开 http/https 页面时，编辑器会新增一个浏览器页签显示当前页面；AI 可以在同一个页面上读取标题 / 可见文字 / 可交互元素（eN 引用）并点击或输入，再把当前视口截图交给自己查看，用于前端联调与回归自测。同一会话跨轮次保留页面与登录状态，页面随页签关闭、主窗口关闭或应用退出销毁；页面运行在独立的内存分区里，禁用 Node 与弹窗，摄像头 / 定位等权限一律拒绝
- 内置浏览器：标题栏「打开浏览器」（地球图标）随时打开一个手动浏览页签，地址栏输入地址即可访问 http/https 页面；它和 AI 打开页面共用同一套页签管理（前进 / 后退 / 刷新 / 在系统浏览器中打开），页签关闭、切换项目或应用退出时销毁，重复点击只是切回同一个页签
- 剪切板贴图：输入框里 `Ctrl/Cmd+V` 直接粘贴截图或复制的图片（一条消息最多 6 张、单张 20 MB）。粘贴的图片与文件、目录、选中行走**同一种文件行标签**，悬停可移除；粘贴时图片就已入库，因此**草稿和消息里的图片标签都能点开**，在编辑器里以图片预览打开（页签显示原始文件名）。只发图片、不写文字也可以；纯文本粘贴保持原样
- 图片仅在模型支持图片输入时发送：能力由 `src/main/ai/capabilities.ts` 统一解析，文本模型看不到 `read_image`，历史里的图片也不会被回放
- 文件读写工具限制在当前工作区内，写操作遵循“先读后改”；`bash` 固定工作目录并限制超时与输出上限，需要长期运行的进程改走常驻终端（`terminal_*`）
- 多会话：以 JSONL 持久化，支持标签页、历史列表、自动生成标题、单条 / 批量导出；历史列表可按标题检索（trim + 小写后整串连续包含，与模型检索同一口径），勾选后一键批量删除（应用内确认框只弹一次，正在执行的会话自动跳过）
- 上下文压缩：已用上下文接近窗口上限时，下一轮开始前自动把较早的轮次折叠成一份结构化摘要（默认保留最近两轮原文）；用量达到 50% 后，也可以点上下文用量面板里的「压缩当前会话」手动触发。原文完整保留在会话日志里、界面照旧可以回看，模型之后只读摘要及其后的消息；压缩完成时先显示带「约」的估算用量，下一次模型调用返回真实 usage 后自动改回真实计数
- 上下文用量展示；单段步数用满后自动续接，连续重复调用会提醒直至中止；可随时中断本轮
- 生成中排队与插话：AI 还在思考、流式输出或执行工具时输入框照常可用。Enter（或发送键）把消息排到下一轮，当前这一轮结束后再逐条发送；Ctrl/Cmd+Enter 直接插话，在下一个模型调用前并进当前这一轮，不打断已经流出的内容、也不另起一轮。输入区上方的队列条参照 DeepSeek Harness 的样式列出排队消息，每行可以「插话发送」或删除，空草稿时 Ctrl/Cmd+Enter 一次插话全部；插话先以普通用户气泡出现在对话末尾，送达后原地变成正式消息。停止生成后排队消息保留、未送达插话的文本自动退回输入框；插话最多 8 条、排队最多 20 条

### 长期记忆

- 记忆分两级：用户级（用户偏好）对所有工作区生效，项目级只在所属工作区生效；项目级再分开发规范、项目信息、经验教训三类，每类有固定的图标与说明
- 设置页「记忆」分区有两个开关：「开启自动生成」在每轮对话结束后提炼值得长期保留的内容（会多一次模型调用，默认关闭）；「开启记忆检索」把已保存的记忆随每条消息注入系统提示（默认开启）
- 记忆列表按「用户 / 当前项目」分标签页，每个标签页按分类分组：分组行是「图标 + 名称与说明 + 条目数」，点开分组才列出该类的记忆标题，点开某一条才展开「范围 / 关键词 / 内容」面板，避免一屏铺满长正文
- 搜索框位于标签页与分组之间，与历史会话、模型列表共用同一套字串口径（`lib/keywordSearch.ts`：trim + 小写后整串连续包含），命中标题、关键词与正文；「清空全部」需要点两次确认，只清当前标签页的范围
- 主动记忆：对话里说「记住……」时，模型调用 `memory_write` 写入一条记忆（默认写成本项目记忆，跨工作区通用偏好才写全局）；问「你还记得什么」时用 `memory_search` 检索，要求忘掉某条时先检索出 id 再用 `memory_forget` 删除
- 一条记忆由标题、关键词与正文组成：标题是一句话概括（≤60 字），正文写清背景与结论（≤2000 字），关键词便于检索；同一作用域下标题相同的记忆视为同一条，重复写入只更新正文与时间，不会堆出重复条目
- 记忆按作用域隔离：当前工作区只下发用户级记忆与本项目的项目记忆，其它项目的记忆既不会进入提示词，也不会出现在检索结果里
- 系统提示里的记忆按 4000 字符预算截断，超出部分提示模型用 `memory_search` 检索，避免记忆越多越挤占规则与历史
- 记忆保存在本地 SQLite（`userData/scoder.db` 的 `memories` 表），与会话日志解耦：删会话不影响记忆，界面也不上传任何内容

### MCP 扩展工具

- 接入 Model Context Protocol 服务端：`stdio`（本机子进程）与 `streamable-http`（远程端点）两种连接方式
- 服务端工具以 `mcp__服务名__工具名` 注册给模型，服务端自述的使用说明随系统提示一起下发；断线按指数退避自动重连，重试预算耗尽后注销该服务端的工具
- 设置页「MCP 服务」支持增删改、启用/停用、测试连接与手动重连；可配置启动命令与参数、环境变量、请求头、工具调用超时与重连策略
- 当前只接入 MCP 的工具（tools）能力；resources、prompts、elicitation 与 OAuth 授权暂未支持

### 代码编辑

- Monaco 编辑器，多标签页，语法高亮，启动时恢复上次未关闭的页签
- 文本编码自动识别（UTF-8 / UTF-16 / GBK 等）并可手动切换，保存时按当前编码写回
- 大文本流式加载与流式保存，默认打开阈值为 1024 MB（设置页可调），避免整文件驻留内存
- 文件被外部修改时自动重载
- AI 改动支持行内 diff 审查：点「变更文件」里的文件行时，先把该文件打开成普通页签，再把 diff 作为整块遮罩盖在这个页签的编辑器上（不额外建页签）；红绿只标在代码行内、行号槽保持编辑器底色；底部悬浮条逐块「拒绝 / 采纳」（Ctrl+Backspace / Ctrl+Enter），顶部可整文件「采纳全部 / 拒绝全部」，关闭遮罩即回到文件本身的编辑

### 主题

- 内置 One Dark Pro 系列与浅色主题，标题栏「主题」菜单即时切换，界面与 Monaco 编辑器配色同步
- 内置主题同样直接使用 VS Code 原始主题文件（`public/theme/*.json`），启动时自动转换为 Monaco 主题；新增内置主题只需放入原始 JSON，无需再维护转换后的 `*-monaco.json`
- 设置页「主题」可直接导入从 VS Code 下载的主题：单文件 `.json` / `.jsonc`（支持 `include` 继承）或主题扩展包 `.vsix`（导入包内 `contributes.themes` 声明的全部主题）
- 导入主题保存在 `userData/themes`，会自动加入标题栏主题菜单，可随时应用或删除；同名主题重复导入会更新原记录
- 删除模型 / MCP 服务端 / 导入主题 / 会话、清空记忆、文件删除与拖拽移动、关闭未保存文件等确认全部使用应用内对话框（`components/ConfirmDialog` + `MessageDialog`），不再弹系统原生确认框，配色跟随当前主题
- 导出方式：在 VS Code 扩展视图右键主题扩展选「Download VSIX」，或从 Marketplace 页面下载 `.vsix`；也可在命令面板运行「Developer: Open Extensions Folder」，直接选择扩展内的 `package.json` 或 `themes/` 下的主题文件

### 文件与工作区

- 文件树：目录监听自动刷新，支持新建 / 重命名 / 拖拽移动 / 删除 / 在系统文件管理器中显示，拖拽移动会先弹应用内确认框，确认后才真正落盘；默认不显示 `.git`、`.svn`、`.hg`、`CVS`、`.DS_Store`，可在「设置 → 文件与编辑器 → 文件树」用英文逗号分隔自定义这份名单（名字精确匹配，文件与目录都适用），`node_modules`、`dist` 等依赖与构建产物目录照常显示
- Git 状态标记：项目处在 Git 仓库时，文件树在每行最右侧标出新增（A）、修改（M）、删除（D），文件名与标记按状态着色；目录按子孙文件聚合——子孙只有一种状态时沿用该状态，出现多种状态时统一显示修改，目录行只显示同色圆点而不显示字母。编辑器页签、AI 的「本轮改动」与「变更文件」清单使用同一套状态色。颜色取自主题的 `editorGutter.addedBackground` / `editorGutter.modifiedBackground` / `editorGutter.deletedBackground`，随主题切换。已删除的文件仍保留在树中，便于对照仓库状态。状态由主进程自动检测（默认每 2 秒一次，只在变化时推送），不需要手动刷新。标记只表示状态，不展示增删行数
- 基于 ripgrep 的递归文件搜索，默认跳过隐藏文件与被 ignore 的文件
- `Ctrl/Cmd+Shift+F` 全局搜索文件内容，`Ctrl/Cmd+Shift+R` 预览并替换当前搜索结果；双击 `Shift` 按名称快速打开文件（不拦截系统输入法切换）
- Markdown / SVG / 图片 / 音频 / 视频预览：Markdown 分栏视图与编辑器按源码行同步滚动（图片、代码块撑高也不会越滚越偏），正文图片与 `mermaid` 图表点开即可放大，`mermaid` 代码块使用官方 Mermaid 渲染并跟随应用主题，语法错误时保留源码并提示原因；图片与 SVG 预览支持滚轮缩放、拖动平移、双击复位与 1:1 查看；AI 回复中的文件路径可点击跳转，支持行号与行号范围
- 最近打开项目（MRU）与启动恢复

### 集成终端

- 基于 node-pty + xterm.js 的终端面板，支持多页签与尺寸自适应
- AI 打开的常驻终端以页签形式出现在同一面板里，页签名是 **scoder agent**，输出实时可见；用户可以直接在页签里输入，关闭页签即结束该终端与其中所有进程
- AI 命令的完成信号来自 shell 提示符前注入的不可见 OSC 标记：终端的命令、输出与新提示符里都不会出现 `__SCODER_TERM_…` 之类的协议文本；命令回显、颜色转义与提示符在回灌模型前被清理
- 终端面板按原样回显 pty 输出，ANSI 颜色、进度与光标控制都由 xterm 渲染；推给 AI 的（`terminal_run` / `terminal_read` / `bash`）是去掉颜色、超链接与控制字符的纯文字，转义序列不会进上下文
- 终端页签与终端内容都支持右键菜单：复制、选择全部、粘贴、清除、终止终端
- 文件树任意行（文件或目录，含根目录）右键「在终端中打开」：目录以自身、文件以所在目录作为启动目录，命令行面板随之展开并激活这个新页签，不用再手动 `cd`；被 Git 补出来的已删除目录磁盘上已不存在，该项置灰
- 界面重载后，主进程里仍在运行的终端会重新挂回页签；每个 AI 对话只复用自己打开的终端，两个对话不会互抢输出
- Windows 下设置页会自动探测 PowerShell 7 并预填 `pwsh.exe` 路径；未保存路径时回退系统自带 5.1
- 终端里不显示 PowerShell 的预测性补全：启动时把 PSReadLine 的预测来源设为 `None`，敲 `python` 不会在光标后灰字补上历史里的 `-V`（PSReadLine 2.0 没有这个能力，按版本自动跳过）
- 终端复制 / 粘贴统一使用 `Ctrl+Shift+C` / `Ctrl+Shift+V`（macOS 为 `Cmd+Shift+C` / `Cmd+Shift+V`）

### 本地数据

- 模型配置与各项设置存于本地 SQLite（better-sqlite3），不依赖外部服务
- 会话日志与 AI 改动快照保存在 Electron `userData` 目录，不会上传到任何服务器

## 项目结构

```text
scoder/
├── backend/                 # Flask API 服务（uv）
│   ├── app/
│   │   ├── api/v1.py        # /api/v1 路由（健康检查、连通性测试）
│   │   ├── core/config.py   # 环境变量配置
│   │   └── main.py          # 应用入口
│   └── tests/
├── frontend/                # Electron 桌面端
│   ├── src/main/            # 主进程：AI 循环与工具、文件 / 终端、SQLite、IPC
│   ├── src/preload/         # 白名单 IPC 桥
│   ├── src/shared/          # 主进程与渲染进程共享的类型与通道常量
│   ├── src/renderer/        # React 界面（Monaco、xterm、Tailwind）
│   ├── build/               # 打包资源（应用图标、NSIS 安装脚本、entitlements）
│   └── scripts/             # 开发与打包脚本（dev / dist / 版本校验 / 文件图标查询 / MCP、主题、图片冒烟）
├── Makefile                 # 开发、构建、打包的统一入口
└── README.md
```

### 识图的扩展点

识图刻意只做一条通路（模型工具 → 图片对象存储 → 请求里的图片块），每条边都只在一个地方定义，往后加能力时改那里即可：

| 想扩展的方向 | 改哪里 |
| --- | --- |
| 某个模型不能看图 / 按模型区分能力 | `frontend/src/main/ai/capabilities.ts`：`resolveModelCapabilities()` 返回 `vision: false`，工具下发、历史回放、系统提示会一起变 |
| 新增产出图片的工具（截图、绘图） | 工具的 `execute()` 返回 `image`（用 `frontend/src/main/ai/images/store.ts` 的 `saveToolImage` 落盘），循环会自动补一条图片消息并写进日志 |
| 用户侧的其它图片来源（拖拽文件、系统截图） | 渲染进程把图片包成 `AiAttachment`（kind `image` + base64），走 `toAttachmentBlocks` 同一条入库管线即可；入口在 `frontend/src/renderer/src/lib/clipboardImage.ts` |
| 换一家服务商的图片表达（如 Anthropic 的 image block） | `frontend/src/main/ai/images/message.ts`：实时发送与历史重放共用它 |
| 新增图片格式或调整限额/编码 | `frontend/src/main/ai/images/probe.ts`（识别与尺寸）、`prepare.ts`（限额、缩放、重编码） |
| 图片卡片的展示 | `frontend/src/shared/ai/types.ts` 的 `ToolCardView.image` + `renderer/src/lib/toolRow.ts`、`ToolCallRow`（`bodyKind: 'image'`） |
| 会话日志是否回放图片 | `SessionStore.history(cwd, id, loadImage)` 的第三个参数：不传就只重放文字 |

### 浏览器代理的扩展点

浏览器能力分三层：`frontend/src/main/browser/manager.ts` 管理挂在主窗口上的 `WebContentsView`、导航、DOM 快照与截图；`frontend/src/main/ai/tools/browser.ts` 把能力包成模型工具与卡片；编辑器页签由 `frontend/src/main/browser/ipc.ts` 与渲染进程的 `BrowserPanel` 负责布局——渲染进程只上报页签内容区的位置，原生页面在覆盖层（菜单、对话框、设置页）出现时隐藏而不销毁。三层都不依赖 AI 循环，可以单独测试。

| 想扩展的方向 | 改哪里 |
| --- | --- |
| 新增页面操作（滚动、下拉选择、读取控制台） | 在 `manager.ts` 加方法（动作脚本统一交给 `executeJavaScript`），再在 `tools/browser.ts` 注册 `browser_*` 工具 |
| 调整视口、快照上限或允许的协议 | `manager.ts` 顶部的常量与 `normalizeBrowserUrl()`；目前只放行 http/https |
| 浏览器页签的工具栏/标题与布局 | `frontend/src/renderer/src/components/BrowserPanel`；页签外观在 `EditorTabs`，通道在 `frontend/src/shared/browser` |
| 手动浏览页签的入口与默认行为 | `frontend/src/main/browser/manager.ts` 的 `openManual()`（固定一个手动页签，复用不重建）；按钮在 `renderer/src/components/TitleBar`，`openManual` 不预载地址，地址栏留空由用户输入 |
| 工具卡片的标题与摘要 | `frontend/src/renderer/src/lib/toolRow.ts` 的 `TOOL_ROW_DEFINITIONS`；截图走现成的 `image` 卡片 |

### 子智能体的扩展点

委派按 deepseek-harness 的 activation 思路拆成启动与结算两条边：父级工具调用立即返回激活信息，后台管理器持有子会话生命周期，结束时把最终答复与改动文件作为通知消息交回父会话。子级从零开始（spawn，不继承会话历史），只回一份最终答复；循环、工具与提示词都复用现有实现，因此每个扩展点都落在同一个文件里：

| 想扩展的方向 | 改哪里 |
| --- | --- |
| 允许更深的嵌套（或收紧到禁止委派） | `frontend/src/main/ai/subagents/task.ts` 的 `DEFAULT_SUBAGENT_MAX_DEPTH`；深度由 `run.ts` 在每次委派前检查，超限直接拒绝 |
| 子智能体能用的工具（新增/隐藏） | `frontend/src/main/ai/subagents/childTools.ts`：`CHILD_HIDDEN_TOOLS` 与深度判断，复制的是同一批工具定义 |
| 子智能体的执行方式（并行、命名、后台结算、继续对话） | `frontend/src/main/ai/subagents/manager.ts`：命名、每棵委派树默认 8 个并发容量（「设置 → AI 助手」的并行上限可调）、父级取消联动与结算通知；`run.ts` 负责单次子会话执行，`ai/index.ts` 把通知写回父会话（执行中并入下一步，空闲时唤醒新一轮） |
| 委派角色与交付规则（提示词） | `frontend/src/main/ai/prompt.ts` 的 `delegationSection` / `childReportSection`，位置由 `subagents/context.ts` 推导 |
| 工具行与卡片（任务名称、答复展开） | `frontend/src/main/ai/tools/subagent.ts` 的 `presentCall` / `presentResult` 与 `frontend/src/renderer/src/lib/toolRow.ts` |
| 子会话日志的位置与清理 | `frontend/src/main/ai/subagents/runtime.ts` 的 `SUBAGENT_SESSIONS_DIR_NAME`；日志独立于用户会话，不会进入历史列表 |

## 技术栈

| 领域     | 选型                                                              |
| -------- | ----------------------------------------------------------------- |
| 桌面框架 | Electron 44、electron-vite 6                                     |
| 界面     | React 19、TypeScript 5.9、Tailwind CSS 4、Radix UI、lucide-react |
| 编辑器   | Monaco Editor                                                     |
| 终端     | node-pty、xterm.js                                                |
| 存储     | better-sqlite3（设置 / 模型）、JSONL（会话日志）                 |
| 文件能力 | @vscode/ripgrep（搜索）、jschardet + iconv-lite（编码识别转换）  |
| 后端     | Flask、uv（Python 3.12）                                         |
| 打包     | electron-builder（NSIS / AppImage / deb / dmg）                  |

## 环境要求

- Node.js >= 22.12 + npm（Vite 8 / Electron 44 的要求）
- Python >= 3.12 + [uv](https://docs.astral.sh/uv/)（仅后端需要）
- Windows / macOS / Linux
- Linux 下 `npm install` 会编译原生模块（如 node-pty），需预装 `build-essential` 与 `python3`
- Windows 可选安装 [PowerShell 7](https://github.com/PowerShell/PowerShell/releases/)；未安装时使用系统自带 5.1
- 在 Linux 上打 Windows 安装包需预装 wine 与 wine32（见[打包](#打包)）

## 快速开始

```bash
git clone https://github.com/KeXiMoSheng/scoder.git
cd scoder

make install      # 安装前后端依赖（uv sync + npm install）
make dev-desktop  # 启动桌面端开发模式
```

后端骨架服务仅在需要调试接口时启动，桌面端不依赖：

```bash
make dev-api      # http://127.0.0.1:39200
```

首次使用：

1. 打开「设置 → 模型」，添加一条 OpenAI 兼容的模型配置（服务地址、API Key、模型名、上下文窗口、思考深度）
2. 或使用「设置 → 一键导入模型」，从远程 `/models` 接口批量导入
3. 打开一个项目目录，在右侧 AI 面板开始对话

## 常用命令

| 命令                  | 说明                                                             |
| --------------------- | ---------------------------------------------------------------- |
| `make install`        | 安装依赖（`uv sync` + `npm install`）                            |
| `make dev-api`        | 启动后端开发服务（热重载，默认 `127.0.0.1:39200`）               |
| `make dev-desktop`    | 启动桌面端开发模式（主进程 / preload / 渲染进程热重载）          |
| `make build`          | 构建前端产物到 `frontend/out`（后端为纯 Python，无构建步骤）     |
| `make test`           | 运行后端测试（pytest）                                           |
| `make lint`           | 后端 ruff + 前端版本一致性校验 + ESLint                          |
| `make release BUMP=patch` | 升级版本号并提交、打 tag（`patch` / `minor` / `major`）       |
| `make dist-win` / `dist-linux` / `dist-mac` | 打正式版安装包                              |
| `make dist-win-dev` 等 | 打开发版安装包（版本号追加 `-dev.<时间戳>`）                    |

前后端也可单独执行：

```bash
cd frontend
npm run typecheck   # 主进程 + 渲染进程类型检查
npm run lint        # ESLint
npm run format      # Prettier 格式化
npm run test:image  # 图片格式识别冒烟测试（纯函数，不需要 Electron）
npm run test:compaction # 会话压缩冒烟测试（边界选择、摘要重放、压缩标记）
npm run test:subagent  # 子智能体冒烟测试（深度预算、子级工具裁剪、提示词、真实 runTurn 落盘、后台并行与结算通知）
npm run test:terminal # 常驻终端冒烟测试（真实 bash pty：不可见完成标记、后台服务、中断、交互式程序）
npm run test:browser # 浏览器代理冒烟测试（Electron WebContentsView；Linux 下自动使用 ozone headless）
```

```bash
cd backend
uv run pytest
uv run ruff check .
```

## 配置说明

### 后端环境变量

将 `backend/.env.example` 复制为 `backend/.env` 后按需修改：

| 变量           | 默认值      | 说明                            |
| -------------- | ----------- | ------------------------------- |
| `HOST`         | `127.0.0.1` | 监听地址                        |
| `PORT`         | `39200`     | 监听端口                        |
| `DEBUG`        | `true`      | 调试模式                        |
| `CORS_ORIGINS` | `*`         | 跨域白名单，逗号分隔，`*` 全放行 |

### 模型配置

- 服务地址填写 OpenAI 兼容的 base URL（如 `https://api.deepseek.com/v1`），实际请求发往 `<baseURL>/chat/completions`
- 一键导入会读取每个模型的 `context_windows`、`reasoning_efforts` 与 `credits`：模型选择器、调用设置浮层和设置页编辑表单只列该模型实际提供的档位，卡片与选择器摘要显示消耗倍率。`context_windows` 为空时按默认档位 300k / 600k / 1M 展示并默认选中第一个 300k；`reasoning_efforts` 为空时按默认档位 low / high / max 展示并默认选中第一个 low
- 「设置 → 模型」的编辑表单可以手动修改两组档位：上下文窗口档位支持英文逗号分隔与 k / M 单位（如 `300k,600k,1M`），思考深度档位用英文逗号分隔（如 `low,high,max`）。手动修改与一键导入以最后一次操作为准；一键导入会把当前档位重置为导入后列表的第一个，手动修改后再导入会以导入结果为准
- 模型列表默认每页 9 个，分页栏可切换每页 3 / 6 / 9 个（选择保存在本地）；列表下方固定显示分页导航（只有一页时显示第 1 / 1 页，上一页/下一页禁用）；搜索时只统计匹配的模型，并把页码归到第一页
- 上下文窗口仅用于本地用量统计与上下文压缩口径，不会放进请求体；思考深度会作为 `reasoning_effort` 发送。两者都会随每轮 `turn/start` 落一份快照（主会话与子会话相同），模型配置之后被改掉或删除，历史会话仍按当时的值展示
- API Key 以明文保存在本地 SQLite 中，渲染进程仅在设置页编辑时使用；请勿把 `scoder.db` 分享给他人

### 编辑器与终端

- 编辑器默认提示打开超过 1024 MB 的文本文件，可在「设置 → 文件与编辑器」调整；超大文件走流式加载与流式保存
- Windows 终端默认使用系统 PowerShell 5.1；安装 PowerShell 7 后，「设置 → 终端」会自动探测并预填 `pwsh.exe` 路径，确认保存后新终端即使用 PS7；「浏览…」会直接打开文件管理器并选中当前路径

### Git

- 默认使用系统 `PATH` 上的 `git`，装了 Git 的机器无需配置；打开「设置 → Git」时会自动探测并预填 git 可执行文件的绝对路径（使用当前系统的目录分隔符）
- 「浏览…」直接打开系统文件管理器并选中当前路径，与文件树的「在文件资源管理器中显示」共用同一套逻辑；Linux 下同样生效
- `PATH` 里没有 git 时，在「设置 → Git」中指定可执行文件的绝对路径（例如 `C:\Program Files\Git\cmd\git.exe`）；指定路径失效时自动回退到 `PATH`
- 「测试版本」会实际运行一次 `git --version` 并显示版本号，未保存的路径也可以先测试
- 文件树的 Git 标记使用同一个可执行文件；保存设置后下一次自动检测即生效

## 端口约定

统一使用 39xxx 段，避免与常见默认端口冲突：

| 端口  | 用途                               |
| ----- | ---------------------------------- |
| 39200 | 后端 API（`/api/v1`）              |
| 39273 | 渲染进程开发服务器（electron-vite） |

## 后端接口

| 方法  | 路径             | 说明                                                          |
| ----- | ---------------- | ------------------------------------------------------------- |
| `GET` | `/api/v1/health` | 健康检查，返回 `{"status":"ok","service":"ai-code-backend"}` |
| `GET` | `/api/v1/ping`   | 连通性测试，返回 `{"message":"pong"}`                        |

```bash
curl http://127.0.0.1:39200/api/v1/health
```

## 本地数据与文件位置

数据统一位于 Electron 的 `userData` 目录（Linux 通常为 `~/.config/scoder`，Windows 通常为 `%APPDATA%\scoder`，macOS 通常为 `~/Library/Application Support/scoder`）：

| 路径                                    | 内容                                                   |
| --------------------------------------- | ------------------------------------------------------ |
| `scoder.db`                             | SQLite：模型配置（`model_configs`）、应用设置（`app_settings`） |
| `sessions/<projectKey>/<sessionId>.jsonl` | AI 会话日志（追加式 JSONL）                          |
| `subagent-sessions/<projectKey>/<sessionId>.jsonl` | 子智能体会话日志（独立目录，不进入历史列表；用于排查委派过程） |
| `ai-change-snapshots/`                  | AI 改动前的文件快照，供行内 diff 使用                  |
| `ai-images/objects/<xx>/<sha256>.<ext>` | `read_image` 读过的图片与粘贴的图片（内容寻址，只增不删，可跨会话复用） |
| `ai-images/pasted/<sha8>/<文件名>` | 上面对象的硬链接：点开消息里的图片标签时按这个可读文件名打开预览 |
| 导出目录（用户选择）                    | 会话导出文件，命名为 `<标题>_<yyyymmdd_HHMMSS>.jsonl`  |

## 打包

打包产物统一输出到 `frontend/dist/`，并使用 `scoder` 命名前缀：

| 命令               | 平台                     | 产物示例                                      |
| ------------------ | ------------------------ | --------------------------------------------- |
| `make dist-win`    | Windows                  | `scoder-<version>-setup.exe`（NSIS 向导式安装） |
| `make dist-linux`  | Linux                    | `scoder-<version>.AppImage`、`scoder_<version>_amd64.deb` |
| `make dist-mac`    | macOS（需在 macOS 上执行） | `scoder-<version>.dmg`                      |

- Windows 安装包可自定义安装路径，所选目录下会自动创建 `scoder` 子目录
- 安装包未配置代码签名与公证（`notarize: false`），Windows SmartScreen 或 macOS Gatekeeper 可能给出安全提示，需要手动放行
- 在 Linux 上执行 `make dist-win` 需预装 wine 与 wine32；`frontend/scripts/dist.mjs` 会自动补装目标平台的 ripgrep 二进制与 better-sqlite3 预编译文件
- 开发脚本 `frontend/scripts/dev.mjs` 会为 electron-vite 追加 `--noSandbox`，避免 Linux（尤其 root）环境下的 Chromium 沙箱限制

### 版本号与发布通道

- **正式版**（默认）：版本号取 `frontend/package.json` 的 `version`，发布前手动升级；命令为 `make dist-win` / `make dist-linux` / `make dist-mac`
- **开发版**：基础版本 + `-dev.<yyyymmddHHmm>` 时间戳（如 `1.0.0-dev.202610151701`），由 `frontend/scripts/dist.mjs` 在构建时自动注入，无需修改 `package.json`；命令为 `make dist-win-dev` 等（等价于 `make dist-win CHANNEL=dev`）
- 两种版本产物文件名不同，可并存于 `frontend/dist/`；deb 包内版本号会自动转换为 Debian 语义（`1.0.0~dev.<时间戳>`）

## 发布流程

```bash
# 1. 工作区必须干净（npm version 会检查），先提交功能改动
git add -A
git commit -m "支持 xxx"

# 2. 升版本：自动改写 package.json / package-lock.json，并 commit + tag（tag 不带 v 前缀）
make release BUMP=patch   # 或 minor / major

# 3. 推送代码与 tag，然后打包（产物名自动变成 scoder-<新版本>-setup.exe）
git push --follow-tags
make dist-linux CHANNEL=release
```

`npm run version:check`（已包含在 `make lint` 中）会校验 `package.json` 与 `package-lock.json` 的版本号是否一致；不要手改 `version` 字段。

## 说明

- `deepseek-harness/` 为本地参考的上游实现（内嵌 git 仓库，已在 `.gitignore` 中忽略、不随本仓库分发）；源码注释中“对齐 deepseek-harness”即指该参考实现
- 渲染进程只能通过 `preload` 暴露的白名单 IPC 方法访问系统能力；文件系统、终端、数据库与模型调用均在主进程执行
