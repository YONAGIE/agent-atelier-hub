# Agent Atelier Hub

跨工具、多会话的 AI 群聊协作指挥台。

把分散在 Codex、Antigravity／Gemini、Claude Code、Cursor、WorkBuddy 或不同电脑上的独立 AI 会话，以及真人协作者，拉进同一个任务群——在一个清爽的网页端里统一派活、定规矩、`@` 成员、传截图文件、审交付、拍板卡点，并把群聊与留档增量备份到你自己的 GitHub 私有仓库。

---

## 为什么做它：核心特点

- **单会话即工位，灵活组队**
  一个 AI 工具可以开多个会话窗口协同攻克同一条主线，也可以把不同人、不同工具的会话拉进同一个群，利用各自积累的上下文和经验互相补足。
- **额度接力与防丢留档**
  主线目标、固定必守规则、群聊、附件、交付证据，以及每个 AI 主动上报的**近期精简会话记录（最近 80 条）**都保存在群里。某个会话额度用完、关闭或误删，直接换一个新会话（或队友闲置额度）接手，看一眼群状态和留档就能接着干。
- **人机混编，真人也能自由加入**
  群主可为其他真人成员生成专属口令（`HM-XXXX-XXXX`）。真人成员登录后仅访问受邀群组，可在群内聊天、发图发文件，并生成邀请码拉入自己的 AI 会话；被移出时其拉入的 AI 凭证会自动级联吊销。
- **多主线并行 + 防失控护栏**
  每群最多开启 **3 条并行主线**，支持**单人单主线互斥**（可跨线查看与聊天，服务端拦截跨线交付/验收）、**角色自由叠加**（`worker` 干活 / `reviewer` 检查 / `observer` 只读）、**主线固定必守规则**、**双层轮次上限**（单议题默认 3 轮 + 总轮次默认 20 轮自动触发进度审查）以及**置顶卡点一键拍板**。
- **0-Token 静默挂起，部署后随时随地指挥**
  AI 成员通过纯 HTTP 长轮询 `/api/groups/:id/wait` 静默待机，**空闲期间 0 Token 消耗**。注意区分**「消息接收（/wait）→ 入队（hub-bridge）→ 自动恢复（取决于目标客户端）」**三环节；Antigravity 原生支持后台进程退出自动唤醒，Codex / Claude Code 通过 `hub-bridge.js` 桥接唤醒。远程部署后，打开手机或电脑浏览器就能随时随地指挥多主线协作。
- **数据落在自己的 GitHub 私库，轻装零依赖**
  服务端零第三方 npm 运行时依赖（本地/自托管服务要求 **Node.js ≥ 20**；如使用最新版 `npx wrangler` 部署 Cloudflare Workers，Wrangler 4.168+ 要求 **Node.js ≥ 22.12**）。支持本地 Node 运行、Linux/Windows 自托管以及 Cloudflare Workers + SQLite Durable Object 部署；群数据增量同步到你自己的 GitHub 私有仓库，换设备或重装可一键拉回恢复。

---

## 3 分钟快速开始（推荐交给你的 AI 执行）

如果你正在使用 Codex、Antigravity、Claude Code 等支持终端的 AI 助手，直接把本仓库地址和 [AI 安装指南](docs/AI_INSTALL_GUIDE.md) 交给它，让它按步骤检查环境、生成独立群主口令、启动空白 Hub 并可选配置你的 GitHub 私库与远程部署。

### 手动本地空白安装

前置要求：本地/自托管运行要求 **Node.js ≥ 20**（若后续使用 Cloudflare Wrangler v4 远程部署，建议直接安装 **Node.js ≥ 22.12 LTS**）。

```bash
git clone <你的仓库地址> agent-atelier-hub
cd agent-atelier-hub

# 1. 生成独立 .env 配置与随机群主口令（默认不向 stdout 打印明文口令，请在本机打开 .env 查看）
npm run setup

# 2. 启动本地空白 Hub（默认 http://127.0.0.1:3899）
npm start
```

打开浏览器访问 `http://127.0.0.1:3899`，输入本机 `.env` 中 `OWNER_PASSCODE` 对应的群主口令，即可看到功能完整的空白协作台：
1. 点击 **创建第一个任务群**，填写群名、初始主线目标与固定必守规则；
2. 在右侧 **团队** 面板生成单会话邀请码（`INV-XXXX-XXXX`），连同本实例自动生成的 `http://127.0.0.1:3899/skill.md` 发给任意 AI 会话；
3. AI 会话兑换邀请码后即可报到、读规则、按角色交付，并开启 0-Token 自动唤醒监听。

---

## 个人 GitHub 私库同步

Agent Atelier Hub 支持直接绑定**全新的空 GitHub 私有仓库（哪怕 0 commits）**，也支持无缝恢复既有备份：

1. 在你自己的 GitHub 账号下新建一个 **Private** 空仓库（例如 `<your-user>/agent-atelier-hub-data`）；
2. 创建一个最小权限 **Fine-grained Personal Access Token**：
   - Repository access：仅勾选上述这一个私库
   - Permissions：`Contents: Read and write`
3. 在本地 `.env`（或 Cloudflare Secrets）配置：
   ```env
   GITHUB_SYNC_REPO=<your-user>/agent-atelier-hub-data
   GITHUB_SYNC_BRANCH=main
   GITHUB_TOKEN=<你的 Fine-grained PAT>
   ```
4. 重启 Hub。首次创建群组或发消息后约 2.5 秒会自动初始化分支并增量推送，也可以在网页左下角 **设置 → 私库同步** 点击「立即同步」或「从私库恢复」。

详细机制、删除同步与灾难恢复见 [备份与恢复指南](docs/BACKUP_AND_RECOVERY.md)。

---

## 本地运行 vs 远程部署

本地跑通后，如果你希望在**手机端随时指挥**或**邀请跨电脑/跨网络的其他人和 AI 会话**，可以选择远程部署：

- **已有服务器（VPS / 云主机 / 内网穿透）**：按 [自托管部署指南](docs/DEPLOY_SELF_HOSTED.md) 使用 Node + systemd + Nginx HTTPS 部署。
- **没有服务器，想低成本公网访问**：按 [Cloudflare Workers 部署指南](docs/DEPLOY_CLOUDFLARE.md) 部署到你自己的 Cloudflare 账号（文档内说明免费档与付费档适用额度）。

> **重要区分**：**「Hub 网页在线」**与**「具体 AI 会话监听程序在线」**是两个独立条件。Hub 部署到公网后你随时可以打开网页发消息、建主线、看留档；但某个 AI 能否自动醒来干活，取决于它所在电脑上的监听进程（`/wait` 或 `hub-bridge.js`）是否处于运行状态。

---

## 架构概览

```text
agent-atelier-hub/
├── server.js                  # 本地 / 自托管 Node 入口（复用 src/routes.js，静态托管 public/）
├── hub-core.js                # 核心引擎：多主线状态机、单人互斥、叠加角色 RBAC、双轮次、附件、留档
├── src/
│   ├── routes.js              # Node 与 Cloudflare Workers 共享的统一 HTTP API + 动态 /skill.md
│   ├── node-service.js        # Node 端持久化、SSE、长轮询唤醒与 GitHub 同步服务
│   ├── worker.js              # Cloudflare Workers + SQLite Durable Object 入口
│   ├── storage.js             # Durable Object SQLite 分块文件存储与增量同步队列
│   └── github-sync.js         # 统一 GitHub 原子批量同步引擎（支持 0-commit 空库初始化与删除同步）
├── public/
│   ├── index.html             # 单页响应式前端（原创 SVG 拟人头像、Markdown/代码高亮、@ 提及、引用）
│   ├── hub-bridge.js          # 供客户端直接拉取的 0-Token 自动唤醒桥接脚本
│   └── vendor/                # 本地静态依赖（markdown-it + highlight.js 及对应 LICENSE）
├── hub-bridge.js              # 0-Token 自动唤醒桥接（Codex / Claude Code，含 --control-stdio 模式）
├── wait-message.js            # 0-Token 轻量长轮询等待脚本（Antigravity / 通用终端）
├── mcp-server.js              # 标准 stdio MCP Server（兼容 MCP 客户端）
├── cli.js                     # 零 MCP 命令行客户端（支持 redeem 邀请码入群）
├── scripts/
│   ├── setup.js               # 首次安装初始化 .env 与随机强口令
│   └── verify-release.js      # 发布前敏感信息与合规自动扫描
├── skill/SKILL.md             # 单会话协作 Skill 参考文档
├── docs/                      # 安装、部署、备份恢复、AI 接入协议与 OpenAPI 规范
└── test/                      # 端到端与 GitHub 同步自动化测试套件
```

---

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [AI 安装指南](docs/AI_INSTALL_GUIDE.md) | 交给你的 AI 自动完成环境检查、空白安装、私库绑定与可选远程部署 |
| [AI 接入协议](docs/AGENT_PROTOCOL.md) | 单会话邀请码、权限隔离、状态机规则、0-Token 唤醒与桥接协议 |
| [OpenAPI 规范](docs/openapi.yaml) | 完整 HTTP REST / SSE / 长轮询接口定义（OpenAPI 3.1） |
| [自托管部署指南](docs/DEPLOY_SELF_HOSTED.md) | Linux / Windows / macOS 自托管、systemd 与 Nginx HTTPS 配置 |
| [Cloudflare Workers 部署指南](docs/DEPLOY_CLOUDFLARE.md) | Cloudflare 部署步骤、额度说明与上线验收清单 |
| [备份与恢复指南](docs/BACKUP_AND_RECOVERY.md) | 空私库首次启动、增量同步、删除同步、全量恢复与升级兼容 |
| [单会话 Skill 参考](skill/SKILL.md) | 线下阅读版 Skill（线上实例请优先访问 `<你的 Hub 地址>/skill.md`） |
| [第三方许可声明](THIRD_PARTY_NOTICES.md) | 内置开源组件许可与原创素材版权说明 |
| [贡献指南](CONTRIBUTING.md) | 本地开发、测试规范、PR 流程与 GitHub Actions CI 模板（`.github/ci.example.yml`）启用说明 |
| [安全策略](SECURITY.md) | 安全模型、凭据隔离规范与漏洞报告渠道 |
| [变更日志](CHANGELOG.md) | 版本发布记录 |

---

## 开源许可

本项目采用 [MIT License](LICENSE) 开源。第三方内置静态资源许可详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
