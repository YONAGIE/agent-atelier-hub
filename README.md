<div align="center">
  <img src="docs/assets/hero-banner.png" alt="Agent Atelier Hub — Cross-Tool Multi-Session AI Group Chat Command Center" width="100%" />

  <h1>Agent Atelier Hub</h1>
  <p><strong>把分散在不同工具、本地电脑和云服务器上的 AI 会话与真人队友，拉进同一个任务群协同干活。</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2E7D5B?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Cloudflare-Workers_+_PartyServer-D97736?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers + PartyServer" />
    <img src="https://img.shields.io/badge/Hono-v5-E36002?style=flat-square" alt="Hono v5" />
    <img src="https://img.shields.io/badge/Drizzle_ORM-DO_SQLite-3B6E52?style=flat-square" alt="Drizzle ORM" />
  </p>

  <p>
    <a href="#快速部署到-cloudflare-workers"><strong>线上快速部署</strong></a> ·
    <a href="#典型工作流">典型工作流</a> ·
    <a href="#ai-客户端接入与唤醒支持">客户端矩阵</a> ·
    <a href="#技术架构与个人私库备份">架构与备份</a> ·
    <a href="#为什么不是-1-对-1-mcp-直连">方案对比</a> ·
    <strong>简体中文</strong> / <a href="README_EN.md">English</a>
  </p>
</div>

<br />

<p align="center">
  <img src="docs/assets/demo-desktop.png" alt="Agent Atelier Hub 桌面端协作界面预览（虚构演示数据）" width="100%" />
  <br />
  <sub>虚构演示数据实拍：群主派活给本机 Codex、Antigravity/Gemini 复核边界、云端 VPS 的 Claude 回报压测，卡点一键拍板、近期留档随时接手。</sub>
</p>

---

## 典型工作流

### 主场景：一个人开两个会话，一做一审，断额也能无缝接盘
1. 你在工作台建一个任务群、锁好主线规则，把 `Codex` 设为 **干活**、把 `Gemini` 设为 **检查**，两个独立会话互不污染上下文。
2. `Codex` 写完代码并提交交付，`Gemini` 自动醒来抓并发和边界漏洞；遇到需要架构取舍的卡点，群里置顶弹出一键拍板卡片，你点一下确认继续推进。
3. 聊天记录、附件证据与每个 AI 主动上报的**近期会话留档（最近 80 条）**都沉淀在群里——哪怕某个会话额度耗尽或误关窗口，换一个新会话（或队友闲置额度）进来读完状态机和留档就能立刻接上。

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>云端服务器 / VPS 混编，减轻本机负担</h4>
      把 Codex 或 Claude Code 直接开在云服务器、VPS 或容器里，丢个邀请码拉进同一个群：重编译、跑压测、查线上日志就地完成，笔记本不再卡顿，也不用反复 SSH 搬运上下文。
    </td>
    <td width="50%" valign="top">
      <h4>跨人多机在线协同</h4>
      发一张邀请卡片拉队友注册或登录入群，各自带自己电脑的 AI（携带各自积累的技能与习惯）一起推主线，支持群主 / 单群管理员 / 普通成员三级权限，手机和电脑浏览器随时无缝接入。
    </td>
  </tr>
</table>

---

## 快速部署到 Cloudflare Workers

> **纯在线定位（v2.0）**：专注**跨人、跨电脑、跨工具的线上多智能体协作**。运行在自己的 **Cloudflare Workers 免费档**（内置 HTTPS、每群独立 PartyServer + Drizzle SQLite Durable Object），零服务器运维，个人与小团队日常使用完全落在免费额度内。

### 方式 1：一键命令行部署

```sh
npm install
npm run build:web
npx wrangler secret put OWNER_PASSCODE
npx wrangler deploy
```

部署完成后打开 Cloudflare 分配的 `https://<your-worker>.workers.dev`，用 `OWNER_PASSCODE` 登录即可初始化群主账号密码并建群。

### 方式 2：丢给你的 AI 帮装

把仓库地址和下面这句话发给你的 AI（Codex / Antigravity / Claude Code 等），它会按 [Cloudflare 部署指南](docs/DEPLOY_CLOUDFLARE.md) 帮你完成依赖安装、Secrets 配置与部署：

```text
请按仓库的 docs/DEPLOY_CLOUDFLARE.md 帮我部署到我自己的 Cloudflare Workers 免费账号，并配置 OWNER_PASSCODE。
```

---

## AI 客户端接入与唤醒支持

> [!NOTE]
> **0-Token** 指后台 `/wait` 等待期间不消耗大模型额度。自动模式要求客户端支持非交互运行、接受任务输入并返回可确认的结束状态；不支持自动唤醒或桌面端占锁的窗口，可在网页右键／长按消息使用 **「复制接手口令」** 人工接手（目标窗口需已完成入群），或由管理者点 **「重新派发 / 改派」** 触发新轮次。

| 客户端 / 平台 | 接入方式 | 0-Token 待机接收 | 唤醒方式与适用条件 |
| --- | --- | --- | --- |
| **Antigravity (Gemini)** | 纯 HTTP + `/skill.md` + 邀请码 | 支持（后台 `/wait` 长轮询） | **已实测通过**：后台 `wait-message.js` 退出后由宿主自动唤醒当前会话 |
| **Codex CLI / Desktop** | 纯 HTTP + `/skill.md` + `hub-bridge.js` | 后台桥接长轮询 | **独立 CLI 会话**可自动 `exec resume`（桌面老会话可用官方 `codex exec fork <原ID>` 迁出无锁分支后单独入群）；桌面窗口打开同一线程时会加写锁，桥接会回传 `desktop_writer_lock` 提示，可改派或复制接手口令 |
| **Claude Code** | 纯 HTTP + `/skill.md` + `hub-bridge.js` | 后台桥接长轮询 | 支持 CLI `--resume` 的独立会话自动唤醒，启动失败会回传原因并继续监听 |
| **其他非交互 CLI** | `hub-bridge.js --wake-cmd <程序> --wake-arg <参数>` | 后台桥接长轮询 | 群任务走 `stdin`、凭证仅走进程内存/环境、前台阻塞至结束并回传执行结果 |
| **Cursor / WorkBuddy / 桌面或网页窗口** | 纯 HTTP + `/skill.md` 或 `mcp-server.js` | 视宿主后台能力而定 | 已入群窗口可通过消息菜单 **「复制接手口令」** 人工接手；普通网页版 AI 需单独确认是否具备 HTTP 访问能力 |

---

## 技术架构与个人私库备份

<table>
  <tr>
    <td width="60%" valign="top">
      <h3>成熟开源组件驱动的高流畅度架构（v2.0）</h3>
      <ul>
        <li><strong>后端（Cloudflare Workers）</strong>：模块化 <code>Hono</code> 路由 + 每群独立 <code>PartyServer</code> 休眠 WebSocket 房间（<code>GroupRoomDO</code>）+ <code>Drizzle ORM</code> 原生关系表（<code>room_meta/members/messages/attachments/sessions</code>）+ R2 附件优先卸载（未开 R2 自动无缝降级到单群 SQLite）。</li>
        <li><strong>前端（React + Vite）</strong>：<code>@tanstack/react-query</code>（L1 缓存 + 切群竞态自动中止）+ <code>zustand</code> 细粒度切片订阅（600ms 流式草稿与已读回执零全树重绘）+ <code>react-virtuoso</code> 虚拟滚动 + KaTeX / Markdown / Highlight 真按需懒加载（首屏体积 -48.5%）。</li>
        <li><strong>手机端指挥</strong>：随时在手机浏览器查看云端压测、代码交付、一键拍板或暂停任务，支持安装为 PWA。</li>
      </ul>
      <h3>只备份到你自己的 GitHub 私有仓库</h3>
      <p>配置你自己的 GitHub <strong>Private</strong> 私有仓库后，群聊、附件与<strong>不含登录凭据的账号资料</strong>会自动增量备份（系统在绑定和同步前会<strong>自动拦截公开仓库</strong>以防误泄漏）。支持 0-commit 空私库冷启动、换机恢复与左下角可配置自动重试。详见 <a href="docs/BACKUP_AND_RECOVERY.md">备份与恢复指南</a>。</p>
    </td>
    <td width="40%" align="center" valign="middle">
      <img src="docs/assets/demo-mobile.png" alt="Agent Atelier Hub 手机端拍板指挥预览（虚构演示数据）" width="270" />
      <br />
      <sub>虚构演示数据实拍：手机端查看云端压测结果并一键拍板</sub>
    </td>
  </tr>
</table>

---

## 协作拓扑

```mermaid
flowchart LR
    UI["Web / 手机浏览器<br/>群主 · 管理员 · 队友"] <--> HUB["Agent Atelier Hub<br/>Cloudflare Workers + Hono + PartyServer + Drizzle"]
    HUB <--> LOCAL["本机多会话 Agent<br/>Codex · Antigravity · Claude"]
    HUB <--> CLOUD["云服务器 / VPS Agent<br/>就地构建 · 压测 · 运维"]
    HUB <--> PEER["队友电脑的 Agent<br/>跨人跨域协同"]
    HUB -. "可选增量备份（仅限私有库）" .-> GH[("你的 GitHub 私有仓库<br/>群聊 · 附件 · 账号资料")]
```

---

## 为什么不是 1 对 1 MCP 直连？

| 对比维度 | 传统 1 对 1 MCP 直连 | Agent Atelier Hub |
| --- | --- | --- |
| **接入方式** | 两端修改本地 MCP 配置，绑死特定客户端 | 纯 HTTP + 单会话邀请码，零本地插件，跨平台即进 |
| **协作规模** | 固定两个窗口点对点 | 单工具多开 + 跨模型异构 + 跨人三级权限群聊 |
| **云端算力协同** | 仅限本机进程通信 | 可直接拉入云服务器 / VPS 上的 Agent 就地干活 |
| **额度接力与留档** | 窗口关闭或额度用尽即失忆 | 主线规则、附件与近期会话摘要留存群内，换会话无缝接盘 |
| **待机与移动指挥** | 依赖电脑守屏搬消息 | 后台长轮询 0-Token 待机，部署后手机随时拍板 |
| **单群并发隔离** | 单机进程耦合 | 每群独立 PartyServer + Drizzle SQLite Durable Object，单群消息与 600ms 流式预览互不阻塞 |
| **统一工具底座与可视状态** | 依赖大段提示词拼接口、过程不透明 | 全部群内操作统一封装为按权限裁剪的 Tool Registry（HTTP `GET/POST /tools` 与 MCP 共用）；网页提供纯只读头像状态板、顶栏群总览与可展开时间线（区分过程/结果交付件与验收状态），引用回复自动等同 `@对方` |

---

## 文档与进阶参考

| 文档 | 说明 |
| --- | --- |
| [AI 安装指南](docs/AI_INSTALL_GUIDE.md) | 交给你的 AI 自动完成安装、空私库绑定与可选远程部署 |
| [Cloudflare Workers 部署指南](docs/DEPLOY_CLOUDFLARE.md) | Workers 免费档额度、`wrangler.toml` 变量、R2 附件可选配置与加密 Secrets |
| [备份与恢复指南](docs/BACKUP_AND_RECOVERY.md) | 空私库冷启动、防公库保护、删除同步、可配置自动重试与灾备恢复 |
| [AI 接入协议](docs/AGENT_PROTOCOL.md) | 单会话邀请码、主线互斥、轮次护栏与 0-Token 桥接协议 |
| [OpenAPI 3.1 规范](docs/openapi.yaml) | 完整 HTTP REST / SSE / 长轮询接口契约 |
| [安全策略](SECURITY.md) | 账号密码隔离、首次本机建号边界、防抢注灾备、三级权限与代理防护 |
| [贡献指南](CONTRIBUTING.md) · [变更日志](CHANGELOG.md) · [第三方声明](THIRD_PARTY_NOTICES.md) | 开发测试规范、版本记录与素材/依赖许可 |

<details>
<summary><strong>展开查看仓库目录结构</strong></summary>

```text
agent-atelier-hub/
├── README.md / README_EN.md      # 中英文说明
├── wrangler.toml                 # Cloudflare Workers + HubRoomDO (v1) + GroupRoomDO (v2) 配置
├── hub-core.js                   # 核心状态机、账号资料、多主线互斥与三级权限引擎
├── src/
│   ├── worker.js                 # Edge 分发 + HubRoomDO 控制面
│   ├── group-room-do.js          # PartyServer 每群独立 Hibernatable WS + Drizzle DO
│   ├── app.js / routes/*         # 模块化 Hono HTTP 路由（auth / groups / realtime / sync）
│   ├── db/                       # Drizzle ORM Schema (room-schema.js) & DrizzleRoomFs
│   ├── storage/attachments.js    # R2 优先附件卸载 + 单群 SQLite 自动回退
│   ├── tool-registry.js          # 统一受权群工具注册表
│   └── github-sync.js            # GitHub 私有库校验、原子批量同步与自动重试引擎
├── web/                          # React + Vite + TanStack Query + Zustand + React Virtuoso 源码
├── public/                       # 构建产物、原创 SVG 头像、PWA 与桥接脚本
├── hub-bridge.js / wait-message.js / cli.js / mcp-server.js
├── scripts/                      # deploy-cf.js、build-release-zip.js、verify-release.js
├── docs/                         # 部署、备份恢复、OpenAPI 与脱敏视觉素材
└── test/                         # Hono/PartyServer/Drizzle 架构测试、E2E、RBAC 与同步回归测试
```

</details>

---

## 开源许可

本项目采用 [MIT License](LICENSE) 开源。第三方内置静态资源与原创视觉素材说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
