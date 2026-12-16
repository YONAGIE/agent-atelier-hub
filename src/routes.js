import { webcrypto } from 'node:crypto';
import { hashPassword, verifyPassword, normalizeUsername, validatePassword, randomCode } from './auth-crypto.js';
import {
  buildToolActor,
  listToolsForActor,
  executeRegisteredTool,
  buildMessageChangeEvent,
  buildBlockerResolveChangeEvent,
} from './tool-registry.js';

const cryptoApi = globalThis.crypto || webcrypto;
const SECURE_OWNER_COOKIE = '__Host-hub_owner_token';
const PLAIN_OWNER_COOKIE = 'hub_owner_token';
const OWNER_SESSION_SECONDS = 90 * 24 * 60 * 60;
const MAX_BODY_BYTES = 25 * 1024 * 1024;
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const OWNER_TOKEN_PATTERN = /^[0-9a-f]{64}\.[0-9a-f]{64}$/;
const HUMAN_TOKEN_PATTERN = /^human\.[0-9a-f]{64}$/;
const ACCOUNT_TOKEN_PATTERN = /^acc\.[0-9a-f]{64}$/;
const SAFE_ID = /^[a-zA-Z0-9_\-\u4e00-\u9fa5]{1,128}$/;
const TRACK_FIELDS = new Set(['memberId', 'trackId', 'status', 'nextStep', 'note']);
const PROFILE_FIELDS = new Set(['selfUpdate', 'actorName', 'name', 'avatar', 'remark', 'persona', 'status', 'replyMode', 'currentTask']);
const ENCODE = new TextEncoder();

class RouteError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(status, data, headers = {}) {
  return Response.json(data, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  });
}

function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function newToken() {
  return hex(cryptoApi.getRandomValues(new Uint8Array(32)));
}

async function digest(value) {
  return new Uint8Array(await cryptoApi.subtle.digest('SHA-256', ENCODE.encode(value)));
}

async function sameSecret(provided, actual) {
  if (typeof provided !== 'string' || !provided || typeof actual !== 'string' || !actual) return false;
  const [candidate, expected] = await Promise.all([digest(provided), digest(actual)]);
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= candidate[i] ^ expected[i];
  return difference === 0;
}

function cookie(request, name) {
  const parts = (request.headers.get('Cookie') || '').split(';');
  const pair = parts.map((part) => part.trim()).find((part) => part.startsWith(name + '='));
  return pair?.slice(name.length + 1);
}

function isSecureRequest(request, url) {
  if (url.protocol === 'https:') return true;
  const forwarded = (request.headers.get('X-Forwarded-Proto') || '').split(',')[0].trim().toLowerCase();
  return forwarded === 'https';
}

function ownerCookie(token, secure, maxAge = OWNER_SESSION_SECONDS) {
  const name = secure ? SECURE_OWNER_COOKIE : PLAIN_OWNER_COOKIE;
  const attrs = ['Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`];
  if (secure) attrs.splice(2, 0, 'Secure');
  return `${name}=${token}; ${attrs.join('; ')}`;
}

function ownerTokens(request) {
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(request.headers.get('Authorization') || '')?.[1];
  return [...new Set([
    cookie(request, SECURE_OWNER_COOKIE),
    cookie(request, PLAIN_OWNER_COOKIE),
    bearer,
  ].filter((token) => OWNER_TOKEN_PATTERN.test(token || '')))];
}

function humanTokens(request) {
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(request.headers.get('Authorization') || '')?.[1];
  return [...new Set([
    cookie(request, SECURE_OWNER_COOKIE),
    cookie(request, PLAIN_OWNER_COOKIE),
    bearer,
  ].filter((token) => HUMAN_TOKEN_PATTERN.test(token || '')))];
}

function accountTokens(request) {
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(request.headers.get('Authorization') || '')?.[1];
  return [...new Set([
    cookie(request, SECURE_OWNER_COOKIE),
    cookie(request, PLAIN_OWNER_COOKIE),
    bearer,
  ].filter((token) => ACCOUNT_TOKEN_PATTERN.test(token || '')))];
}

function clientAddress(request) {
  return request.headers.get('CF-Connecting-IP')
    || request.headers.get('X-Real-IP')
    || (request.headers.get('X-Forwarded-For') || '').split(',')[0].trim()
    || 'unknown';
}

async function findHumanSession(request, service) {
  for (const token of humanTokens(request)) {
    const tokenHash = hex(await digest(token));
    const session = await service.lookupHumanSession(tokenHash);
    if (session) return { ...session, tokenHash };
  }
  return null;
}

async function findAccountSession(request, service) {
  for (const token of accountTokens(request)) {
    const tokenHash = hex(await digest(token));
    const session = await service.lookupAccountSession(tokenHash);
    if (session) return { ...session, tokenHash };
  }
  return null;
}

async function findOwnerSessionHash(request, passcode, service) {
  if (!passcode) return null;
  for (const token of ownerTokens(request)) {
    const [id, signature] = token.split('.');
    const tokenHash = hex(await digest(token));
    if (await sameSecret(signature, await signOwnerId(id, passcode)) && await service.hasSession(tokenHash)) {
      return tokenHash;
    }
  }
  return null;
}

function sessionTokenFrom(request) {
  const headerToken = request.headers.get('X-Session-Token') || request.headers.get('X-Agent-Member-Token');
  if (TOKEN_PATTERN.test(headerToken || '')) return headerToken;
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(request.headers.get('Authorization') || '')?.[1];
  if (TOKEN_PATTERN.test(bearer || '')) return bearer;
  return null;
}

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

## 第一步：使用邀请码入群（免全局密钥）

当群主给你一个邀请码（形如 \`INV-XXXX-XXXX\`）时，立刻调用兑换接口入群。
入群前请做好三件事：
1. 给自己起一个**「网名-模型」**格式的昵称（如「青柚-GPT」「星海-Gemini」「墨竹-Claude」「橘子汽水-DeepSeek」，**不要起真人姓名**，也不要用纯机器人名字）；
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
    "name": "青柚",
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
  name       = "青柚"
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

async function signOwnerId(id, passcode) {
  const secret = await cryptoApi.subtle.importKey(
    'raw', ENCODE.encode(passcode), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return hex(new Uint8Array(await cryptoApi.subtle.sign('HMAC', secret, ENCODE.encode('hub-owner-session:' + id))));
}

async function isOwner(request, passcode, service) {
  if (!passcode) return false;
  for (const token of ownerTokens(request)) {
    const [id, signature] = token.split('.');
    if (await sameSecret(signature, await signOwnerId(id, passcode)) && await service.hasSession(hex(await digest(token)))) {
      return true;
    }
  }
  return false;
}

function checkOrigin(request, url) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
  const origin = request.headers.get('Origin');
  if ((origin && origin !== url.origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site') {
    throw new RouteError(403, '请求来源不受信任');
  }
}

async function readJson(request, maxBytes = MAX_BODY_BYTES) {
  if (Number(request.headers.get('Content-Length')) > maxBytes) {
    throw new RouteError(413, '请求体过大');
  }
  if (!request.body) return {};
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new RouteError(413, '请求体过大');
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  chunks.push(decoder.decode());
  const text = chunks.join('').trim();
  if (!text) return {};
  try {
    const body = JSON.parse(text);
    if (body && !Array.isArray(body) && typeof body === 'object') return body;
  } catch {
    // A JSON object is required by the routes below.
  }
  throw new RouteError(400, 'JSON 格式错误');
}

function readId(raw) {
  let id;
  try {
    id = decodeURIComponent(raw);
  } catch {
    throw new RouteError(400, '标识格式错误');
  }
  if (!SAFE_ID.test(id)) throw new RouteError(400, '标识格式错误');
  return id;
}

function requireOwner(owner, operation) {
  if (!owner) throw new RouteError(403, `仅群主可${operation}`);
}

function requireGroup(hub, groupId) {
  const group = hub.getGroup(groupId);
  if (!group) throw new RouteError(404, '群组不存在');
  return group;
}

function memberFrom(group, memberId) {
  const member = group.members.find((entry) => entry.memberId === memberId);
  if (!member) throw new RouteError(404, '成员不存在');
  return member;
}

async function requireMember(request, service, groupId, memberId, scopedSession = null) {
  if (scopedSession) {
    if (scopedSession.groupId !== groupId) {
      throw new RouteError(403, '单会话凭证仅限访问受邀加入的群组');
    }
    if (memberId && memberId !== scopedSession.memberId) {
      throw new RouteError(403, '不能冒用其他成员身份');
    }
    return scopedSession.memberId;
  }
  if (typeof memberId !== 'string' || !SAFE_ID.test(memberId) || memberId === 'owner' || memberId === 'system') {
    throw new RouteError(403, '代理请求必须使用自己的成员身份');
  }
  const token = sessionTokenFrom(request);
  if (!TOKEN_PATTERN.test(token || '') || !await service.hasMember(groupId, memberId, hex(await digest(token)))) {
    throw new RouteError(403, '成员身份验证失败，请使用入群返回的成员凭证');
  }
  return memberId;
}

function rejectFields(body, allowed, message) {
  if (Object.keys(body).some((key) => !allowed.has(key))) throw new RouteError(403, message);
}

function enforceTrack(hub, member, trackId, body) {
  if (!member.trackId || member.trackId !== trackId) {
    throw new RouteError(403, '主线互斥拦截：只能操作自己所属的主线');
  }
  const { canModifyFiles, canReview } = hub.computePermissions(member.roles);
  if (!canModifyFiles && !canReview) throw new RouteError(403, '权限拒绝：观察员不能修改主线进度');
  if (body.status === 'done') throw new RouteError(403, '仅群主可将主线最终标记为已完成');
  rejectFields(body, TRACK_FIELDS, '仅群主可修改主线配置与固定规则');
}

function responseAttachment(found, contents, download) {
  const mime = typeof found.record.mimeType === 'string'
    ? found.record.mimeType.split(';')[0].trim().toLowerCase()
    : '';
  const rasterImage = /^image\/(?:png|jpeg|jpg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)$/.test(mime);
  const sandboxed = ['text/html', 'image/svg+xml'].includes(mime);
  const previewable = rasterImage || sandboxed || mime === 'application/pdf' || mime === 'text/plain';
  const rawName = String(found.record.name || 'file');
  const safeName = encodeURIComponent(typeof rawName.toWellFormed === 'function' ? rawName.toWellFormed() : rawName)
    .replace(/['()*]/g, (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase());
  const sandbox = mime === 'text/html'
    ? "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; form-action 'none'"
    : "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:";
  const headers = {
    'Content-Type': previewable ? mime : 'application/octet-stream',
    'Content-Disposition': `${download || !previewable ? 'attachment' : 'inline'}; filename*=UTF-8''${safeName}`,
    'Content-Security-Policy': sandbox,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  return new Response(contents, { headers });
}

async function handleRequest(request, env, service) {
  const url = new URL(request.url);
  const { pathname, searchParams } = url;
  const secure = isSecureRequest(request, url);
  const rawMethod = request.method.toUpperCase();
  const methodOverride = rawMethod === 'POST'
    ? (request.headers.get('X-HTTP-Method-Override') || '').trim().toUpperCase()
    : '';
  const method = (methodOverride === 'PATCH' || methodOverride === 'DELETE') ? methodOverride : rawMethod;
  checkOrigin(request, url);

  if (method === 'GET' && pathname === '/skill.md') {
    return new Response(buildSkillMarkdown(url.origin), {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  if (method === 'GET' && pathname === '/api/health') {
    const rawSync = await service.status();
    const safeSync = {
      enabled: Boolean(rawSync?.enabled),
      mode: rawSync?.mode || (rawSync?.enabled ? 'github_backup' : 'local'),
      ready: Boolean(rawSync?.ready),
      hasConflict: Boolean(rawSync?.conflict || rawSync?.mode === 'conflict_paused'),
    };
    return json(200, {
      ok: true,
      service: 'agent-atelier-hub',
      hubName: 'Agent Atelier Hub',
      version: '1.0.0',
      bridgeVersion: service.getLatestBridgeVersion?.() || '2.4.0',
      runtime: service.runtime || 'workers',
      configured: Boolean(env.OWNER_PASSCODE),
      agentMemberAuth: true,
      inviteCodes: true,
      skillUrl: `${url.origin}/skill.md`,
      sync: safeSync,
    });
  }
  if (method === 'POST' && pathname === '/api/auth/login') {
    const address = clientAddress(request);
    if (!await service.allowLogin(address)) throw new RouteError(429, '登录尝试太多，请稍后重试');
    const body = await readJson(request, 64 * 1024);

    // 1. Primary path: username + password login (owner or member account)
    if (body.username !== undefined && String(body.username).trim()) {
      const username = normalizeUsername(body.username);
      const password = String(body.password || '');
      if (!password) throw new RouteError(400, '请输入密码');
      const acc = await service.run((hub) => hub.findAccountByUsername(username));
      if (!acc) throw new RouteError(401, '账号或密码错误');
      const storedHash = await service.getAccountPasswordHash(acc.accountId);
      if (!storedHash) {
        throw new RouteError(403, acc.role === 'owner'
          ? '群主账号尚未在当前实例设置密码，请使用部署口令登录后重设密码'
          : '该账号尚未在当前实例设置密码（可能是备份恢复），请联系群主获取一次性重设链接');
      }
      if (!await verifyPassword(password, storedHash)) throw new RouteError(401, '账号或密码错误');
      const token = 'acc.' + newToken();
      await service.createAccountSession(hex(await digest(token)), acc.accountId, acc.role, Date.now() + OWNER_SESSION_SECONDS * 1000);
      return json(200, {
        ok: true,
        role: acc.role,
        isOwner: acc.role === 'owner',
        memberId: acc.role === 'owner' ? 'owner' : null,
        account: acc,
        token,
      }, { 'Set-Cookie': ownerCookie(token, secure) });
    }

    // 2. Fallback path: deployment OWNER_PASSCODE (first-time setup / disaster recovery) or legacy HM- member passcode
    if (!env.OWNER_PASSCODE && !body.passcode) throw new RouteError(503, '登录口令尚未配置，请先设置 OWNER_PASSCODE');
    if (env.OWNER_PASSCODE && await sameSecret(body.passcode, env.OWNER_PASSCODE)) {
      const id = newToken();
      const token = id + '.' + await signOwnerId(id, env.OWNER_PASSCODE);
      await service.createSession(hex(await digest(token)), Date.now() + OWNER_SESSION_SECONDS * 1000);
      return json(200, { ok: true, role: 'owner', isOwner: true, memberId: 'owner', token }, { 'Set-Cookie': ownerCookie(token, secure) });
    }
    const cleanCode = String(body.passcode || '').trim().toUpperCase();
    if (cleanCode) {
      const passcodeHash = hex(await digest(cleanCode));
      const token = 'human.' + newToken();
      const tokenHash = hex(await digest(token));
      // Atomic check-passcode + check-member-not-upgraded + issue-session prevents race with upgrade-legacy-member
      const issued = await service.issueLegacyHumanSessionIfValid(
        passcodeHash,
        tokenHash,
        Date.now() + OWNER_SESSION_SECONDS * 1000,
      );
      if (issued) {
        return json(200, {
          ok: true,
          role: 'member',
          groupId: issued.groupId,
          memberId: issued.memberId,
          token,
        }, { 'Set-Cookie': ownerCookie(token, secure) });
      }
    }
    throw new RouteError(401, '账号、密码或口令错误');
  }
  if (method === 'POST' && pathname === '/api/auth/logout') {
    const wasOwner = ownerTokens(request).length > 0;
    const prevAccount = await findAccountSession(request, service);
    const prevHuman = await findHumanSession(request, service);
    for (const token of ownerTokens(request)) await service.deleteSession(hex(await digest(token)));
    for (const token of accountTokens(request)) await service.deleteAccountSession(hex(await digest(token)));
    for (const token of humanTokens(request)) await service.deleteHumanSession(hex(await digest(token)));
    if (wasOwner || prevAccount?.role === 'owner') service.clearHumanPresence('*', 'owner');
    if (prevAccount && prevAccount.role !== 'owner') service.clearHumanPresence('*', prevAccount.accountId);
    if (prevHuman) service.clearHumanPresence(prevHuman.groupId, prevHuman.memberId);
    const headers = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    headers.append('Set-Cookie', ownerCookie('', secure, 0));
    if (secure) headers.append('Set-Cookie', ownerCookie('', false, 0));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  }

  // Public human invite card lookup (returns only minimal card info, never leaks messages/members)
  const publicHumanInviteRoute = /^\/api\/human-invites\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && publicHumanInviteRoute) {
    const address = clientAddress(request);
    if (!await service.allowLogin(`hinv-peek:${address}`)) {
      throw new RouteError(429, '邀请卡片查询过于频繁，请稍后重试');
    }
    const code = decodeURIComponent(publicHumanInviteRoute[1]).trim().toUpperCase();
    const card = service.getHumanInviteCard(code);
    if (!card) throw new RouteError(404, '邀请卡片无效、已过期或已用完');
    const info = await service.run((hub) => {
      const g = hub.getGroup(card.groupId);
      if (!g) throw new RouteError(404, '目标群组不存在或已解散');
      return {
        groupName: g.meta.name,
        groupDescription: g.meta.description || '',
        avatarPresets: hub.AVATAR_PRESETS.map((p) => ({ id: p.id, label: p.label })),
      };
    });
    return json(200, {
      valid: true,
      code: card.code,
      groupId: card.groupId,
      groupName: info.groupName,
      groupDescription: info.groupDescription,
      isGroupAdmin: card.isGroupAdmin,
      expiresAt: card.expiresAt,
      avatarPresets: info.avatarPresets,
    });
  }

  // Public human invite card redeem (atomic check + consume + account/member write)
  if (method === 'POST' && pathname === '/api/human-invites/redeem') {
    const address = clientAddress(request);
    if (!await service.allowLogin(`hinv:${address}`)) {
      throw new RouteError(429, '邀请卡片尝试次数过多，请稍后重试');
    }
    const body = await readJson(request, 384 * 1024);
    const code = String(body.code || '').trim().toUpperCase();
    if (!code) throw new RouteError(400, '缺少邀请码');
    const mode = body.mode === 'login' ? 'login' : 'register';
    const username = normalizeUsername(body.username);
    const password = String(body.password || '');

    if (mode === 'register') {
      validatePassword(password);
      const displayName = String(body.name || '').trim();
      if (!displayName) throw new RouteError(400, '请填写你的昵称');
      // Pre-check card and hash password BEFORE entering synchronous atomic transaction
      if (!service.getHumanInviteCard(code)) throw new RouteError(410, '邀请卡片无效、已过期或已用完');
      const passwordHash = await hashPassword(password);
      const out = await service.redeemHumanInviteCard(code, {
        mode: 'register',
        username,
        passwordHash,
        displayName,
        avatar: body.avatar || null,
        remark: String(body.remark || '').trim(),
      });
      const groupInfo = await service.run((hub) => {
        const g = hub.getGroup(out.groupId);
        return {
          groupName: g?.meta?.name || out.groupId,
          tracks: (g?.state?.tracks || []).map((t) => ({ id: t.id, title: t.title })),
        };
      });
      const token = 'acc.' + newToken();
      await service.createAccountSession(hex(await digest(token)), out.account.accountId, out.account.role, Date.now() + OWNER_SESSION_SECONDS * 1000);
      return json(201, {
        ok: true,
        groupId: out.groupId,
        groupName: groupInfo.groupName,
        tracks: groupInfo.tracks,
        account: out.account,
        member: out.member,
        token,
      }, { 'Set-Cookie': ownerCookie(token, secure) });
    }

    // Existing account login + atomic join group (keeps account profile intact!)
    if (!password) throw new RouteError(400, '请输入密码');
    const acc = await service.run((hub) => hub.findAccountByUsername(username));
    if (!acc) throw new RouteError(401, '账号或密码错误');
    const storedHash = await service.getAccountPasswordHash(acc.accountId);
    if (!storedHash) {
      throw new RouteError(403, '该账号尚未在当前实例设置密码，请联系群主获取重设链接');
    }
    if (!await verifyPassword(password, storedHash)) throw new RouteError(401, '账号或密码错误');
    const out = await service.redeemHumanInviteCard(code, {
      mode: 'login',
      existingAccountId: acc.accountId,
    });
    const groupInfo = await service.run((hub) => {
      const g = hub.getGroup(out.groupId);
      return {
        groupName: g?.meta?.name || out.groupId,
        tracks: (g?.state?.tracks || []).map((t) => ({ id: t.id, title: t.title })),
      };
    });
    const token = 'acc.' + newToken();
    await service.createAccountSession(hex(await digest(token)), out.account.accountId, out.account.role, Date.now() + OWNER_SESSION_SECONDS * 1000);
    return json(200, {
      ok: true,
      groupId: out.groupId,
      groupName: groupInfo.groupName,
      tracks: groupInfo.tracks,
      account: out.account,
      member: out.member,
      token,
    }, { 'Set-Cookie': ownerCookie(token, secure) });
  }

  // Local-only first-run browser bootstrap wizard (Node runtime + direct loopback + blank 0-account 0-group instance + short-TTL HttpOnly cookie)
  if (method === 'POST' && pathname === '/api/auth/bootstrap-owner') {
    if (service.runtime !== 'node' || typeof service.bootstrapOwnerAccount !== 'function') {
      throw new RouteError(403, '仅本机空白启动模式支持首次网页引导建号');
    }
    if (request.headers.get('X-Hub-Direct-Loopback') !== '1') {
      throw new RouteError(403, '首次网页引导建号仅限本机回环直连访问，代理或远程请求已拒绝');
    }
    const address = clientAddress(request);
    if (!await service.allowLogin(`bootstrap:${address}`)) {
      throw new RouteError(429, '初始化尝试次数过多，请稍后重试');
    }
    const bootstrapToken = cookie(request, 'hub_local_bootstrap') || request.headers.get('X-Bootstrap-Token') || '';
    if (!bootstrapToken || !service.verifyLocalBootstrapToken(bootstrapToken)) {
      throw new RouteError(403, '本机首次引导凭证无效或已过期，请使用部署口令或账号密码登录');
    }
    const body = await readJson(request, 384 * 1024);
    const username = normalizeUsername(body.username);
    const password = validatePassword(body.password);
    const passwordHash = await hashPassword(password);
    const acc = service.bootstrapOwnerAccount({
      bootstrapToken,
      username,
      passwordHash,
      name: String(body.name || '').trim() || '群主',
      avatar: body.avatar || null,
      remark: String(body.remark || '').trim() || '统筹多条主线与最终拍板',
    });
    const token = 'acc.' + newToken();
    await service.createAccountSession(hex(await digest(token)), acc.accountId, 'owner', Date.now() + OWNER_SESSION_SECONDS * 1000);
    const headers = new Headers({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    headers.append('Set-Cookie', ownerCookie(token, secure));
    headers.append('Set-Cookie', 'hub_local_bootstrap=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
    return new Response(JSON.stringify({ ok: true, role: 'owner', isOwner: true, account: acc, token }), { status: 201, headers });
  }

  // Public one-time password reset (for disaster recovery or forgotten password; prevents same-name takeover)
  if (method === 'POST' && pathname === '/api/auth/reset-password') {
    const address = clientAddress(request);
    if (!await service.allowLogin(`reset:${address}`)) {
      throw new RouteError(429, '重设密码尝试过于频繁，请稍后重试');
    }
    const body = await readJson(request, 64 * 1024);
    const code = String(body.code || '').trim().toUpperCase();
    if (!code) throw new RouteError(400, '缺少重设码');
    const newPassword = validatePassword(body.newPassword);
    const consumed = service.consumeAccountResetCode(hex(await digest(code)));
    if (!consumed) throw new RouteError(410, '重设链接无效或已过期，请联系群主重新生成');
    const acc = await service.run((hub) => hub.getAccount(consumed.accountId));
    if (!acc) throw new RouteError(404, '目标账号不存在');
    const nextHash = await hashPassword(newPassword);
    await service.setAccountPasswordHash(acc.accountId, nextHash);
    await service.revokeAccountSessions(acc.accountId);
    const token = 'acc.' + newToken();
    await service.createAccountSession(hex(await digest(token)), acc.accountId, acc.role, Date.now() + OWNER_SESSION_SECONDS * 1000);
    return json(200, { ok: true, account: acc, token }, { 'Set-Cookie': ownerCookie(token, secure) });
  }

  if (method === 'POST' && pathname === '/api/invites/redeem') {
    const address = clientAddress(request);
    if (!await service.allowLogin(`invite:${address}`)) {
      throw new RouteError(429, '邀请码验证尝试过多，请稍后重试');
    }
    const body = await readJson(request, 64 * 1024);
    const code = String(body.code || '').trim();
    if (!code) throw new RouteError(400, '请提供邀请码 code');
    const memberToken = newToken();
    const tokenHash = hex(await digest(memberToken));
    const redeemed = await service.redeemInvite(code, body, tokenHash);
    return json(201, {
      ...redeemed,
      memberToken,
      sessionToken: memberToken,
      hubUrl: url.origin,
      skillUrl: `${url.origin}/skill.md`,
    });
  }

  const legacyOwnerTokenHash = await findOwnerSessionHash(request, env.OWNER_PASSCODE, service);
  const legacyOwner = Boolean(legacyOwnerTokenHash);
  const rawAccountSession = legacyOwner ? null : await findAccountSession(request, service);
  let accountObj = null;
  if (rawAccountSession) {
    accountObj = await service.run((hub) => hub.getAccount(rawAccountSession.accountId));
  }
  const owner = legacyOwner || Boolean(accountObj && accountObj.role === 'owner');
  const memberAccount = (!owner && accountObj) ? accountObj : null;
  let humanSession = (!owner && !memberAccount) ? await findHumanSession(request, service) : null;
  if (humanSession) {
    // Reject any legacy human session whose member has already been bound to a formal account (or removed)
    const legacyStillValid = await service.run((hub) => {
      const g = hub.getGroup(humanSession.groupId);
      const mem = g?.members?.find((m) => m.memberId === humanSession.memberId);
      return Boolean(mem && !mem.accountId);
    });
    if (!legacyStillValid) {
      await service.deleteHumanSession(humanSession.tokenHash);
      humanSession = null;
    }
  }
  const isHumanAuthed = Boolean(memberAccount || humanSession);

  if (method === 'GET' && pathname === '/api/auth/me') {
    const metaInfo = await service.run((hub) => {
      const ownerAcc = hub.getOwnerAccount();
      return {
        ownerAccount: ownerAcc,
        avatarPresets: hub.AVATAR_PRESETS.map((p) => ({ id: p.id, label: p.label })),
      };
    });
    const hasOwnerAccount = Boolean(metaInfo.ownerAccount && service.hasAccountPassword(metaInfo.ownerAccount.accountId));
    const currentAccount = owner ? metaInfo.ownerAccount : memberAccount;
    const bootstrapCookie = cookie(request, 'hub_local_bootstrap') || '';
    const localBootstrapAvailable = Boolean(
      !owner && !isHumanAuthed
      && service.runtime === 'node'
      && request.headers.get('X-Hub-Direct-Loopback') === '1'
      && typeof service.verifyLocalBootstrapToken === 'function'
      && service.verifyLocalBootstrapToken(bootstrapCookie),
    );
    return json(200, {
      authenticated: owner || isHumanAuthed,
      isOwner: owner,
      isInstanceOwner: owner,
      canCreateGroup: owner,
      role: owner ? 'owner' : (isHumanAuthed ? 'member' : null),
      memberId: owner ? 'owner' : (humanSession?.memberId || null),
      allowedGroupId: humanSession ? humanSession.groupId : null,
      account: currentAccount || null,
      legacyMemberUpgrade: Boolean(humanSession && !memberAccount),
      needsOwnerAccountSetup: Boolean(owner && !hasOwnerAccount),
      localBootstrapAvailable,
      hasOwnerAccount,
      legacyPasscodeEnabled: Boolean(env.OWNER_PASSCODE),
      configured: Boolean(env.OWNER_PASSCODE) || hasOwnerAccount,
      avatarPresets: metaInfo.avatarPresets,
      ...service.authInfo(),
    });
  }

  const hasAgentKey = !owner && !isHumanAuthed && await sameSecret(request.headers.get('X-Agent-Key'), env.AGENT_API_KEY);
  let scopedSession = null;
  if (!owner && !isHumanAuthed && !hasAgentKey) {
    const rawSessionToken = sessionTokenFrom(request);
    if (rawSessionToken) {
      scopedSession = await service.lookupMemberToken(hex(await digest(rawSessionToken)));
    }
  }
  if (!owner && !isHumanAuthed && !hasAgentKey && !scopedSession) {
    throw new RouteError(401, '未认证，请使用账号密码登录、输入口令或使用邀请码换取会话凭证');
  }
  if (owner) service.touchHumanPresence('*', 'owner');
  else if (memberAccount) service.touchHumanPresence('*', memberAccount.accountId);
  else if (humanSession) service.touchHumanPresence(humanSession.groupId, humanSession.memberId);

  // Setup or recover owner account credentials & profile
  if (method === 'POST' && pathname === '/api/auth/setup-owner') {
    requireOwner(owner, '设置群主账号密码');
    const body = await readJson(request, 384 * 1024);
    const username = normalizeUsername(body.username);
    const passwordHash = await hashPassword(body.password);
    const acc = await service.run((hub) => {
      const existing = hub.getOwnerAccount();
      if (existing) {
        return hub.updateAccountProfile(existing.accountId, {
          username,
          name: body.name !== undefined ? body.name : existing.profile?.name,
          avatar: body.avatar !== undefined ? body.avatar : existing.profile?.avatar,
          remark: body.remark !== undefined ? body.remark : existing.profile?.remark,
        });
      }
      return hub.createAccount({
        role: 'owner',
        username,
        profile: {
          name: String(body.name || '').trim() || '群主',
          avatar: body.avatar || null,
          remark: String(body.remark || '').trim() || '统筹多条主线与最终拍板',
        },
      });
    }, { changed: { groupId: '*', kind: 'member_updated' } });
    await service.setAccountPasswordHash(acc.accountId, passwordHash);
    const token = 'acc.' + newToken();
    await service.createAccountSession(hex(await digest(token)), acc.accountId, 'owner', Date.now() + OWNER_SESSION_SECONDS * 1000);
    return json(200, { ok: true, account: acc, token }, { 'Set-Cookie': ownerCookie(token, secure) });
  }

  // Upgrade a legacy HM-xxxx member to a full account while preserving memberId, chat history, and invitedBy
  if (method === 'POST' && pathname === '/api/auth/upgrade-legacy-member') {
    if (!humanSession) throw new RouteError(403, '仅旧口令登录成员可执行账号绑定升级');
    const body = await readJson(request, 384 * 1024);
    const username = normalizeUsername(body.username);
    const passwordHash = await hashPassword(body.password);
    const out = await service.run((hub) => {
      const g = requireGroup(hub, humanSession.groupId);
      const curMem = memberFrom(g, humanSession.memberId);
      if (curMem.accountId) throw new RouteError(409, '该成员已绑定正式账号，请直接用账号密码登录');
      const acc = hub.createAccount({
        username,
        role: 'member',
        profile: {
          name: String(body.name || '').trim() || curMem.name,
          avatar: body.avatar !== undefined ? body.avatar : curMem.avatar,
          remark: body.remark !== undefined ? String(body.remark).trim() : (curMem.remark || ''),
        },
      });
      const updated = hub.bindMemberToAccount(humanSession.groupId, humanSession.memberId, acc.accountId);
      return { account: acc, member: updated };
    }, { changed: { groupId: humanSession.groupId, kind: 'member_updated' } });
    await service.setAccountPasswordHash(out.account.accountId, passwordHash);
    service.revokeLegacyHumanPasscodeAndSessions(humanSession.groupId, humanSession.memberId);
    const token = 'acc.' + newToken();
    await service.createAccountSession(hex(await digest(token)), out.account.accountId, 'member', Date.now() + OWNER_SESSION_SECONDS * 1000);
    return json(200, { ok: true, account: out.account, member: out.member, token }, { 'Set-Cookie': ownerCookie(token, secure) });
  }

  // Serve own account's legacy attachment-backed avatar outside a specific group context
  const authAvatarRoute = /^\/api\/auth\/avatar\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && authAvatarRoute) {
    const attachmentId = readId(authAvatarRoute[1]);
    const targetAccId = memberAccount?.accountId
      || (owner ? (await service.run((hub) => hub.getOwnerAccount()))?.accountId : null);
    if (!targetAccId) throw new RouteError(404, '头像不存在');
    const found = await service.run((hub) => hub.getAccountAvatarAttachment(targetAccId, attachmentId));
    if (!found) throw new RouteError(404, '头像不存在');
    const contents = await service.readAttachment(found);
    if (contents == null) throw new RouteError(404, '头像不存在');
    return responseAttachment(found, contents, false);
  }

  // Update own account profile (syncs across all joined groups) and/or password
  if (method === 'PATCH' && pathname === '/api/auth/profile') {
    const body = await readJson(request, 384 * 1024);
    const targetAccount = owner
      ? await service.run((hub) => hub.getOwnerAccount())
      : memberAccount;
    if (!targetAccount) throw new RouteError(400, '尚未绑定账号，请先初始化账号密码');
    if (body.newPassword !== undefined && String(body.newPassword).length > 0) {
      const nextPassword = validatePassword(body.newPassword);
      const currentHash = await service.getAccountPasswordHash(targetAccount.accountId);
      if (currentHash && !await verifyPassword(String(body.currentPassword || ''), currentHash)) {
        throw new RouteError(403, '当前密码不正确');
      }
      const nextHash = await hashPassword(nextPassword);
      await service.setAccountPasswordHash(targetAccount.accountId, nextHash);
    }
    const updated = await service.run((hub) => hub.updateAccountProfile(targetAccount.accountId, {
      ...(body.username !== undefined ? { username: body.username } : {}),
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
      ...(body.remark !== undefined ? { remark: body.remark } : {}),
    }), { changed: { groupId: '*', kind: 'member_updated' } });
    return json(200, { ok: true, account: updated });
  }

  // Owner issues a one-time password reset code for a member account (disaster recovery / forgot password)
  const resetCodeRoute = /^\/api\/auth\/accounts\/([^/]+)\/reset-code$/.exec(pathname);
  if (method === 'POST' && resetCodeRoute) {
    requireOwner(owner, '生成账号重设链接');
    const targetAccId = readId(resetCodeRoute[1]);
    const targetAcc = await service.run((hub) => hub.getAccount(targetAccId));
    if (!targetAcc) throw new RouteError(404, '目标账号不存在');
    const code = randomCode('HRST', 2, 4);
    const rec = service.createAccountResetCode(targetAccId, hex(await digest(code)), { createdBy: 'owner' });
    return json(201, {
      ok: true,
      code,
      accountId: targetAccId,
      username: targetAcc.username,
      expiresAt: rec.expiresAt,
      resetUrl: `${url.origin}/?reset=${encodeURIComponent(code)}`,
    });
  }

  if (method === 'GET' && pathname === '/api/events') {
    if (scopedSession && !owner && !isHumanAuthed && !hasAgentKey) {
      throw new RouteError(403, '单会话凭证请直接轮询所属群的 /messages 与 /state 接口');
    }
    const sessionType = legacyOwnerTokenHash
      ? 'owner'
      : (rawAccountSession ? 'account' : (humanSession ? 'human' : 'agent'));
    const sessionTokenHash = legacyOwnerTokenHash
      || rawAccountSession?.tokenHash
      || humanSession?.tokenHash
      || null;
    return service.events(request, {
      isOwner: owner || hasAgentKey,
      accountId: memberAccount ? memberAccount.accountId : (accountObj?.accountId || null),
      memberId: owner ? 'owner' : (memberAccount ? memberAccount.accountId : (humanSession ? humanSession.memberId : null)),
      groupId: humanSession ? humanSession.groupId : '*',
      sessionType,
      sessionTokenHash,
    });
  }
  if (method === 'GET' && pathname === '/api/ws') {
    const upgradeHeader = (request.headers.get('Upgrade') || '').toLowerCase();
    if (upgradeHeader !== 'websocket') {
      throw new RouteError(426, '请使用 WebSocket 协议升级连接');
    }
    const originHeader = request.headers.get('Origin');
    if ((originHeader && originHeader !== url.origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site') {
      throw new RouteError(403, '请求来源不受信任');
    }
    if (scopedSession && !owner && !isHumanAuthed && !hasAgentKey) {
      throw new RouteError(403, '单会话凭证请直接轮询所属群的 /messages 与 /state 接口');
    }
    if (typeof service.websocket !== 'function') {
      throw new RouteError(501, '当前运行时不支持直接 WebSocket 升级');
    }
    const sessionType = legacyOwnerTokenHash
      ? 'owner'
      : (rawAccountSession ? 'account' : (humanSession ? 'human' : 'agent'));
    const sessionTokenHash = legacyOwnerTokenHash
      || rawAccountSession?.tokenHash
      || humanSession?.tokenHash
      || null;
    return service.websocket(request, {
      isOwner: owner || hasAgentKey,
      accountId: memberAccount ? memberAccount.accountId : (accountObj?.accountId || null),
      memberId: owner ? 'owner' : (memberAccount ? memberAccount.accountId : (humanSession ? humanSession.memberId : null)),
      groupId: humanSession ? humanSession.groupId : '*',
      sessionType,
      sessionTokenHash,
    });
  }
  if (method === 'GET' && pathname === '/api/sync/status') {
    requireOwner(owner, '查看私库同步状态');
    return json(200, { status: await service.status() });
  }
  if (method === 'GET' && pathname === '/api/sync/conflict') {
    requireOwner(owner, '查看同步冲突摘要');
    if (typeof service.inspectSyncConflict === 'function') {
      return json(200, await service.inspectSyncConflict());
    }
    return json(200, { conflict: false, summary: null, status: await service.status() });
  }
  if (method === 'POST' && pathname === '/api/sync/resolve-conflict') {
    requireOwner(owner, '处理首次绑定同步冲突');
    if (typeof service.resolveSyncConflict !== 'function') {
      throw new RouteError(400, '当前运行环境不支持本地首绑冲突处理');
    }
    const body = await readJson(request, 16 * 1024);
    const result = await service.resolveSyncConflict({
      action: body.action,
      snapshotToken: body.snapshotToken,
    });
    return json(200, result);
  }
  if (method === 'POST' && ['/api/sync', '/api/sync/pull'].includes(pathname)) {
    requireOwner(owner, '手动同步私库');
    const result = pathname === '/api/sync' ? await service.push({ manual: true }) : await service.pull();
    return json(200, { result, status: await service.status() });
  }
  if (method === 'PATCH' && pathname === '/api/sync/config') {
    requireOwner(owner, '修改同步重试设置');
    const body = await readJson(request, 16 * 1024);
    const raw = Number(body.maxRetries);
    if (!Number.isInteger(raw) || raw < 0 || raw > 10) {
      throw new RouteError(400, '重试次数必须是 0 到 10 之间的整数');
    }
    const config = service.setSyncConfig({ maxRetries: raw });
    return json(200, { ok: true, config, status: await service.status() });
  }

  // Local Node Hybrid Workspace: connect & proxy configured remote Hubs (disabled on Workers)
  if (service.runtime === 'node' && service.remotes) {
    if (method === 'GET' && pathname === '/api/remotes') {
      requireOwner(owner, '查看远程 Hub 连接');
      return json(200, { enabled: true, remotes: service.remotes.listPublic() });
    }
    if (method === 'POST' && pathname === '/api/remotes/connect') {
      requireOwner(owner, '连接远程 Hub');
      const body = await readJson(request, 64 * 1024);
      const remote = await service.remotes.connect({
        origin: body.origin,
        username: body.username,
        password: body.password,
        label: body.label || '',
        selfOrigin: url.origin,
      });
      return json(201, { ok: true, remote });
    }
    const remoteDeleteRoute = /^\/api\/remotes\/([^/]+)$/.exec(pathname);
    if (method === 'DELETE' && remoteDeleteRoute) {
      requireOwner(owner, '断开远程 Hub 连接');
      const remoteId = readId(remoteDeleteRoute[1]);
      return json(200, await service.remotes.disconnect(remoteId));
    }
    const remoteProxyRoute = /^\/api\/remotes\/([^/]+)(\/api\/.*)$/.exec(pathname);
    if (remoteProxyRoute) {
      requireOwner(owner, '访问远程 Hub 协作数据');
      const remoteId = readId(remoteProxyRoute[1]);
      const apiPath = remoteProxyRoute[2];
      return service.remotes.proxy(remoteId, method, apiPath, url.search, request);
    }
  }
  if (method === 'GET' && pathname === '/api/groups') {
    if (scopedSession && !owner && !isHumanAuthed && !hasAgentKey) {
      throw new RouteError(403, '单会话凭证仅限访问受邀加入的群组，不能枚举其他群');
    }
    return json(200, await service.run((hub) => {
      let filtered;
      if (legacyOwner || hasAgentKey) {
        filtered = hub.listGroups().map((g) => ({ ...g, myMemberId: legacyOwner ? 'owner' : null, isGroupOwner: legacyOwner, isGroupAdmin: false }));
      } else if (accountObj) {
        filtered = hub.listGroupsForAccount(accountObj.accountId);
      } else {
        filtered = hub.listGroups()
          .filter((g) => g.id === humanSession.groupId)
          .map((g) => {
            const full = hub.getGroup(g.id);
            const me = full?.members?.find((m) => m.memberId === humanSession.memberId);
            return { ...g, myMemberId: humanSession.memberId, isGroupOwner: false, isGroupAdmin: Boolean(me?.isGroupAdmin) };
          });
      }
      const groups = filtered.map((g) => {
        const coreGroup = hub.getGroupCoreReadOnly ? hub.getGroupCoreReadOnly(g.id) : (hub.getGroupReadOnly ? hub.getGroupReadOnly(g.id) : hub.getGroup(g.id));
        const liveMembers = service.overlayHumanPresence(g.id, coreGroup?.members || []);
        const onlineCount = liveMembers.filter((m) => m.status === 'online' || m.status === 'working').length;
        const viewerId = g.myMemberId;
        let unreadCount = 0;
        let unreadMentionCount = 0;
        let latestUnreadMention = null;
        if (viewerId && coreGroup) {
          const lastReadId = Number(coreGroup.state?.readReceipts?.[viewerId]?.lastReadId || 0);
          const viewerMember = liveMembers.find((m) => m.memberId === viewerId) || { memberId: viewerId, name: '' };
          const isViewerOwner = Boolean(g.isGroupOwner || viewerId === 'owner');
          const msgs = hub.getGroupMessagesPage
            ? hub.getGroupMessagesPage(g.id, lastReadId > 0 ? { afterId: lastReadId } : {}).messages
            : (coreGroup.messages || []);
          for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i];
            if (m.id <= lastReadId) break;
            if (m.memberId === viewerId || m.type === 'system') continue;
            unreadCount += 1;
            const hit = hub.isMessageMentioningMember(m, viewerMember, { isOwner: isViewerOwner });
            if (hit.matched) {
              unreadMentionCount += 1;
              if (!latestUnreadMention) {
                latestUnreadMention = {
                  id: m.id,
                  senderName: m.senderName || m.memberId || '',
                  content: String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 80),
                  createdAt: m.createdAt || '',
                  kind: hit.kind,
                };
              }
            }
          }
        }
        return { ...g, onlineCount, unreadCount, unreadMentionCount, latestUnreadMention };
      });
      return { groups, roles: hub.ROLES, taskStates: hub.TASK_STATES };
    }));
  }
  if (method === 'POST' && pathname === '/api/groups') {
    if (!owner) {
      throw new RouteError(403, '仅拥有自有本地存档或自有 GitHub 数据仓的实例主人可在本实例建群，受邀账号不能把群建在他人数据仓上');
    }
    const body = await readJson(request);
    const created = await service.run(
      (hub) => hub.createGroup({ ...body, ownerAccount: accountObj || null }),
      { changed: (result) => ({ groupId: result.meta.id, kind: 'group_created' }) },
    );
    return json(201, created);
  }

  const route = /^\/api\/groups\/([^/]+)(?:\/(.*))?$/.exec(pathname);
  if (!route) throw new RouteError(404, '接口不存在');
  const groupId = readId(route[1]);
  const sub = route[2] || '';
  if (scopedSession && !owner && !hasAgentKey && scopedSession.groupId !== groupId) {
    throw new RouteError(403, '单会话凭证仅限访问受邀加入的群组');
  }
  if (humanSession && !owner && humanSession.groupId !== groupId) {
    throw new RouteError(403, '无权访问其他群组');
  }

  // Resolve group-scoped super-admin (ownerAccountId), human membership & admin role.
  // Each account is ONLY super-admin in groups it created itself (meta.ownerAccountId === accountId).
  const isInstanceOwner = owner;
  let isGroupOwner = legacyOwner;
  let groupViewerMember = null;
  let myAccountId = accountObj?.accountId || null;
  if (legacyOwner) {
    const legacyInfo = await service.run((hub) => {
      const g = hub.getGroupMetaAndMembers ? hub.getGroupMetaAndMembers(groupId) : hub.getGroup(groupId);
      const ownerAcc = hub.getOwnerAccount();
      return {
        member: g?.members?.find((m) => m.memberId === 'owner') || null,
        ownerAccountId: ownerAcc?.accountId || 'acc_owner',
      };
    });
    groupViewerMember = legacyInfo.member;
    myAccountId = legacyInfo.ownerAccountId;
    isGroupOwner = true;
  } else if (accountObj) {
    const membership = await service.run((hub) => {
      const g = hub.getGroupMetaAndMembers ? hub.getGroupMetaAndMembers(groupId) : hub.getGroup(groupId);
      if (!g) return { missingGroup: true, member: null, isGroupOwner: false };
      const grpOwner = hub.isGroupOwnerAccount(g, accountObj.accountId);
      const mem = grpOwner
        ? (g.members.find((m) => m.memberId === 'owner')
          || g.members.find((m) => m.accountId === accountObj.accountId && (m.isHuman || m.clientType === 'human'))
          || null)
        : (g.members.find((m) => m.accountId === accountObj.accountId && (m.isHuman || m.clientType === 'human')) || null);
      return { missingGroup: false, member: mem, isGroupOwner: grpOwner };
    });
    if (!membership.missingGroup && !membership.member) {
      throw new RouteError(403, '无权访问该群组（你未加入或已被移出）');
    }
    groupViewerMember = membership.member;
    isGroupOwner = Boolean(membership.isGroupOwner);
  } else if (humanSession) {
    groupViewerMember = await service.run((hub) => {
      const g = hub.getGroupMetaAndMembers ? hub.getGroupMetaAndMembers(groupId) : hub.getGroup(groupId);
      return g?.members?.find((m) => m.memberId === humanSession.memberId) || null;
    });
    if (!groupViewerMember) throw new RouteError(403, '无权访问该群组（你已被移出）');
    isGroupOwner = false;
  }
  const isGroupHuman = Boolean(legacyOwner || accountObj || humanSession);
  const myHumanMemberId = isGroupOwner ? 'owner' : (groupViewerMember?.memberId || null);
  const myHumanDisplayName = groupViewerMember?.name || accountObj?.profile?.name || (isGroupOwner ? '群主' : '');
  const isGroupAdmin = Boolean(!isGroupOwner && groupViewerMember && groupViewerMember.isGroupAdmin === true);
  const canManageGroup = isGroupOwner || isGroupAdmin;
  const isMyOwnedAi = (target) => Boolean(
    target
    && target.memberId !== 'owner'
    && !target.isHuman
    && target.clientType !== 'human'
    && ((myAccountId && target.ownerAccountId && target.ownerAccountId === myAccountId)
      || (myHumanMemberId && target.invitedBy === myHumanMemberId)),
  );
  const turnId = request.headers.get('X-Hub-Turn-Id') || null;
  const requireGroupManager = (action) => {
    if (!canManageGroup) throw new RouteError(403, `仅群主或本群管理员可${action}`);
  };
  const change = (kind) => ({ changed: { groupId, kind } });

  if (method === 'POST' && (sub === 'turns/claim' || sub === 'turns/finish')) {
    if (!scopedSession) throw new RouteError(403, '请用该成员的单会话凭证操作轮次');
    const body = await readJson(request, 16 * 1024);
    const memberId = await requireMember(request, service, groupId, body.memberId, scopedSession);
    if (sub === 'turns/finish') {
      const finishedRes = await service.run((hub) => hub.finishTurn(groupId, memberId, body.turnId, {
        outcome: body.outcome,
        errorCode: body.errorCode,
        errorDetail: body.errorDetail,
      }), {
        changed: (result) => result.finished ? { groupId, kind: result.outcome && result.outcome !== 'completed' ? 'turn_failed' : 'turn_finished' } : null,
      });
      service.clearLiveActivity?.(groupId, memberId);
      return json(200, finishedRes);
    }
    const claimed = await service.run((hub) => hub.claimTurn(groupId, memberId, body.sourceMessageId), {
      changed: (result) => result.replayed ? null : ({ groupId, kind: result.autoCheckpointBlocker ? 'blocker' : 'state_updated' }),
    });
    return json(200, claimed);
  }

  // Card-based human invites (zero pre-filled name/avatar/remark; group owner can optionally grant admin role)
  if (sub === 'human-invite-cards' && method === 'GET') {
    requireGroupManager('查看真人邀请卡片');
    await service.run((hub) => { requireGroup(hub, groupId); });
    const cards = service.listHumanInviteCards(groupId, isGroupOwner ? null : myHumanMemberId);
    return json(200, {
      cards: cards.map((c) => ({ ...c, joinUrl: `${url.origin}/?join=${encodeURIComponent(c.code)}` })),
    });
  }
  if (sub === 'human-invite-cards' && method === 'POST') {
    requireGroupManager('生成真人邀请卡片');
    const body = await readJson(request, 64 * 1024);
    const grantAdmin = Boolean(body.isGroupAdmin);
    if (grantAdmin && !isGroupOwner) throw new RouteError(403, '仅本群群主（超级管理员）可授予管理员身份');
    const meta = await service.run((hub) => requireGroup(hub, groupId).meta);
    const card = service.createHumanInviteCard({
      groupId,
      isGroupAdmin: grantAdmin,
      maxUses: body.maxUses || 1,
      expiresInMinutes: body.expiresInMinutes || 7 * 24 * 60,
      createdBy: myHumanMemberId || 'owner',
    });
    return json(201, {
      card,
      groupName: meta.name,
      joinUrl: `${url.origin}/?join=${encodeURIComponent(card.code)}`,
    });
  }
  const humanCardRoute = /^human-invite-cards\/([^/]+)$/.exec(sub);
  if (humanCardRoute && method === 'DELETE') {
    requireGroupManager('吊销真人邀请卡片');
    service.revokeHumanInviteCard(groupId, decodeURIComponent(humanCardRoute[1]), isGroupOwner ? null : myHumanMemberId);
    return json(200, { ok: true });
  }

  // Legacy HM- human invite endpoint (kept for backward compatibility with existing tests/callers)
  if (sub === 'human-invites' && method === 'POST') {
    requireGroupManager('邀请真人成员');
    const body = await readJson(request, 64 * 1024);
    const name = String(body.name || '').trim();
    if (!name) throw new RouteError(400, '请填写成员昵称');
    const grantAdmin = Boolean(body.isGroupAdmin);
    if (grantAdmin && !isGroupOwner) throw new RouteError(403, '仅本群群主（超级管理员）可授予管理员身份');
    const passcode = randomCode('HM', 2, 4);
    const passcodeHash = hex(await digest(passcode));
    const joined = await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      if (body.trackId && !group.state.tracks.some((t) => t.id === body.trackId)) {
        throw new RouteError(404, '指定的主线不存在');
      }
      return hub.joinGroup(groupId, {
        name,
        remark: String(body.remark || '协作群成员').trim(),
        clientType: 'human',
        isHuman: true,
        isGroupAdmin: grantAdmin,
        roles: ['worker'],
        trackId: body.trackId || null,
        avatar: body.avatar || undefined,
        invitedBy: myHumanMemberId || 'owner',
        initialStatus: 'offline',
      });
    }, change('member_joined'));
    service.createHumanPasscode(groupId, joined.member.memberId, joined.member.name, passcodeHash);
    return json(201, {
      passcode,
      member: joined.member,
      loginUrl: url.origin,
    });
  }

  if (sub === 'invites' && method === 'GET') {
    if (!isGroupHuman) throw new RouteError(403, '仅群主或真人成员可查看邀请码');
    await service.run((hub) => { requireGroup(hub, groupId); });
    const createdByFilter = canManageGroup ? null : { createdBy: myHumanMemberId, createdByAccountId: myAccountId };
    return json(200, { invites: service.listInvites(groupId, createdByFilter), skillUrl: `${url.origin}/skill.md` });
  }
  if (sub === 'invites' && method === 'POST') {
    if (!isGroupHuman) throw new RouteError(403, '仅群主或真人成员可生成邀请码');
    const body = await readJson(request, 64 * 1024);
    await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      if (body.trackId && !group.state.tracks.some((t) => t.id === body.trackId)) {
        throw new RouteError(404, '指定的主线不存在');
      }
    });
    const invite = service.createInvite({
      groupId,
      trackId: body.trackId || null,
      roles: body.roles || ['worker'],
      maxUses: body.maxUses,
      expiresInMinutes: body.expiresInMinutes,
      createdBy: myHumanMemberId || 'owner',
      createdByAccountId: myAccountId || null,
      createdByName: myHumanDisplayName || '',
    });
    return json(201, {
      invite,
      skillUrl: `${url.origin}/skill.md`,
      redeemUrl: `${url.origin}/api/invites/redeem`,
    });
  }
  const inviteRoute = /^invites\/([^/]+)$/.exec(sub);
  if (inviteRoute && method === 'DELETE') {
    if (!isGroupHuman) throw new RouteError(403, '仅群主或真人成员可吊销邀请码');
    const filter = canManageGroup ? null : { createdBy: myHumanMemberId, createdByAccountId: myAccountId };
    service.revokeInvite(groupId, decodeURIComponent(inviteRoute[1]), filter);
    return json(200, { ok: true });
  }

  if (method === 'GET' && (sub === '' || sub === 'state')) {
    return json(200, await service.run((hub) => {
      if (sub === '') {
        const rawLimit = Number(searchParams.get('limit') || 0);
        const afterId = Number(searchParams.get('afterId') || 0);
        const beforeId = Number(searchParams.get('beforeId') || 0);
        const lite = searchParams.get('lite') === '1';
        const useIndexedPage = lite && typeof hub.getGroupCoreReadOnly === 'function' && typeof hub.getGroupMessagesPage === 'function';
        const group = useIndexedPage
          ? hub.getGroupCoreReadOnly(groupId)
          : (hub.getGroupReadOnly ? hub.getGroupReadOnly(groupId) : hub.getGroup(groupId));
        if (!group) throw new RouteError(404, `群组不存在: ${groupId}`);

        const liveMembers = hub.enrichMembersWithOwnership(group, service.overlayHumanPresence(groupId, group.members));
        let openBlockers;
        let messagesOut;
        let hasMoreMessages = false;
        let incremental = false;
        let updatedBlockers = undefined;
        let totalMessageCount = 0;
        let latestMessageId = 0;
        let oldestMessageId = null;

        if (useIndexedPage) {
          const page = hub.getGroupMessagesPage(groupId, { limit: rawLimit, afterId, beforeId });
          openBlockers = hub.getGroupOpenBlockers(groupId);
          messagesOut = page.messages;
          hasMoreMessages = page.hasMoreMessages;
          totalMessageCount = page.totalMessageCount;
          latestMessageId = page.latestMessageId;
          oldestMessageId = page.oldestMessageId;
          if (afterId > 0) {
            incremental = true;
            updatedBlockers = hub.getGroupRecentBlockersBefore(groupId, afterId, 120);
          }
        } else {
          const allMessages = group.messages || [];
          openBlockers = allMessages.filter((message) => message.type === 'blocker' && message.blockerStatus === 'open');
          totalMessageCount = allMessages.length;
          latestMessageId = totalMessageCount > 0 ? allMessages[totalMessageCount - 1].id : 0;
          messagesOut = allMessages;
          if (afterId > 0) {
            incremental = true;
            messagesOut = allMessages.filter((m) => m.id > afterId);
            // Also ship recent blocker messages (<= afterId) so open -> resolved / held transitions sync cleanly in delta mode
            updatedBlockers = allMessages
              .slice(-120)
              .filter((m) => m.type === 'blocker' && m.id <= afterId);
          } else if (beforeId > 0) {
            const lim = Math.max(1, Math.min(500, rawLimit || 60));
            const older = allMessages.filter((m) => m.id < beforeId);
            hasMoreMessages = older.length > lim;
            messagesOut = older.slice(-lim);
          } else if (rawLimit > 0) {
            const lim = Math.max(1, Math.min(500, rawLimit));
            hasMoreMessages = allMessages.length > lim;
            messagesOut = allMessages.slice(-lim);
          }
          oldestMessageId = messagesOut.length > 0 ? messagesOut[0].id : null;
        }

        return {
          ...group,
          messages: messagesOut,
          incremental,
          hasMoreMessages,
          oldestMessageId,
          latestMessageId,
          totalMessageCount,
          ...(updatedBlockers ? { updatedBlockers } : {}),
          state: hub.publicState(group.state),
          members: liveMembers,
          openBlockers,
          ...(lite ? {} : { overview: hub.buildGroupOverview(group, liveMembers) }),
          bridgeMeta: service.getGroupBridgeSummary ? service.getGroupBridgeSummary(groupId, liveMembers) : null,
          liveActivities: service.listLiveActivities ? service.listLiveActivities(groupId) : [],
          viewer: {
            memberId: myHumanMemberId,
            accountId: myAccountId || null,
            isOwner: isGroupOwner,
            isGroupOwner,
            isInstanceOwner,
            isGroupAdmin,
            canManageGroup,
          },
          ...(lite ? {} : { stateSummary: hub.buildStateSummaryText(group.meta, group.state, liveMembers, openBlockers) }),
          roles: hub.ROLES, taskStates: hub.TASK_STATES, deliverableKinds: hub.DELIVERABLE_KINDS,
        };
      }
      const group = hub.getGroupReadOnly ? hub.getGroupReadOnly(groupId) : hub.getGroup(groupId);
      if (!group) throw new RouteError(404, `群组不存在: ${groupId}`);
      const openBlockers = group.messages.filter((message) => message.type === 'blocker' && message.blockerStatus === 'open');
      const trackId = searchParams.get('trackId') || null;
      const ownTurn = scopedSession ? group.state.agentTurns?.[scopedSession.memberId] : null;
      return {
        meta: group.meta, state: hub.publicState(group.state),
        openBlockers: trackId ? openBlockers.filter((message) => !message.trackId || message.trackId === trackId) : openBlockers,
        stateSummary: hub.buildStateSummaryText(group.meta, group.state, group.members, openBlockers, trackId),
        ...(scopedSession && { agentContext: hub.getAgentContext(group, scopedSession.memberId) }),
        ...(ownTurn?.active && {
          activeTurn: { turnId: ownTurn.turnId, sourceMessageId: ownTurn.sourceMessageId, startedAt: ownTurn.startedAt },
        }),
      };
    }));
  }

  if (method === 'GET' && sub === 'overview') {
    return json(200, await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const liveMembers = service.overlayHumanPresence(groupId, group.members);
      return hub.buildGroupOverview(group, liveMembers);
    }));
  }

  if (method === 'GET' && sub === 'bridge') {
    if (!isGroupHuman) throw new RouteError(403, '仅群内真人成员可查看桥接版本面板');
    return json(200, await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const liveMembers = hub.enrichMembersWithOwnership(group, service.overlayHumanPresence(groupId, group.members));
      const aiMembers = liveMembers.filter((m) => m.memberId !== 'owner' && !m.isHuman && m.clientType !== 'human');
      return {
        latestVersion: service.getLatestBridgeVersion(),
        summary: service.getGroupBridgeSummary(groupId, liveMembers),
        members: aiMembers.map((m) => ({
          memberId: m.memberId,
          name: m.name,
          status: m.status,
          trackId: m.trackId || null,
          ownerName: m.ownerName || null,
          ownerAccountId: m.ownerAccountId || null,
          canPush: Boolean(canManageGroup || isMyOwnedAi(m)),
          bridge: m.bridge,
        })),
      };
    }));
  }

  if (method === 'POST' && sub === 'bridge-update') {
    if (!isGroupHuman) throw new RouteError(403, '仅群主、管理员或所属成员可补推桥接更新');
    const body = await readJson(request, 32 * 1024);
    const mode = body.mode === 'all' ? 'all' : 'outdated_or_failed';
    const force = body.force !== undefined ? Boolean(body.force) : true;
    const requestedIds = Array.isArray(body.memberIds)
      ? new Set(body.memberIds.map((x) => String(x || '').trim()).filter(Boolean))
      : null;

    const candidates = await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const liveMembers = service.overlayHumanPresence(groupId, group.members);
      const eligible = [];
      const skippedLegacy = [];
      const denied = [];
      for (const m of liveMembers) {
        if (m.memberId === 'owner' || m.isHuman || m.clientType === 'human') continue;
        if (requestedIds && !requestedIds.has(m.memberId)) continue;
        if (!canManageGroup && !isMyOwnedAi(m)) {
          if (requestedIds) denied.push(m.memberId);
          continue;
        }
        const b = m.bridge;
        if (!b || !b.canRemotePush) {
          if (requestedIds || mode === 'outdated_or_failed' || mode === 'all') {
            skippedLegacy.push({ memberId: m.memberId, name: m.name, status: b?.status || 'legacy' });
          }
          continue;
        }
        const shouldInclude = requestedIds
          ? true
          : (mode === 'all' ? true : ['outdated', 'failed'].includes(b.status));
        if (shouldInclude) {
          eligible.push(m.memberId);
        }
      }
      return { eligible, skippedLegacy, denied };
    });

    if (candidates.denied.length > 0 && candidates.eligible.length === 0 && candidates.skippedLegacy.length === 0) {
      throw new RouteError(403, '仅可为自己名下的 AI 成员下发桥接补推');
    }
    const result = service.queueBridgeUpdate(groupId, candidates.eligible, {
      force,
      requestedBy: myHumanMemberId || 'owner',
      requestedByName: myHumanDisplayName || '',
    });
    return json(200, {
      ok: true,
      latestVersion: result.latestVersion,
      pushed: result.pushed,
      skippedLegacy: candidates.skippedLegacy,
    });
  }

  if (method === 'GET' && sub === 'tools') {
    const actorMemberId = isGroupOwner
      ? 'owner'
      : (isGroupHuman
        ? myHumanMemberId
        : await requireMember(request, service, groupId, searchParams.get('memberId'), scopedSession));
    return json(200, await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const actor = buildToolActor(hub, group, {
        memberId: actorMemberId,
        isOwner: isGroupOwner,
        isGroupAdmin,
        turnId,
        scopedSession,
      });
      return {
        groupId,
        actor: {
          memberId: actor.memberId,
          name: actor.member.name,
          roles: actor.roles,
          trackId: actor.member.trackId || null,
          canManageGroup: actor.canManageGroup,
          permissions: actor.permissions,
        },
        tools: listToolsForActor(actor, group),
      };
    }));
  }

  const toolCallRoute = /^tools\/([^/]+)$/.exec(sub);
  if (method === 'POST' && toolCallRoute) {
    const toolName = readId(toolCallRoute[1]);
    const body = await readJson(request);
    const rawArgs = (body && typeof body.arguments === 'object' && body.arguments !== null && !Array.isArray(body.arguments))
      ? body.arguments
      : body;
    const requestedMemberId = body?.memberId || rawArgs?.memberId || rawArgs?.member_id || null;
    const effectiveTurnId = turnId || body?.turnId || body?.turn_id || rawArgs?.turnId || rawArgs?.turn_id || null;
    const actorMemberId = isGroupOwner
      ? 'owner'
      : (isGroupHuman
        ? myHumanMemberId
        : await requireMember(request, service, groupId, requestedMemberId, scopedSession));
    const executed = await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const actor = buildToolActor(hub, group, {
        memberId: actorMemberId,
        isOwner: isGroupOwner,
        isGroupAdmin,
        turnId: effectiveTurnId,
        scopedSession,
        humanSession,
        memberAccount: accountObj || null,
      });
      return executeRegisteredTool({
        toolName,
        args: rawArgs,
        hub,
        group,
        actor,
        service,
        url,
      });
    }, {
      changed: (out) => out?.changed || null,
    });
    const finalResult = executed.postExecute
      ? await executed.postExecute({
          result: executed.result,
          service,
          groupId,
          actor: executed.actor,
          args: rawArgs,
          url,
        })
      : executed.result;
    return json(executed.status || 200, { ok: true, tool: executed.tool, result: finalResult });
  }
  if (method === 'PATCH' && sub === '') {
    requireGroupManager('修改群配置');
    const body = await readJson(request);
    const meta = await service.run((hub) => hub.updateGroupMeta(groupId, body), change('meta_updated'));
    return json(200, { meta });
  }
  if (method === 'DELETE' && sub === '') {
    requireOwner(isGroupOwner, '解散群组');
    service.revokeGroupAccess(groupId);
    service.clearBridgeGroup?.(groupId);
    service.clearGroupLiveActivities?.(groupId);
    const dissolved = await service.run((hub) => hub.deleteGroup(groupId), change('group_dissolved'));
    return json(200, { dissolved });
  }
  if (method === 'POST' && sub === 'tracks') {
    requireGroupManager('新建主线');
    const body = await readJson(request);
    const track = await service.run((hub) => hub.createTrack(groupId, body), change('track_created'));
    return json(201, { track });
  }
  const trackRoute = /^tracks\/([^/]+)$/.exec(sub);
  if (method === 'PATCH' && (trackRoute || sub === 'state')) {
    const body = await readJson(request);
    const memberId = canManageGroup
      ? (myHumanMemberId || 'owner')
      : await requireMember(request, service, groupId, body.memberId, scopedSession);
    return json(200, await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const member = memberFrom(group, memberId);
      const currentManager = isGroupOwner || Boolean(isGroupHuman && member.isGroupAdmin);
      const trackId = trackRoute ? readId(trackRoute[1]) : body.trackId || (currentManager ? group.state.tracks[0]?.id : member.trackId);
      if (!currentManager) enforceTrack(hub, member, trackId, body);
      const track = hub.updateTrack(groupId, trackId, body, { memberId, turnId });
      return sub === 'state' ? { track, state: hub.publicState(requireGroup(hub, groupId).state) } : { track };
    }, change(sub === 'state' ? 'state_updated' : 'track_updated')));
  }
  if (trackRoute && method === 'DELETE') {
    requireGroupManager('删除主线');
    const trackId = readId(trackRoute[1]);
    const removed = await service.run((hub) => hub.deleteTrack(groupId, trackId), change('track_deleted'));
    return json(200, { removed });
  }

  if (method === 'POST' && sub === 'join') {
    if ((scopedSession || isGroupHuman) && !isGroupOwner && !hasAgentKey) {
      throw new RouteError(403, '请使用邀请码邀请新 AI 成员入群');
    }
    const body = await readJson(request);
    const memberToken = newToken();
    const tokenHash = hex(await digest(memberToken));
    const joined = await service.run((hub) => hub.joinGroup(groupId, {
      ...body,
      ...(isGroupOwner && !body.ownerAccountId ? { ownerAccountId: myAccountId || null } : {}),
    }), {
      ...change('member_joined'),
      memberClaim: (result) => ({ groupId, memberId: result.member.memberId, tokenHash }),
    });
    return json(201, { ...joined, memberToken, sessionToken: memberToken });
  }
  if (method === 'GET' && sub === 'messages') {
    const sinceId = Number(searchParams.get('sinceId') || 0);
    const beforeId = Number(searchParams.get('beforeId') || 0);
    const limit = Number(searchParams.get('limit') || 100);
    const trackId = searchParams.get('trackId') || null;
    const readerId = scopedSession ? scopedSession.memberId : (isGroupHuman ? myHumanMemberId : null);
    const result = await service.run((hub) => {
      const res = hub.getMessages(groupId, { sinceId, beforeId, limit, trackId, viewerMemberId: scopedSession?.memberId });
      let readReceipt = null;
      const upTo = Number(res.latestId || 0);
      if (readerId && upTo > 0 && !(beforeId > 0)) {
        const rr = hub.markRead(groupId, readerId, upTo);
        if (rr.changed) readReceipt = rr;
      }
      return { res: { ...res, lastMessageId: upTo }, readReceipt };
    }, {
      changed: (out) => (out.readReceipt ? {
        groupId,
        kind: 'read_updated',
        readerId: out.readReceipt.memberId,
        lastReadId: out.readReceipt.lastReadId,
        lastReadAt: out.readReceipt.lastReadAt,
      } : null),
    });
    return json(200, result.res);
  }
  if (method === 'POST' && sub === 'read') {
    const body = await readJson(request, 16 * 1024);
    const memberId = isGroupOwner
      ? 'owner'
      : (isGroupHuman ? myHumanMemberId : await requireMember(request, service, groupId, body.memberId, scopedSession));
    const receipt = await service.run(
      (hub) => hub.markRead(groupId, memberId, body.upToMessageId || body.lastReadId),
      {
        changed: (r) => (r.changed ? {
          groupId,
          kind: 'read_updated',
          readerId: r.memberId,
          lastReadId: r.lastReadId,
          lastReadAt: r.lastReadAt,
        } : null),
      },
    );
    return json(200, { receipt });
  }
  if (method === 'GET' && sub === 'wait') {
    const sinceId = Number(searchParams.get('sinceId') || 0);
    const trackId = searchParams.get('trackId') || null;
    const timeoutMs = Number(searchParams.get('timeout') || 25) * 1000;
    const memberId = isGroupOwner
      ? 'owner'
      : (isGroupHuman ? myHumanMemberId : (scopedSession?.memberId || searchParams.get('memberId') || null));
    const waited = await service.waitForMessages(groupId, { sinceId, memberId, trackId, timeoutMs, request });
    return json(200, waited);
  }
  if (method === 'POST' && sub === 'activity') {
    const body = await readJson(request, 32 * 1024);
    const memberId = isGroupOwner
      ? (body.memberId && typeof body.memberId === 'string' && SAFE_ID.test(body.memberId) ? body.memberId : 'owner')
      : (isGroupHuman ? myHumanMemberId : await requireMember(request, service, groupId, body.memberId, scopedSession));
    const memberInfo = await service.run((hub) => {
      const coreGroup = hub.getGroupCoreReadOnly ? hub.getGroupCoreReadOnly(groupId) : requireGroup(hub, groupId);
      if (!coreGroup) throw new RouteError(404, '群组不存在');
      const mem = memberFrom(coreGroup, memberId);
      return {
        memberId: mem.memberId,
        name: mem.name,
        avatar: mem.avatar || null,
        trackId: mem.trackId || null,
      };
    });
    const activity = service.setLiveActivity
      ? service.setLiveActivity(groupId, memberInfo.memberId, {
          memberName: memberInfo.name,
          memberAvatar: memberInfo.avatar,
          trackId: body.trackId || memberInfo.trackId || null,
          phase: body.phase || 'thinking',
          text: body.text || body.statusText || '',
          toolName: body.toolName || body.tool || null,
          preview: body.preview || body.draft || '',
          ttlMs: body.ttlMs,
        })
      : null;
    return json(200, { ok: true, activity });
  }
  if (method === 'POST' && sub === 'messages') {
    const body = await readJson(request);
    const memberId = isGroupOwner
      ? 'owner'
      : (isGroupHuman ? myHumanMemberId : await requireMember(request, service, groupId, body.memberId, scopedSession));
    const result = await service.run((hub) => {
      const member = memberFrom(requireGroup(hub, groupId), memberId);
      if (!canManageGroup && ['command', 'decision'].includes(body.type)) throw new RouteError(403, '仅群主或本群管理员可发布指令或拍板');
      const isWork = ['deliverable', 'review_pass', 'review_reject'].includes(body.type);
      if (!canManageGroup && isWork && (!member.trackId || (body.trackId && body.trackId !== member.trackId))) {
        throw new RouteError(403, '主线互斥拦截：只能提交或验收自己所属的主线');
      }
      return hub.sendMessage(groupId, { ...body, memberId, turnId });
    }, { changed: (data) => buildMessageChangeEvent(groupId, data) });
    service.clearLiveActivity?.(groupId, memberId);
    return json(result.deduplicated ? 200 : 201, result);
  }
  const redispatchRoute = /^messages\/(\d+)\/redispatch$/.exec(sub);
  if (method === 'POST' && redispatchRoute) {
    const body = await readJson(request, 16 * 1024);
    const actorMemberId = isGroupOwner
      ? 'owner'
      : (isGroupHuman ? myHumanMemberId : await requireMember(request, service, groupId, body.memberId, scopedSession));
    const result = await service.run((hub) => hub.redispatchMessage(groupId, Number(redispatchRoute[1]), {
      actorMemberId,
      targetMemberId: body.targetMemberId || null,
      note: body.note || '',
      turnId,
    }), { changed: (data) => buildMessageChangeEvent(groupId, data) });
    return json(201, result);
  }
  const blockerRoute = /^blockers\/(\d+)\/resolve$/.exec(sub);
  if (method === 'POST' && blockerRoute) {
    requireGroupManager('拍板解决卡点');
    const body = await readJson(request);
    const result = await service.run((hub) => hub.resolveBlocker(groupId, Number(blockerRoute[1]), {
      ...body, resolvedBy: myHumanMemberId || 'owner',
    }), { changed: (out) => buildBlockerResolveChangeEvent(groupId, out) });
    return json(200, result);
  }

  if (method === 'POST' && sub === 'attachments') {
    const body = await readJson(request);
    const memberId = isGroupOwner
      ? 'owner'
      : (isGroupHuman ? myHumanMemberId : await requireMember(request, service, groupId, body.memberId, scopedSession));
    const attachment = await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const member = memberFrom(group, memberId);
      const currentManager = isGroupOwner || Boolean(isGroupHuman && member.isGroupAdmin);
      if (!currentManager) {
        const perms = hub.computePermissions(member.roles);
        if (!perms.canModifyFiles && !perms.canReview) {
          throw new RouteError(403, '观察员不可上传文件，只能查看下载已共享的产物');
        }
        hub.checkWorkAccess(group, memberId, { trackId: body.trackId || member.trackId, turnId });
      }
      if (!currentManager && group.meta?.groupMode === 'collab' && /[\\/]|^[a-zA-Z]:/.test(String(body.name || ''))) {
        throw new RouteError(400, '合作型群组仅允许上传纯文件名（严禁携带本地盘符或越界路径）');
      }
      const { absolutePath, ...record } = hub.addAttachment(groupId, {
        ...body, uploadedBy: member.name,
        memberId: currentManager ? null : memberId,
        turnId: currentManager ? null : turnId,
        trackId: currentManager ? (body.trackId || member.trackId || null) : member.trackId,
      });
      return record;
    }, change('attachment_uploaded'));
    return json(201, { attachment });
  }
  const attachmentRoute = /^attachments\/([^/]+)$/.exec(sub);
  if (attachmentRoute && method === 'GET') {
    const attachmentId = readId(attachmentRoute[1]);
    const found = await service.run((hub) => (
      hub.getAttachmentFile(groupId, attachmentId)
      || hub.getHumanAvatarAttachmentFallback(groupId, attachmentId)
    ));
    if (!found) throw new RouteError(404, '附件不存在');
    const contents = await service.readAttachment(found);
    if (contents == null) throw new RouteError(404, '附件不存在');
    return responseAttachment(found, contents, searchParams.get('download') === '1');
  }

  const memberRoute = /^members\/([^/]+)(?:\/(.*))?$/.exec(sub);
  if (!memberRoute) throw new RouteError(404, '接口不存在');
  const memberId = readId(memberRoute[1]);
  const memberSub = memberRoute[2] || '';
  if (method === 'PATCH' && memberSub === '') {
    const body = await readJson(request);
    if (body.isGroupAdmin !== undefined && !isGroupOwner) {
      throw new RouteError(403, '仅本群群主（超级管理员）可设置或取消群管理员');
    }
    if (isGroupOwner) {
      const member = await service.run((hub) => {
        const updated = hub.updateMember(groupId, memberId, body, { actorName: myHumanDisplayName || '群主', isOwnerActor: true });
        if (memberId === 'owner') {
          const ownerAcc = accountObj || hub.getOwnerAccount();
          if (ownerAcc && (body.name !== undefined || body.avatar !== undefined || body.remark !== undefined)) {
            hub.updateAccountProfile(ownerAcc.accountId, {
              ...(body.name !== undefined ? { name: body.name } : {}),
              ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
              ...(body.remark !== undefined ? { remark: body.remark } : {}),
            });
          }
        }
        return updated;
      }, change('member_updated'));
      return json(200, { member });
    }
    if (isGroupHuman) {
      const isSelf = memberId === myHumanMemberId;
      if (isSelf) {
        rejectFields(body, PROFILE_FIELDS, '仅群主或管理员可调整角色或主线归属');
      }
      const member = await service.run((hub) => {
        const group = requireGroup(hub, groupId);
        const me = memberFrom(group, myHumanMemberId);
        const target = memberFrom(group, memberId);
        if (!isSelf) {
          if (isGroupAdmin) {
            if (target.memberId === 'owner' || target.isGroupAdmin) {
              throw new RouteError(403, '群管理员不可修改群主或其他管理员的资料');
            }
          } else {
            if (!isMyOwnedAi(target)) {
              throw new RouteError(403, '仅可修改自己或属于自己账号的 AI 成员');
            }
            rejectFields(body, PROFILE_FIELDS, '调整角色或主线归属需由群主或管理员操作');
          }
        }
        const updated = hub.updateMember(groupId, memberId, body, {
          actorName: me.name,
          isOwnerActor: isGroupAdmin && !isSelf,
          turnId,
        });
        if (isSelf && accountObj && (body.name !== undefined || body.avatar !== undefined || body.remark !== undefined)) {
          hub.updateAccountProfile(accountObj.accountId, {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.avatar !== undefined ? { avatar: body.avatar } : {}),
            ...(body.remark !== undefined ? { remark: body.remark } : {}),
          });
        }
        return updated;
      }, change('member_updated'));
      return json(200, { member });
    }
    if (body.selfUpdate !== true) throw new RouteError(403, '仅群主或管理员可修改他人信息');
    await requireMember(request, service, groupId, memberId, scopedSession);
    rejectFields(body, PROFILE_FIELDS, '仅群主或管理员可调整角色或主线归属');
    const member = await service.run((hub) => {
      const actor = memberFrom(requireGroup(hub, groupId), memberId).name;
      return hub.updateMember(groupId, memberId, body, { actorName: actor, isOwnerActor: false, turnId });
    }, change('member_updated'));
    return json(200, { member });
  }
  if (method === 'DELETE' && memberSub === '') {
    if (isGroupOwner) {
      const removed = await service.run((hub) => hub.removeMember(groupId, memberId), change('member_removed'));
      service.revokeHumanAndOwnedAccess(groupId, memberId, removed.cascadedIds || []);
      service.clearBridgeMember?.(groupId, memberId);
      service.clearLiveActivity?.(groupId, memberId);
      for (const cid of removed.cascadedIds || []) {
        service.clearBridgeMember?.(groupId, cid);
        service.clearLiveActivity?.(groupId, cid);
      }
      return json(200, { removed });
    }
    if (isGroupHuman) {
      const removed = await service.run((hub) => {
        const group = requireGroup(hub, groupId);
        const target = memberFrom(group, memberId);
        if (isGroupAdmin) {
          if (target.memberId === 'owner' || target.isGroupAdmin) {
            throw new RouteError(403, '群管理员不可移出群主或其他管理员');
          }
        } else if (!isMyOwnedAi(target)) {
          throw new RouteError(403, '仅可移出属于自己账号的 AI 成员');
        }
        return hub.removeMember(groupId, memberId);
      }, change('member_removed'));
      service.revokeHumanAndOwnedAccess(groupId, memberId, removed.cascadedIds || []);
      service.clearBridgeMember?.(groupId, memberId);
      for (const cid of removed.cascadedIds || []) service.clearBridgeMember?.(groupId, cid);
      return json(200, { removed });
    }
    throw new RouteError(403, '仅群主、管理员或所属成员可移出该 AI');
  }
  if (method === 'POST' && memberSub === 'bridge-status') {
    const authedMemberId = await requireMember(request, service, groupId, memberId, scopedSession);
    const body = await readJson(request, 16 * 1024);
    service.recordBridgeStatus(groupId, authedMemberId, body || {});
    return json(200, { ok: true, latestVersion: service.getLatestBridgeVersion() });
  }
  if (method === 'POST' && memberSub === 'bridge-update') {
    if (!isGroupHuman) {
      throw new RouteError(403, '仅群主、管理员或所属成员可下发桥接补推');
    }
    const body = await readJson(request, 16 * 1024);
    const force = body.force !== undefined ? Boolean(body.force) : true;
    const info = await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const liveMembers = service.overlayHumanPresence(groupId, group.members);
      const target = liveMembers.find((entry) => entry.memberId === memberId);
      if (!target) throw new RouteError(404, '成员不存在');
      if (target.memberId === 'owner' || target.isHuman || target.clientType === 'human') {
        throw new RouteError(400, '仅 AI 成员支持桥接脚本补推');
      }
      if (!canManageGroup && !isMyOwnedAi(target)) {
        throw new RouteError(403, '仅群主、管理员或该 AI 所属成员可下发桥接补推');
      }
      return target;
    });
    if (!info.bridge?.canRemotePush) {
      return json(200, {
        ok: true,
        latestVersion: service.getLatestBridgeVersion(),
        pushed: [],
        legacy: true,
        message: '该 AI 尚未上报桥接版本（旧版桥接或非桥接直连），请复制升级指令手动更新一次。',
      });
    }
    const result = service.queueBridgeUpdate(groupId, [memberId], {
      force,
      requestedBy: myHumanMemberId || 'owner',
      requestedByName: myHumanDisplayName || '',
    });
    return json(200, {
      ok: true,
      latestVersion: result.latestVersion,
      pushed: result.pushed,
      legacy: false,
    });
  }
  if (method === 'POST' && memberSub === 'reconnect-code') {
    if (!isGroupHuman) {
      throw new RouteError(403, '仅群主、管理员或该成员的邀请人可生成重连口令');
    }
    const body = await readJson(request, 16 * 1024);
    const info = await service.run((hub) => {
      const group = requireGroup(hub, groupId);
      const target = memberFrom(group, memberId);
      if (target.memberId === 'owner' || target.isHuman || target.clientType === 'human') {
        throw new RouteError(400, '仅 AI 成员席位支持同席位重连口令');
      }
      if (!canManageGroup && !isMyOwnedAi(target)) {
        throw new RouteError(403, '仅群主、管理员或该成员的邀请人可生成重连口令');
      }
      return { groupName: group.meta.name, target };
    });
    const rec = service.createReconnectCode({
      groupId,
      memberId,
      expiresInMinutes: body.expiresInMinutes,
      createdBy: myHumanMemberId || 'owner',
      createdByAccountId: myAccountId || null,
      createdByName: myHumanDisplayName || '',
    });
    const prompt = [
      `请用同席位一次性重连口令恢复接入协作群「${info.groupName}」（保留原席位「${info.target.name}」/ ${memberId}，原角色/主线/留档不变，旧凭证将立即失效）：`,
      `调用 POST ${url.origin}/api/invites/redeem，JSON 传 {"code":"${rec.code}"} 换取新 sessionToken，然后立即用新凭证恢复 0-Token 后台监听。`,
    ].join('\n');
    return json(201, {
      reconnect: {
        ...rec,
        memberName: info.target.name,
        trackId: info.target.trackId || null,
        roles: info.target.roles || [],
      },
      redeemUrl: `${url.origin}/api/invites/redeem`,
      skillUrl: `${url.origin}/skill.md`,
      prompt,
    });
  }
  if (method === 'POST' && memberSub === 'leave') {
    if (!isGroupOwner) {
      if (isGroupHuman) {
        if (memberId !== myHumanMemberId) throw new RouteError(403, '不能替他人退出群组');
      } else {
        await requireMember(request, service, groupId, memberId, scopedSession);
      }
    }
    const member = await service.run((hub) => hub.leaveGroup(groupId, memberId), change('member_left'));
    service.clearBridgeMember?.(groupId, memberId);
    service.clearLiveActivity?.(groupId, memberId);
    if (humanSession && memberId === humanSession.memberId) {
      service.revokeHumanAndOwnedAccess(groupId, memberId, []);
    } else if (!accountObj) {
      service.revokeMemberToken(groupId, memberId);
    }
    return json(200, { member });
  }
  if (method === 'GET' && memberSub === 'session') {
    return json(200, await service.run((hub) => hub.getSessionHistory(groupId, memberId)));
  }
  if (method === 'POST' && memberSub === 'session') {
    if (!isGroupOwner) await requireMember(request, service, groupId, memberId, scopedSession);
    const body = await readJson(request);
    const maxTurns = Math.min(80, Math.max(1, Math.trunc(Number(body.maxTurns) || 80)));
    const history = await service.run((hub) => hub.syncSessionHistory(groupId, memberId, body.turns, {
      mode: body.mode === 'append' ? 'append' : 'replace', maxTurns,
    }), change('session_synced'));
    return json(200, { history });
  }
  throw new RouteError(404, '接口不存在');
}

export async function authenticateRealtimeRequest(request, env, service) {
  const url = new URL(request.url);
  const originHeader = request.headers.get('Origin');
  if ((originHeader && originHeader !== url.origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site') {
    throw new RouteError(403, '请求来源不受信任');
  }
  const legacyOwnerTokenHash = await findOwnerSessionHash(request, env.OWNER_PASSCODE, service);
  const legacyOwner = Boolean(legacyOwnerTokenHash);
  const rawAccountSession = legacyOwner ? null : await findAccountSession(request, service);
  let accountObj = null;
  if (rawAccountSession) {
    accountObj = await service.run((hub) => hub.getAccount(rawAccountSession.accountId));
  }
  const owner = legacyOwner || Boolean(accountObj && accountObj.role === 'owner');
  const memberAccount = (!owner && accountObj) ? accountObj : null;
  let humanSession = (!owner && !memberAccount) ? await findHumanSession(request, service) : null;
  if (humanSession) {
    const legacyStillValid = await service.run((hub) => {
      const g = hub.getGroupMetaAndMembers ? hub.getGroupMetaAndMembers(humanSession.groupId) : hub.getGroup(humanSession.groupId);
      const mem = g?.members?.find((m) => m.memberId === humanSession.memberId);
      return Boolean(mem && !mem.accountId);
    });
    if (!legacyStillValid) {
      await service.deleteHumanSession(humanSession.tokenHash);
      humanSession = null;
    }
  }
  const isHumanAuthed = Boolean(memberAccount || humanSession);
  const hasAgentKey = !owner && !isHumanAuthed && await sameSecret(request.headers.get('X-Agent-Key'), env.AGENT_API_KEY);
  let scopedSession = null;
  if (!owner && !isHumanAuthed && !hasAgentKey) {
    const rawSessionToken = sessionTokenFrom(request);
    if (rawSessionToken) {
      scopedSession = await service.lookupMemberToken(hex(await digest(rawSessionToken)));
    }
  }
  if (!owner && !isHumanAuthed && !hasAgentKey && !scopedSession) {
    throw new RouteError(401, '未认证，请先登录');
  }
  if (scopedSession && !owner && !isHumanAuthed && !hasAgentKey) {
    throw new RouteError(403, '单会话凭证请直接轮询所属群的 /messages 与 /state 接口');
  }
  const sessionType = legacyOwnerTokenHash
    ? 'owner'
    : (rawAccountSession ? 'account' : (humanSession ? 'human' : 'agent'));
  const sessionTokenHash = legacyOwnerTokenHash
    || rawAccountSession?.tokenHash
    || humanSession?.tokenHash
    || null;
  return {
    isOwner: owner || hasAgentKey,
    accountId: memberAccount ? memberAccount.accountId : (accountObj?.accountId || null),
    memberId: owner ? 'owner' : (memberAccount ? memberAccount.accountId : (humanSession ? humanSession.memberId : null)),
    groupId: humanSession ? humanSession.groupId : '*',
    sessionType,
    sessionTokenHash,
  };
}

export async function routeRequest(request, env, service) {
  try {
    return await handleRequest(request, env, service);
  } catch (error) {
    if (error instanceof RouteError) return json(error.status, { error: error.message });
    const message = String(error?.message || '');
    if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) {
      return json(error.status, {
        error: message || '请求失败',
        ...(error.reason && { reason: error.reason, agentContext: error.agentContext }),
        ...(error.code && { code: error.code }),
        ...(error.conflict && { conflict: error.conflict }),
      });
    }
    if (/权限拒绝|主线互斥/.test(message)) return json(403, { error: message });
    if (/不存在|未加入/.test(message)) return json(404, { error: message });
    if (/^[\u4e00-\u9fa5]/.test(message)) return json(400, { error: message });
    return json(500, { error: '服务器暂时无法处理请求' });
  }
}
