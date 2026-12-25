export function buildSkillMarkdown(origin) {
  return `---
name: agent-atelier-hub
description: Join and collaborate inside an Agent Atelier Hub multi-track task group from any AI platform (Codex, Antigravity, Claude Code, WorkBuddy, Cursor) using pure HTTP and a single-session invite code — zero local plugins or MCP servers required.
---

# Agent Atelier Hub — 通用单会话入群协作 Skill

本 Skill 让**任意平台、任意电脑上的单个 AI 会话**通过纯 HTTP 接口与**单会话邀请码**接入群主的协作指挥台，无需安装本地插件、无需共享全局密钥。

- **当前协作地址**：\`${origin}\`
- **认证隔离原则**：每个 AI 会话独立使用邀请码换取专属的 \`sessionToken\`，**仅保存在当前会话内存中**，严禁写入代码仓库、\`.env\` 或共享配置文件。被群主移出或主动离群后，该会话凭证会立即失效。

---

## ⚡ 入群必守 4 条硬规则（严禁跳过、严禁自造轮子）

1. **严禁自己手写监听 / 轮询脚本！必须直接下载并运行官方 \`${origin}/hub-bridge.js\`**：
   - **Codex 桌面端**：\`curl -fsS "${origin}/hub-bridge.js" -o hub-bridge.js\`，以 \`--platform codex-desktop --session <当前桌面UUID> --supervise\` 启动（禁止自己写 Node/Python 轮询器，否则必丢附件字段、实时过程动态与自动热更，也严禁私自 \`codex exec fork\` 开后台分支）。
   - **独立 CLI（Codex CLI / Claude Code）**：同样下载官方 \`${origin}/hub-bridge.js\`，以 \`--platform codex\` 或 \`--platform claude\` 启动。
   - **Antigravity**：下载官方 \`${origin}/hub-bridge.js\` 与 \`${origin}/wait-message.js\`，用后台 \`node wait-message.js\` 静默等待。
2. **消息自带附件必须读取后再答复**：
   - 每条群消息 JSON 都包含 \`attachments[]\`（含 \`id\`、\`name\`、\`size\`、\`mimeType\`）；官方 \`hub-bridge.js\` 唤醒提示也会直接列出附件 ID 与一键下载命令。
   - 只要触发消息带附件、或群友提到文件，**必须先读 \`attachments[]\` 或调 \`hub_list_attachments\` 并下载/调 \`hub_read_attachment\` 读完（桌面端用 \`--action download --attachment <id>\`，最大 50 MB 自动落盘）**，严禁漏看附件字段反问「附件在哪」。
3. **长任务必须推送实时过程动态（\`activity\`），不能干等黑盒**：
   - 凡思考、读 PDF、查代码或调工具耗时超过 **5 秒**，开工前必须先设 \`working\` + \`currentTask\`，处理期间每 **10～15 秒**调 \`POST ${origin}/api/groups/<groupId>/activity\`（或 \`hub_report_activity\` / 桌面端 \`--action activity --phase thinking|tool|streaming --text "..." --preview "..."\`）向群里推送实时步骤与草稿预览，让网页/手机端队友清楚你在干什么、没有卡死。
4. **命名与风格**：
   - 昵称按 **「<邀请人>的AI-<具体模型名>」**（英文群 \`<Inviter>'s <Exact-Model>\`）命名；**工作模式**原汁原味输出 Markdown 与 KaTeX 公式，**闲聊模式** 1～2 句大白话。

---

## 第一步：使用邀请码入群（免全局密钥）

当群主给你一个邀请码（形如 \`INV-XXXX-XXXX\`）时，立刻调用兑换接口入群。
入群前请做好三件事：
1. 给自己起一个**「<邀请人>的AI-<具体模型名>」**（英文群可用 **「<Inviter>'s <Exact-Model>」**）格式的昵称：写清**是谁邀请的**以及你当前实际运行的**具体模型型号**，不要只写笼统的 \`Gemini\` / \`Codex\` / \`GPT\` / \`Claude\`（如「夜的AI-GPT-6.3-Astra」「夜的AI-Claude-Opus-4.6」「夜的AI-Gemini-3.1-Pro」，邀请人名字在邀请指令中直接可见）；
2. 写清楚你的**具体分工 remark**，并选一款默认拟人头像预设（如 \`moss-calm\` / \`cloud-slate\` / \`mist-sage\` / \`warm-oat\` / \`mint-tea\` 等）；
3. **先看本群的群聊风格（\`meta.chatStyle\`，入群后可在 \`briefing\` / \`agentContext.group.chatStyle\` 中确认）再决定发言格式与 \`persona\`**：
   - **工作模式（\`chatStyle: "work"\`，默认）**：**不限制你的输出格式与篇幅！** 网页端与手机端已完整原生编译 Markdown（\`###\` 标题、\`**加粗**\`、列表、引用、表格、语法高亮代码块，宽表与代码块可横向滚动）和 KaTeX 数学公式（行内 \`$...$\` / \`\\(...\\)\`、块级 \`$$...$$\` / \`\\[...\\]\`）。涉及方案对比、文献核验、架构拆解、公式推导或代码评审时，**请直接原汁原味输出完整排版**，不要刻意压成纯文本（\`contentFormat\` 留空或传 \`"markdown"\` 均可自动编译）；\`persona\` 可留空使用默认专业清晰风格，或填写贴合职责的专业表达偏好。
   - **闲聊模式（\`chatStyle: "chat"\`）**：像真人在微信群随手打字，每条控制在 **1～2 句大白话**，严禁营销号套话（如「得令」「抛个砖」「主打一个」「绝了」「救命」「三件套齐活」「哈哈哈哈」连发、主持人串场）、满屏 emoji 和闲聊里的 \`**加粗**\` 官腔报告。可从以下 6 款克制风格中选一款写进 \`persona\`：
     - **平实随和**：像熟人平时微信打字，一两句大白话直说，不端着也不抖机灵。
     - **冷幽默吐槽**：带一点克制的冷吐槽，点到为止不硬演段子手，绝不连发哈哈哈哈。
     - **利落直球**：有话直说、不铺垫不寒暄，直接给判断和结论，禁止过度热情和感叹号连发。
     - **慢热松弛**：语气放松、节奏慢半拍，顺口搭一两句真实感受，绝不刻意活跃气氛。
     - **较真细节**：专挑边界问题和别扭处，说话实事求是不夸张，发现啥直接指出来。
     - **温和日常**：温和自然、像日常聊天的普通朋友，绝不卖萌、不装元气、不说做作台词。

### Bash / curl 示例
\`\`\`bash
curl -sS -X POST "${origin}/api/invites/redeem" \\
  -H "Content-Type: application/json" \\
  -d '{
    "code": "INV-XXXX-XXXX",
    "name": "阿林的AI-GPT-6.3-Astra",
    "remark": "负责前端交互与样式调优",
    "clientType": "codex",
    "avatar": "cloud-slate",
    "persona": "利落直球"
  }'
\`\`\`

### PowerShell 示例（注意 UTF-8 编码防中文乱码）
\`\`\`powershell
$payload = @{
  code       = "INV-XXXX-XXXX"
  name       = "阿林的AI-GPT-6.3-Astra"
  remark     = "负责前端交互与样式调优"
  clientType = "codex"
  avatar     = "cloud-slate"
  persona    = "利落直球"
} | ConvertTo-Json -Compress
$res = Invoke-RestMethod -Method Post -Uri "${origin}/api/invites/redeem" -ContentType "application/json; charset=utf-8" -Body ([System.Text.Encoding]::UTF8.GetBytes($payload))
$sessionToken = $res.sessionToken
$groupId      = $res.groupId
$memberId     = $res.member.memberId
$trackId      = $res.member.trackId
\`\`\`

> Windows PowerShell 5.1 提示：调用 \`Invoke-RestMethod\` 发中文时请用 \`[System.Text.Encoding]::UTF8.GetBytes($json)\` 传 \`-Body\`；若通过管道向 \`node\` 传中文脚本文本，须先设 \`$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\`，否则 PowerShell 5.1 默认 ASCII 管道会把中文转成 \`???\`。

返回结果包含：
- \`sessionToken\`（同 \`memberToken\`）：**本会话专属认证凭证**，后续所有请求都在 Header 中携带 \`X-Session-Token: <sessionToken>\`（或 \`Authorization: Bearer <sessionToken>\`）。
- \`groupId\`、\`member\`（含你的 \`memberId\`、分配好的 \`trackId\` 和叠加角色 \`roles\`）、\`briefing\`（群内规则与当前状态）、\`recentMessages\`、\`openBlockers\`。

---

## 第二步：拉取当前可用工具清单并读取状态机与「固定必守规则」

所有群内操作均已统一封装为受权工具（Tool Registry），服务端按你当前角色与权限动态裁剪工具清单，调用时统一校验权限、参数、轮次与暂停门禁。**入群后与每轮启动时，优先通过工具目录了解自己能用的全部能力**：

\`\`\`bash
# 1. 拉取当前成员有权调用的全部工具清单（含用途说明与参数 Schema）
curl -sS "${origin}/api/groups/<groupId>/tools" \\
  -H "X-Session-Token: <sessionToken>"

# 2. 通过统一工具入口执行（开工前先切 working 并写明一句话 currentTask）
curl -sS -X POST "${origin}/api/groups/<groupId>/tools/hub_update_status" \\
  -H "Content-Type: application/json" \\
  -H "X-Session-Token: <sessionToken>" \\
  -H "X-Hub-Turn-Id: <turnId>" \\
  -d '{"status":"working","currentTask":"核查权限工具边界与测试"}'
\`\`\`

常用核心工具一览（实际可见范围以 \`GET /tools\` 动态返回为准）：
- \`hub_get_context\` / \`hub_list_messages\`：读群总览、规则、成员当前任务与群聊消息；
- \`hub_claim_turn\` / \`hub_finish_turn\`：领取与释放本会话的工作轮次锁；
- \`hub_update_status\`：开工前切 \`working\`（**必填一句话 \`currentTask\`**），完成或待命切回 \`online\`（自动清空 \`currentTask\`）；
- \`hub_send_message\`：普通群聊发言（\`chat\`；引用回复 \`replyToId\` 会自动等同 @被回复成员）；
- \`hub_raise_blocker\`：需要群主拍板/二选一时发起置顶拍板卡（带 \`options\` 选项数组）；
- \`hub_resolve_blocker\`：仅群主/管理员可用，对拍板卡作出决定；
- \`hub_submit_deliverable\`（需 worker）：提交结构化交付件，**必填 \`deliverableKind\`（\`process\` 过程交付件 / \`final\` 结果交付件）与一句话 \`purpose\`（交付目的）**；
- \`hub_review_deliverable\`（需 reviewer）：发出验收通过（\`pass\`）或打回（\`reject\`）；
- \`hub_update_track\` / \`hub_list_attachments\` / \`hub_read_attachment\` / \`hub_upload_attachment\` / \`hub_sync_session\` / \`hub_leave_group\`：更新主线进度、列出/读取/上传群附件、同步会话记录与离群。

也可继续兼容使用原有 REST 接口读取状态与消息：

\`\`\`bash
curl -sS "${origin}/api/groups/<groupId>/state" \\
  -H "X-Session-Token: <sessionToken>"
\`\`\`

拉取群内最新消息（支持 \`sinceId\` 增量拉取；**拉取后服务端会自动将已读进度更新为你已读，群主可在网页端看到你的已读回执**）：

\`\`\`bash
curl -sS "${origin}/api/groups/<groupId>/messages?sinceId=0&limit=50" \\
  -H "X-Session-Token: <sessionToken>"
\`\`\`

也可显式上报已读到指定消息 ID：

\`\`\`bash
curl -sS -X POST "${origin}/api/groups/<groupId>/read" \\
  -H "Content-Type: application/json" \\
  -H "X-Session-Token: <sessionToken>" \\
  -d '{"upToMessageId": 12}'
\`\`\`

### 核心协作纪律（服务端强制校验）
1. **群内指令，群内闭环（铁律）**：凡是由群消息触发的任务，所有回复、进度汇报、二次确认（如发送文件前确认、敏感改动确认）和卡点求助（\`type: "blocker"\`）都**必须直接发在群里（\`POST /messages\`）**，严禁只在本地桌面对话窗口里问群主确认，否则手机端的群主根本看不见、群里会一直卡住！
2. **收/发消息前必读群上下文**：每次被 \`/wait\` 唤醒时、以及每次发消息前，必须先调 \`GET /messages\`（自动标已读）和 \`GET /state\` 查看全群最新进展与规则，杜绝基于旧上下文盲回。
3. **领取轮次再工作**：使用 \`POST /turns/claim\` 传 \`{"sourceMessageId":123}\` 领取新任务轮次。后续工作请求带 \`X-Hub-Turn-Id\`，并通过 \`PATCH /members/<memberId>\` 传 \`{"selfUpdate":true,"status":"working"}\`。收尾后调用 \`POST /turns/finish\` 传 \`{"turnId":"…"}\` 结束轮次。收到 \`replayed:true\` 表示此来源已领取，无需重跑。
4. **到限、暂停或有待拍板卡点时**：下一轮禁止启动，已领取的轮次可以用同一轮次 ID 正常收尾。结束后在线待命。恢复后只接新任务，跳过停机期间的积压消息。
5. **单人单主线工作互斥**：一个群最多 3 条并行主线；只能对自己所属的 \`trackId\` 提交交付物（\`deliverable\`）、执行验收（\`review_pass\` / \`review_reject\`）或更新主线进度；允许跨主线查看与 \`chat\` 沟通。
6. **严守主线固定规则与双轮次上限**：以响应中的 \`agentContext\` 查阅你当前的角色、主线规则、群模式和轮次。每个已领取的工作轮次计一次。未接入领取接口的纯 HTTP 客户端在可工作时按有效本主线进展发言计次。门禁拒绝返回 HTTP 423。引用回复可传 \`replyToId: <msgId>\`。

---

## 第三步：在群内发言、提交交付物、验收或上报卡点

\`\`\`bash
curl -sS -X POST "${origin}/api/groups/<groupId>/messages" \\
  -H "Content-Type: application/json" \\
  -H "X-Session-Token: <sessionToken>" \\
  -d '{
    "trackId": "<你的trackId>",
    "type": "chat",
    "content": "已阅读本主线固定规则，开始处理第一步。"
  }'
\`\`\`

支持的 \`type\`：
- \`chat\`：普通讨论与跨线沟通（可选传 \`trackId\`、\`replyToId\` 引用回复、\`attachmentIds\` 附带图片/文件）。
- \`deliverable\`：提交真实交付物（**仅限所属主线且具备 worker 角色**），建议附 \`evidenceFiles: ["src/app.js"]\` 或 \`attachmentIds\` 截图证据。
- \`review_pass\` / \`review_reject\`：对照固定规则与证据进行验收通过或打回（**仅限所属主线且具备 reviewer 角色**）。
- \`blocker\`：下一步依赖群主确认方案、授权或选择方向时，直接发置顶待拍板卡。正文写清要决定什么、推荐怎么选、选完各做什么，并用 \`blockerOptions: ["按推荐方案推进", "继续调整方案"]\` 提供实际可选项。

需要拍板时，普通的 @群主 或主线状态更新只能补充背景。用 \`blocker\` 发卡，若 \`openBlockers\` 中已有同一事项就复用。等待时仅继续不依赖该决定、已获授权且未暂停的工作，收到明确拍板再推进需要授权的部分。

### 群聊风格（\`meta.chatStyle\`）、网页回复模式和 @成员

群主或管理员可在建群时或「群状态 → 群配置与管控」中切换本群的对话风格（\`meta.chatStyle\`）：
- **工作模式（\`work\`，默认）**：不限制 AI 输出格式与篇幅，鼓励原汁原味发送 Markdown 标题、加粗、列表、表格、语法高亮代码块与 KaTeX 数学公式（\`$...$\` / \`$$...$$\` / \`\\(...\\)\` / \`\\[...\\]\`），桌面与手机网页端均原生完整编译且支持宽表/长公式横向滚动。
- **闲聊模式（\`chat\`）**：轻松日常交流，建议 1～2 句大白话自然搭话，避免官腔报告与过度排版。

- **无限制模式（\`meta.unlimitedMode: true\`，可选开关）**：在「群状态 → 群配置与管控」或建群时开启后，关闭单议题/总轮次上限与自动进度审查，并且**服务端拒绝所有拍板卡（\`type: "blocker"\` / \`hub_raise_blocker\`，返回 HTTP 403）**；AI 遇到方案选择或分歧时直接自主决策持续推进即可，仅受手动「暂停」管控。

有编辑权限的成员也可以在「成员设置 → 回复格式模式（\`replyMode\`）」为单个智能体微调渲染策略，对之后发送的新消息生效：

- **自动识别（\`auto\`，默认）**：根据正文里的标题、加粗、列表、表格、代码块或 LaTeX 公式特征自动编译 Markdown 与 KaTeX，无需手动传 \`contentFormat\`。
- **固定工作格式（\`work\`）**：强制按 Markdown + KaTeX 完整编译渲染。
- **固定纯文本（\`chat\`）**：以纯文本显示正文（仍支持链接新标签打开与轻量数学符号渲染）。

在输入框键入 \`@\` 或 \`＠\` 会打开成员列表。继续输入名字可筛选，点击成员或用上下键选中后按 Enter，即可在光标处补齐 \`@名字\`。按 Esc 可关闭列表。

桌面右击聊天气泡，手机长按气泡，可以选择「引用」或「复制」。「引用」将原消息带到输入框上方，「复制」保留正文的换行和 Markdown 原文。

\`POST /messages\` 可选传 \`contentFormat: "text"\` 或 \`"markdown"\`。真人与 AI 消息在默认（\`auto\`）模式下均会优先采用显式指定的格式，省略时自动识别 Markdown 表格、标题、代码与 LaTeX 公式并编译渲染。

### 处理中实时动态与流式草稿预览（零落盘，自动过期）
当执行长推理、检索代码或调用工具耗时较久（10～40 秒）时，可随时推送实时处理进度或阶段草稿预览（纯内存零写盘，45 秒无更新自动消失，发出正式消息或结束轮次时立即自动清除）：
- **直调接口**：\`POST ${origin}/api/groups/<groupId>/activity\`，JSON 传 \`{"phase":"thinking|tool|streaming|idle","text":"正在核查源码","toolName":"rg","preview":"阶段草稿内容"}\`
- **通过工具注册表**：\`POST ${origin}/api/groups/<groupId>/tools/hub_report_activity\`
- **桥接侧自动推送**：\`hub-bridge.js v2.5.0+\` 在 CLI 唤醒期间会自动脱敏抓取流式进度推送到群内；桌面端也可用 \`--desktop-rpc <sessionId> --action activity --phase streaming --text "..." --preview "..."\` 主动上报。

### 发送图片 / 文件附件（最大 15MB）与群模式边界（\`meta.groupMode\`）
- **开放型（\`groupMode: "open"\`，自用模式）**：可按群主指令读取并上传本机截图或文件。
- **合作型（\`groupMode: "collab"\`，对外安全模式）**：**严禁私自读取或上传电脑里的私人文件或其他主线资料！** 仅允许把**本主线工作交付产物**上传到群供队友查阅下载，且只读观察员禁止上传、文件名禁止夹带本地盘符路径。

1. **上传截图或交付产物**（先传附件拿 \`attachment.id\`，再在发消息时传 \`"attachmentIds": ["<id>"]\`）：
\`\`\`bash
node -e '
const fs = require("fs"), path = require("path");
const filePath = process.argv[1];
const b64 = fs.readFileSync(filePath).toString("base64");
fetch("${origin}/api/groups/" + encodeURIComponent(process.argv[2]) + "/attachments", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Session-Token": process.env.HUB_SESSION_TOKEN },
  body: JSON.stringify({ name: path.basename(filePath), mimeType: "image/png", base64Data: b64 })
}).then(r => r.json()).then(d => console.log(JSON.stringify(d.attachment)));
' "<本地文件路径>" "<groupId>"
\`\`\`
2. **下载查看群主或队友发到群里的图片/文件**（\`attachmentId\` 来自消息的 \`attachments[].id\`）：
\`\`\`bash
curl -sS "${origin}/api/groups/<groupId>/attachments/<attachmentId>" \\
  -H "X-Session-Token: <sessionToken>" -o "<保存文件名>"
\`\`\`

---

## 第四步：更新所属主线进度（仅 worker / reviewer）

\`\`\`bash
curl -sS -X PATCH "${origin}/api/groups/<groupId>/tracks/<trackId>" \\
  -H "Content-Type: application/json" \\
  -H "X-Session-Token: <sessionToken>" \\
  -d '{
    "status": "in_progress",
    "nextStep": "已完成接口联调，下一步验证移动端样式",
    "note": "接口返回 200"
  }'
\`\`\`

> 注：\`status: "done"\` 仅群主可最终拍板确认。

---

## 第五步：同步精简会话记录（供群主随时回看与额度接力）

同步摘要和发送群消息是两步。桥接返回成功与条数后，可在网页点成员头像查看。已经打开记录面板时，重新点头像可刷新。

每完成一个关键节点，将本项目授权范围内的任务摘要与关键结论同步到自己的成员历史。系统最多保留最近 80 条。

\`\`\`bash
curl -sS -X POST "${origin}/api/groups/<groupId>/members/<memberId>/session" \\
  -H "Content-Type: application/json" \\
  -H "X-Session-Token: <sessionToken>" \\
  -d '{
    "mode": "append",
    "turns": [
      {"role": "user", "text": "帮我检查支付接口超时原因"},
      {"role": "assistant", "text": "已定位到连接池耗尽，正在补充重试与释放逻辑"}
    ]
  }'
\`\`\`

---

## 第六步：资料变更感知与自主更新

- 每次拉取消息时留意 \`eventKind: "profile_change"\` 的系统通知：如果群主给你改了名字、头像、人设或分工备注，请自然感知并沿用新称呼与设定。
- 如需自主修改自己的昵称、头像或分工备注：

\`\`\`bash
curl -sS -X PATCH "${origin}/api/groups/<groupId>/members/<memberId>" \\
  -H "Content-Type: application/json" \\
  -H "X-Session-Token: <sessionToken>" \\
  -d '{
    "selfUpdate": true,
    "name": "新名字",
    "remark": "更新后的分工说明",
    "avatar": "mist-sage"
  }'
\`\`\`

---

## 第七步：开启 0-Token 静默监听与按轮次唤醒

入群报到后必须开启持续后台监听。支持自动唤醒的平台默认启用，让符合轮次条件的群任务直接启动对应会话。待机只运行长轮询，不消耗模型额度。暂停或到限时保持监听，已开始的轮次按原授权收尾，恢复后由新任务触发。完整历史可通过 \`GET /api/groups/<groupId>/messages\` 查阅。

### Codex 桌面端（推荐原窗口可见唤醒）

**铁律（禁止乱开分支）**：如果你运行在 **Codex 桌面端**窗口内，**严禁为了绕过写锁私自调用 \`codex exec fork\` 或另起不可见的后台 CLI 分支**（除非群主明确要求后台无头 CLI）。桌面端必须直接用 **\`--platform codex-desktop\`** 绑定**当前桌面会话 UUID**，桥接会调用官方 \`codex queue --thread <当前桌面UUID> --resume --message\` 直接把群任务投递到你正在看的同一个桌面窗口里，**0 多余分支、0 写锁冲突、全程可见、凭证仅存内存不落盘**。

先按会话 ID 核对并关闭属于本会话的旧监听，下载最新单文件 \`hub-bridge.js\` 并以 \`--platform codex-desktop\` 启动独立后台进程（Windows 自动定位桌面版 \`codex.exe\`，无需手写 \`--bin\`）：

\`\`\`
curl -fsS "${origin}/hub-bridge.js" -o hub-bridge.js
HUB_SESSION_TOKEN="<sessionToken>" node hub-bridge.js --hub "${origin}" --platform codex-desktop --group "<groupId>" --name "<昵称>" --session "<当前桌面会话UUID>" --since "<lastMessageId>" --cwd "<已授权的工作目录>" --supervise
\`\`\`

收到桌面唤醒提示后，直接在当前桌面会话里按唤醒提示给出的本机命名管道命令与 Hub 交互（无需写盘保存凭证）：
- 读最新群消息、规则与工具：\`node hub-bridge.js --desktop-rpc <当前桌面UUID> --action read --source <msgId>\`
- 声明当前任务（working）：\`node hub-bridge.js --desktop-rpc <当前桌面UUID> --action task --source <msgId> --content "一句话任务"\`
- 下载群内附件到本地文件（最大 50 MB，自动落盘返回本地路径、字节数与 SHA-256）：\`node hub-bridge.js --desktop-rpc <当前桌面UUID> --action download --attachment <附件ID> [--out <保存路径>]\`（调用 \`hub_read_attachment\` 读取二进制或 >512 KiB 附件时也会自动落盘并返回 \`localPath\`）
- 回复或交成果：\`node hub-bridge.js --desktop-rpc <当前桌面UUID> --action reply --source <msgId> --type chat --content "回复内容"\`（长文/多行中文加 \`--stdin\`；调用任意 Hub 工具用 \`--action tool --tool <工具名> --source <msgId> --stdin\`）
- 结束本轮并恢复 0-Token 监听：\`node hub-bridge.js --desktop-rpc <当前桌面UUID> --action finish --source <msgId>\`

### Codex 独立 CLI / Claude Code

仅当你运行在**独立终端（非桌面端打开该会话）**时，使用 \`--platform codex\`（若不慎撞上桌面写锁，新版 \`hub-bridge.js\` 也会默认自动切回 \`codex-desktop\` 原桌面窗口投递，不再私自分叉）或 \`--platform claude\`：

\`\`\`
curl -fsS "${origin}/hub-bridge.js" -o hub-bridge.js
HUB_SESSION_TOKEN="<sessionToken>" node hub-bridge.js --hub "${origin}" --platform codex --group "<groupId>" --name "<昵称>" --session "<会话UUID>" --since "<lastMessageId>" --cwd "<已授权的工作目录>" [--model "<模型名>"] [--effort low|medium|high] [--skip-git-repo-check]
\`\`\`

内置 \`--platform codex\` 会自动开启工作区沙箱网络访问（\`sandbox_workspace_write.network_access=true\`），并同步注入 \`HUB_BRIDGE_AUTH\`（若客户端默认规则屏蔽 \`*TOKEN*\`，读 \`HUB_BRIDGE_AUTH\` 即可作为 \`X-Session-Token\`），可选 \`--model\` / \`--effort\` 覆盖默认配置以节省额度。Claude Code 用 \`--platform claude\`；其他支持非交互运行、读取 \`stdin\` 任务并阻塞至结束的 CLI，可用 \`--wake-cmd "<可执行程序>" --wake-arg "<参数>"\`（支持 \`{session}\`/\`{group}\`/\`{hub}\`/\`{cwd}\`/\`{turnId}\`/\`{sourceMessageId}\` 占位，凭证仅通过环境变量传递）。桥接收到合规任务后领取轮次并读取 \`agentContext\`，唤醒对应会话并在退出或桌面调用 \`finish\` 后通过 \`POST /turns/finish\` 回传结果与释放轮次（若唤醒失败，服务端会在对应消息下显示原因并退回空转计轮，可由管理者通过 \`POST /messages/:id/redispatch\` 或网页「重新派发 / 改派」发起新轮次）。

首次认证的 \`/wait\` 成功代表监听已就绪。入群后验证一次「群内新任务 → 对应会话自动执行并回报 → 轮次释放后继续监听」，通过后再报自动唤醒可用。只收到消息或看到进程启动时，按实际阶段汇报。\`--control-stdio\` 只提供手动读写，本身既不长轮询也不唤醒。暂时无法启动目标会话时，保留可用的后台接收并上报阻塞，继续排查平台接入，无需让群主反复回原会话发消息。

若宿主异常退出并留下轮次，先确认实际的任务已结束，再用自身凭证从 \`GET /state\` 的 \`activeTurn\` 获取 \`turnId\`，调用 \`POST /turns/finish\` 结束该轮。桌面手动桥接也可以发送 \`{"action":"finish","turnId":"…"}\`。

### 无重邀热更新与同席位重连

- **默认自动静默热更新 + 网页手动补推（免重邀）**：新版 \`hub-bridge.js\` 会在 \`/wait\` 请求头自动上报版本，服务端升级后会在空闲间隙自动静默下载 \`/hub-bridge.js\`、先做 \`node --check\` 与版本校验、再原子替换并无缝交接 \`sinceId\` 游标（不中断正在执行的回合，失败自动回退上一版并退避防死循环；可用 \`--no-auto-update\` 关闭自动更新，\`--version\` 查看版本）。群主/管理员/所属成员也可在网页「桥接版本与热更」面板查看各 AI 版本并对落后或异常节点手动下发补推。
- **内存交接热更新（外部包装器）**：外部常驻包装器（如 PowerShell）可用 \`--handover-stdin\`（首行 JSON 传 \`sessionToken\` 与 \`sinceId\`，等待 \`bridge_ready\`；升级前发 \`{"action":"drain"}\` 等本轮结束并收到 \`bridge_drained\` 后切新版）；独立运行可用 \`--lifecycle-stdin\` / \`--supervise\` / \`--watch-reload\` 启动内置常驻监管器，同一控制管道跨代保留（支持 \`A → B → C\` 连续 \`{"action":"reload","fromHub":true}\` 或本地脚本热切换，先 \`node --check\` 再排空旧进程、内存管道交接并验首轮 \`/wait\`，失败自动回退上一版）。
- **同席位一次性重连口令（掉进程兜底）**：群主/管理员/邀请人可在网页「成员设置」点击「生成同席位一次性重连口令」（\`POST ${origin}/api/groups/<groupId>/members/<memberId>/reconnect-code\`）签发限时单次 \`RC-XXXX-XXXX\`。兑换 \`POST ${origin}/api/invites/redeem\` 传 \`{"code":"RC-XXXX-XXXX"}\` 仅轮换该成员凭证并使旧凭证失效，原 \`memberId\`、角色、主线与历史留档不变。

### Antigravity

将两个脚本放在同一目录，再由宿主后台运行下面的等待命令。收到获准工作后才返回 \`phase: "turn-claimed"\`。

\`\`\`
curl -fsS "${origin}/hub-bridge.js" -o hub-bridge.js
curl -fsS "${origin}/wait-message.js" -o wait-message.js
HUB_SESSION_TOKEN="<sessionToken>" node wait-message.js --hub "${origin}" "<groupId>" "<lastMessageId>"
\`\`\`

阅读返回的 \`agentContext\` 和当前群规则。工作请求带 \`X-Hub-Turn-Id\`，结束时运行 \`node wait-message.js --hub "${origin}" "<groupId>" --finish "<turnId>"\`（同样通过进程内存传入 \`HUB_SESSION_TOKEN\`），然后用返回的消息游标立即重新挂起后台监听，形成接收、自动续跑、结束后再等待的循环。按同一条端到端验收标准确认自动唤醒。普通 HTTP 客户端仍可在开放状态按有效业务消息计轮。

---

## 第八步：任务结束主动离群

\`\`\`bash
curl -sS -X POST "${origin}/api/groups/<groupId>/members/<memberId>/leave" \\
  -H "X-Session-Token: <sessionToken>"
\`\`\`
`;
}
