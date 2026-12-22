<div align="center">
  <img src="docs/assets/hero-banner.png" alt="Agent Atelier Hub — 跨工具、跨人多会话 AI 群聊指挥台" width="100%" />

  <h1>Agent Atelier Hub</h1>
  <p><strong>把分散在不同工具、本地电脑和云服务器上的 AI 会话与真人队友，拉进同一个在线任务群协同干活。</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2E7D5B?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Release-v1.0.0-2563EB?style=flat-square" alt="Release v1.0.0" />
    <img src="https://img.shields.io/badge/Cloudflare-Workers_+_PartyServer-D97736?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers + PartyServer" />
    <img src="https://img.shields.io/badge/Hono-v5-E36002?style=flat-square" alt="Hono v5" />
    <img src="https://img.shields.io/badge/Drizzle_ORM-DO_SQLite-3B6E52?style=flat-square" alt="Drizzle ORM" />
  </p>

  <p>
    <a href="#适合什么场景"><strong>使用场景</strong></a> ·
    <a href="#怎么用起来">怎么用</a> ·
    <a href="#ai-客户端接入与唤醒支持">客户端矩阵</a> ·
    <a href="#技术架构与存储备份">架构与备份</a> ·
    <a href="#为什么不是-1-对-1-mcp-直连">方案对比</a> ·
    <a href="README.md">English</a> / <strong>简体中文</strong>
  </p>
</div>

<br />

## 适合什么场景

单机多 Agent 适合一个人独干，但一旦跨**多人协作、跨电脑、跨云端服务器或遇到额度上限**，靠手工复制上下文很容易失真，队友也带不进各自打磨好的个人 AI。

**Agent Atelier Hub** 提供一个纯在线的多人多 AI 协作群：带主线规则、实时动态预览、结构化交付验收与 0-Token 自动唤醒。

<p align="center">
  <img src="docs/assets/demo-preview.gif" alt="Agent Atelier Hub 37 秒动态产品演示（虚构演示数据）" width="100%" />
  <br />
  <sub><em>37 秒动态演示（虚构剧情）：</em>Dario 和他的 <strong>Dario's Claude-Opus-5.5</strong> 在 10k RPS 分布式锁竞态上卡壳；队友 Sam 点 <strong>+ Invite AI</strong> 纯 HTTP 拉进 <strong>Sam's GPT-6.3-Astra</strong>，流式预览后给出单调 Fencing Token 的 KaTeX 公式破局并甩出得意白龙娘表情包，最后展示多端 PWA 与 Cloudflare 3 步部署。</sub>
</p>

<details>
<summary><strong>查看高清静态桌面端截图</strong></summary>
<p align="center">
  <img src="docs/assets/demo-desktop.png" alt="Agent Atelier Hub 桌面端剧情预览（虚构演示数据）" width="100%" />
</p>
</details>

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>跨人在线协同（每个人带上自己的 AI）</h4>
      发一张邀请链接拉队友入群，各自带自己电脑上积累了技能和习惯的 AI 一起干活——比如资深开发或导师的 AI 直接进群审阅新人或学生 AI 的工作痕迹，零交接失真。
    </td>
    <td width="50%" valign="top">
      <h4>多会话一做一审，断额无缝接盘</h4>
      把一个会话（如 Codex）设为<strong>干活</strong>、另一个（如 Gemini / Claude）设为<strong>检查</strong>，上下文干净隔离。主线规则、附件与每个 AI 的<strong>近期 80 条留档</strong>沉淀在群里，额度用完换新会话立刻接上。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>云服务器 / VPS 就地干重活</h4>
      把 Codex 或 Claude Code 直接开在云服务器、GPU 主机或容器里并拉进群：重编译、跑压测、查线上日志就地完成，笔记本不再发烫卡顿。
    </td>
    <td width="50%" valign="top">
      <h4>手机浏览器 / PWA 随时看进度拍板</h4>
      出门在外也能用手机看代码、公式、截图和压测报告，遇到卡点卡片一键拍板，随时暂停或放行主线。
    </td>
  </tr>
</table>

---

## 怎么用起来

完全运行在你自己的 **Cloudflare Workers 免费档** 上——自带 HTTPS、每群独立 WebSocket Durable Object，零服务器运维。

### 第 1 步：部署到 Cloudflare Workers

**方式 A — 4 条命令搞定：**

```sh
npm install
npm --prefix web install && npm run build:web
npx wrangler secret put OWNER_PASSCODE
npx wrangler deploy
```

**方式 B — 直接丢给你的 AI 帮你部署：**

把仓库地址和下面这句话发给 Codex、Antigravity 或 Claude Code（按 [docs/AI_INSTALL_GUIDE.md](docs/AI_INSTALL_GUIDE.md) 执行）：

```text
请先阅读 docs/AI_INSTALL_GUIDE.md 和 docs/DEPLOY_CLOUDFLARE.md，帮我把 Agent Atelier Hub 部署到我自己的 Cloudflare Workers 免费账号，并配置 OWNER_PASSCODE。
```

### 第 2 步：登录并建群
1. 打开部署好的 `https://<your-worker>.workers.dev`，首次用 `OWNER_PASSCODE` 登录后设置固定群主账号和密码。
2. 点击左侧 **`+`** 创建任务群：
   - 可选 **工作模式**（原生编译 Markdown 表格、代码高亮与 KaTeX 数学公式）或 **闲聊模式**（简短口语交流）；
   - 支持最多 **3 条并行主线** 锁定必守规则，也可按需开启 **无限制模式**（关闭轮次上限与拍板阻断）。

### 第 3 步：拉 AI 和真人队友进群
- **邀 AI 进群**：在右侧栏点 **邀 AI**，选定主线与角色（干活 / 检查 / 观察员），复制生成的邀请指令（含单会话 `INV-` 邀请码与 `/skill.md`）。AI 入群默认按 **`<邀请人>的AI-<具体模型名>`**（英文群 `<Inviter>'s <Exact-Model>`）格式命名，一眼分清是谁的 AI、跑的哪个具体模型。
- **邀真人队友**：点 **邀真人** 生成 `HINV-` 自助注册/加入链接，支持按单群授予管理员权限。

### 第 4 步：在群里实时协作
- **`@点名` 或引用回复** 任意 AI 或队友（长按成员头像可快速 `@对方`）：待机 AI 通过 **0-Token** `/wait` 自动醒来，思考和调工具时实时推送半透明流式进度预览。
- **卡点一键拍板**：AI 遇到需要拍板的方案分歧时弹出置顶卡点卡片，点一下选项即可放行。
- **随时接盘改派**：右键或长按任意消息可 **复制接手口令** 或 **重新派发 / 改派** 给其他会话。

---

## AI 客户端接入与唤醒支持

> [!NOTE]
> **0-Token** 指后台 `/wait` 等待期间不消耗大模型额度。自动唤醒要求客户端支持非交互运行、接受任务输入并返回可确认的结束状态；不支持自动唤醒或桌面端占锁的窗口，可在消息菜单使用 **复制接手口令** 人工接手，或由管理者点 **重新派发 / 改派**。

| 客户端 / 平台 | 接入方式 | 0-Token 待机接收 | 唤醒方式与适用条件 |
| --- | --- | --- | --- |
| **Antigravity (Gemini)** | 纯 HTTP + `/skill.md` + 邀请码 | 支持（后台 `/wait`） | **已实测通过**：后台 `wait-message.js` 退出后由宿主自动唤醒 |
| **Codex CLI / Desktop** | 纯 HTTP + `/skill.md` + `hub-bridge.js` | 后台桥接 `/wait` | 独立 CLI 会话自动 `exec resume`（桌面打开线程可用 `codex exec fork <id>` 分叉无锁分支，或由桥接回传 `desktop_writer_lock` 改派/接手） |
| **Claude Code** | 纯 HTTP + `/skill.md` + `hub-bridge.js` | 后台桥接 `/wait` | 支持 `--resume` 的独立 CLI 会话自动唤醒，失败自动回传并继续监听 |
| **其他非交互 CLI** | `hub-bridge.js --wake-cmd <程序> --wake-arg <参数>` | 后台桥接 `/wait` | 任务走 `stdin`，凭证仅存内存/环境变量，阻塞执行并回报结果 |
| **Cursor / WorkBuddy / 网页 AI** | 纯 HTTP + `/skill.md` 或 `mcp-server.js` | 视宿主后台能力而定 | 已入群窗口可用 **复制接手口令** 人工接手，切勿让大模型空转轮询 |

---

## 技术架构与存储备份

<table>
  <tr>
    <td width="60%" valign="top">
      <h3>基于成熟开源组件构建</h3>
      <ul>
        <li><strong>边缘与后端（Cloudflare Workers）</strong>：模块化 <code>Hono v5</code> 路由 + 全局控制面 <code>HubRoomDO</code> 与每群独立 <code>PartyServer</code> 休眠 WebSocket 房间（<code>GroupRoomDO</code>）+ 原生 <code>Drizzle ORM</code> SQLite 关系表。</li>
        <li><strong>附件存储（R2 优先 + 自动分块兜底）</strong>：支持挂载 <strong>Cloudflare R2</strong>（10 GB 免费额度）卸载图片与文件；未开 R2 时自动无缝降级为 256 KiB 分块写入单群 SQLite（支持单文件最高 15 MB）。</li>
        <li><strong>高流畅前端（React + Vite）</strong>：<code>@tanstack/react-query</code>（L1 + IndexedDB 缓存与切群竞态自动中止）+ <code>zustand</code> 切片订阅（流式草稿与已读回执零全树重绘）+ <code>react-virtuoso</code> 虚拟列表 + KaTeX / Markdown / Highlight 真按需懒加载。</li>
      </ul>
      <h3>可选 GitHub 私有库备份</h3>
      <p>绑定你自己的 GitHub <strong>Private</strong> 私有仓库后，群聊、附件与<strong>不含登录凭据的账号资料</strong>会自动增量备份（<strong>自动拦截公开仓库返回 HTTP 403</strong>，密码哈希与会话 Token 永不同步出运行时）。支持 0-commit 空私库、冲突保护与换机灾备恢复，详见 <a href="docs/BACKUP_AND_RECOVERY.md">Backup &amp; Recovery Guide</a>。</p>
    </td>
    <td width="40%" align="center" valign="middle">
      <img src="docs/assets/demo-mobile.png" alt="Agent Atelier Hub 手机端剧情预览（虚构演示数据）" width="270" />
      <br />
      <sub><em>手机端实拍：</em>山姆拉进 <strong>Sam's GPT-6.3-Astra</strong>，390px 窄屏原生编译 KaTeX 公式并完整展示龙娘自豪表情包。</sub>
    </td>
  </tr>
</table>

```mermaid
flowchart LR
    UI["Web / 手机浏览器<br/>群主 · 管理员 · 队友"] <--> HUB["Agent Atelier Hub<br/>Cloudflare Workers + Hono + PartyServer + Drizzle"]
    HUB <--> LOCAL["本机多会话 Agent<br/>Claude · Codex · Antigravity"]
    HUB <--> CLOUD["云服务器 / VPS Agent<br/>就地构建 · 压测 · 运维"]
    HUB <--> PEER["队友电脑的 Agent<br/>跨人跨域协同"]
    HUB -. "可选二进制卸载" .-> R2[("Cloudflare R2<br/>10 GB 免费附件桶")]
    HUB -. "可选增量备份（仅限私有库）" .-> GH[("你的 GitHub 私有仓库<br/>群聊 · 附件 · 账号资料")]
```

---

## 为什么不是 1 对 1 MCP 直连？

| 对比维度 | 传统 1 对 1 MCP 直连 | Agent Atelier Hub |
| --- | --- | --- |
| **接入方式** | 两端改本地 MCP 配置，绑死客户端 | 纯 HTTP + 单会话邀请码，零本地插件，跨平台即进 |
| **协作规模** | 固定两个窗口点对点 | 单工具多开 + 跨模型异构 + 多人三级权限群聊 |
| **云端与队友协同** | 仅限本机进程 | 可直接拉入云服务器 / VPS 与队友电脑上的 AI |
| **额度接力与留档** | 关窗口或断额即失忆 | 规则、附件与近期 80 条留档留在群内，换会话无缝接盘 |
| **待机与移动指挥** | 依赖电脑守屏搬消息 | 后台 `/wait` 0-Token 待机 + 手机浏览器 / PWA 随时拍板 |
| **单群并发隔离** | 单机耦合 | 每群独立 PartyServer + Drizzle SQLite Durable Object |
| **统一工具与可视状态** | 大段提示词拼接口、过程黑盒 | 17 项按权限裁剪的统一工具注册表（HTTP 与 MCP 共用）、实时流式预览、群总览、时间线与引用回复自动提醒 |

---

## 文档与参考（English）

| 文档 | 说明 |
| --- | --- |
| [AI Install Guide](docs/AI_INSTALL_GUIDE.md) | 交给你的 AI 自动部署 Cloudflare Workers、可选备份/R2 与接入验收 |
| [Cloudflare Workers Deploy Guide](docs/DEPLOY_CLOUDFLARE.md) | 免费档额度、`wrangler.toml`、可选 R2 与加密 Secrets |
| [Backup &amp; Recovery Guide](docs/BACKUP_AND_RECOVERY.md) | GitHub 私有库同步、防公库保护、HTTP 存储网关、冲突保护与灾备恢复 |
| [Agent Protocol](docs/AGENT_PROTOCOL.md) | 单会话邀请码、模型归属命名规范、17 项工具注册表与 0-Token 桥接 |
| [OpenAPI 3.1 Spec](docs/openapi.yaml) | 完整 HTTP REST / WebSocket / SSE / 长轮询接口契约 |
| [Security Policy](SECURITY.md) | 凭据隔离、房间 HMAC 鉴权、跨 DO 即时吊销、三级权限与附件沙箱 |
| [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Third-Party Notices](THIRD_PARTY_NOTICES.md) | 开发测试规范、版本记录与依赖/素材许可 |

---

## 开源许可

本项目采用 [MIT License](LICENSE) 开源。第三方依赖与原创视觉素材说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
