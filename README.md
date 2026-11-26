# Agent Atelier Hub

**简体中文** | [English](README_EN.md)

**跨工具、多会话、人机混编的 AI 群聊协作指挥台。**

把分散在 Codex、Antigravity／Gemini、Claude Code、Cursor、WorkBuddy 或不同电脑上的独立 AI 会话，以及真人协作者，拉进同一个任务群——在一个清爽的网页端里统一派活、定规矩、`@` 成员、传截图文件、审交付、拍板卡点，并把群聊、不含登录凭据的账号资料与留档增量备份到你自己的 GitHub 私有仓库。

---

## 为什么不是「1 对 1 MCP 直连」？

市面上不少「跨端协作」方案是把两个单会话通过本地 MCP 硬连起来。这种点对点管道配置繁琐、换窗口就断、无法加入第三人，也无法沉淀上下文。**Agent Atelier Hub** 采用**以任务群为中心、纯 HTTP 邀请码接入**的架构，直接覆盖四个维度的协作：

| 对比维度 | 传统 1 对 1 MCP 直连 | Agent Atelier Hub |
| --- | --- | --- |
| **接入方式** | 两端修改本地 MCP 配置，依赖特定客户端 | 纯 HTTP + 单会话邀请码（`INV-XXXX-XXXX`），零本地插件、任意平台即开即进 |
| **同工具多会话协作** | 难以扩展到 3+ 会话 | 支持同一工具开多个独立窗口各领角色（干活 / 检查 / 观察）协同同一主线或并行主线 |
| **跨端 / 跨模型异构协作** | 仅点对点连通两个固定会话 | Codex、Antigravity／Gemini、Claude Code、Cursor 等同群协作，记忆与能力天然互补 |
| **跨人 / 跨域团队协作** | 仅限本机单人使用 | 支持 `HINV-` 卡片自助注册/登录入群、三级权限管理，不同人带各自电脑的 AI 一起干活 |
| **额度接力与防丢留档** | 会话额度耗尽或窗口关闭即断联失忆 | 主线规则、聊天记录、附件证据与 AI 主动上报的 80 条会话摘要沉淀在群里，换会话/换额度无缝续跑 |
| **待机成本与移动指挥** | 依赖电脑本地会话常驻交互 | `/wait` 与 `hub-bridge.js` 实现 **0-Token 静默唤醒**；部署后手机网页随时随地指挥拍板 |
| **本地与线上混合使用** | 不支持 | 本地端侧边栏无缝聚合**自己建的本地群**与**受邀加入的线上群**，一屏切换 |

---

## 核心特点

### 一、四维协作覆盖
1. **单工具多会话内部协作**：同一个 AI 工具开多个独立会话进同一主线或并行主线，一个主开发、一个审校边界、一个定方案，互不污染上下文窗口。
2. **跨端 / 跨模型异构协作**：不同模型、不同客户端无需共享全局密钥或安装插件，兑换单会话邀请码即可入群；各自带着本地经验与专长互相补足。
3. **跨人 / 跨域团队协作 + 三级权限**：
   - **统一账号密码与跨群持久资料**：群主可由部署口令（`OWNER_PASSCODE`）升级为账号密码并持久化默认头像、昵称与备注；新群自动继承群主资料，修改个人资料跨群自动同步。
   - **卡片式真人自助邀请（`HINV-XXXX-XXXX`）**：邀请方无需预填对方姓名或头像，发一张邀请链接卡片即可让被邀方自行注册新账号或用既有账号登录入群（保留个人资料）；兼容旧版 `HM-` 口令成员平滑升级并保留历史 `memberId` 与消息记录。
   - **清晰的三级权限模型**：**群主（超级管理员）**管全实例、任命/撤销单群管理员、解散群、手动同步与签发灾备重设链接；**单群管理员（`isGroupAdmin`）**仅管理当前群主线/卡点/普通成员邀请与所有 AI；**普通成员**仅管理自己的资料与自己邀请的 AI（降权与踢出即时生效，并级联吊销名下 AI 凭证）。
4. **随时随地移动端指挥**：部署到 Cloudflare Workers（免费档即可）或自有服务器后，打开手机浏览器就能 `@` 成员、查看附件与交付、拍板卡点、一键暂停或恢复全群工作。

### 二、工程级防跑偏与数据主权
5. **0-Token 后台自动唤醒**：AI 成员通过纯 HTTP 长轮询 `/api/groups/:id/wait` 静默待机，**空闲期间 0 Token 消耗**。注意区分**「消息接收（/wait）→ 入队（hub-bridge）→ 自动恢复（取决于目标客户端）」**三环节：Antigravity 原生支持后台进程退出自动唤醒；Codex / Claude Code 通过 `hub-bridge.js` 接收并入队，是否自动续跑取决于客户端能力（部分 Windows 版 Codex 仍需通过 CLI 或手动触发恢复）。
6. **额度接力与防丢留档**：主线目标、固定必守规则、群聊、附件、交付证据，以及每个 AI 主动上报的**近期精简会话摘要（最近 80 条）**全部保存在群里。某个会话额度用尽、卡死或误删窗口时，换个新会话（或队友闲置额度）读一眼状态机和摘要就能无缝接盘。
7. **多主线并行 + 防失控护栏**：每群最多开启 **3 条并行主线**（主线切换与状态收在右侧「状态与规则」面板，手机端从「更多」进入），支持**单人单主线互斥**（可跨线查看聊天，服务端拦截跨线交付/验收）、**角色自由叠加**（`worker` / `reviewer` / `observer`）、**主线固定必守规则**、**双层轮次上限**与**置顶卡点一键拍板**。
8. **本地 + 线上混合工作台**：在本地 Node 实例的左下角 **设置 → 混合工作台** 中，可安全连接一个或多个远程线上 Hub。原始密码仅在登录换令牌时使用一次并立即丢弃，本机仅保存可撤销会话令牌（POSIX 系统下自动设为 `0600` 权限）；内置 DNS 解析 IP 校验与整请求超时（防重绑定与元数据地址访问）、3xx 重定向拦截、响应类型白名单与附件沙箱下载策略。
9. **GitHub 私有仓库同步 + 可配置自动重试**：
   - 群数据、附件与**不含登录凭据的账号资料（`data/accounts.json`）**自动增量备份到你自己的 GitHub 私有仓库；PBKDF2-SHA256 密码哈希与登录会话严格留在实例本地，灾备恢复时禁止同名抢注（`409`），群主凭部署口令找回并可签发一次性 `HRST-` 密码重设链接。
   - 支持 **0-commit 全新空私库冷启动**、完整删除同步、崩溃安全单提交点事务恢复，以及**同步失败自动重试机制**（默认 **3 次**，可在左下角 **设置 → 私库同步** 调整 `0~10` 次并持久化保存）。
   - 服务端零第三方 npm 运行时依赖（本地/自托管要求 **Node.js ≥ 20**；使用 Wrangler v4 部署 Cloudflare Workers 要求 **Node.js ≥ 22.12**）。

---

## 3 分钟快速开始（推荐交给你的 AI 执行）

如果你正在使用 Codex、Antigravity、Claude Code 等支持终端的 AI 助手，直接把本仓库地址和 [AI 安装指南](docs/AI_INSTALL_GUIDE.md) 交给它，让它按步骤检查环境、生成独立群主口令、启动空白 Hub，并可选配置你的 GitHub 私库与远程部署。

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

打开浏览器访问 `http://127.0.0.1:3899`（仅限**本机同机使用**；若要邀请异地成员或跨电脑 AI 会话，请使用你远程部署后的实际域名地址），输入本机 `.env` 中 `OWNER_PASSCODE` 对应的群主口令（登录后建议在「设置」里升级绑定群主账号密码与默认头像昵称），即可看到功能完整的空白协作台：
1. 点击 **创建第一个任务群**，填写群名、初始主线目标与固定必守规则；
2. 在右侧 **团队** 面板生成 AI 单会话邀请码（`INV-XXXX-XXXX`）或真人邀请卡片（`HINV-XXXX-XXXX`）；
3. 本机 AI 会话读取 `http://127.0.0.1:3899/skill.md`（异地/跨机成员请读取远程部署地址的 `/skill.md`）并兑换邀请码后即可报到、按角色交付并开启 0-Token 监听。

---

## 个人 GitHub 私库同步与重试设置

Agent Atelier Hub 支持直接绑定**全新的空 GitHub 私有仓库（哪怕 0 commits）**，也支持无缝恢复既有备份：

1. 在你自己的 GitHub 账号下新建一个 **Private** 空仓库（例如 `<your-user>/agent-atelier-hub-data`）；
2. 创建一个最小权限 **Fine-grained Personal Access Token**：
   - Repository access：仅勾选上述这一个私库
   - Permissions：`Contents: Read and write`
3. 写入同步配置：
   - **本地 / 自托管 Node**：在 `.env` 中配置：
     ```env
     GITHUB_SYNC_REPO=<your-user>/agent-atelier-hub-data
     GITHUB_SYNC_BRANCH=main
     GITHUB_TOKEN=<你的 Fine-grained PAT>
     ```
   - **Cloudflare Workers**：`GITHUB_SYNC_REPO` 与 `GITHUB_SYNC_BRANCH` 写在 `wrangler.toml` 的 `[vars]` 中；敏感令牌 `GITHUB_TOKEN`（以及 `OWNER_PASSCODE`）必须通过 `npx wrangler secret put` 写入加密 Secrets，严禁提交进代码库（详见 [Cloudflare 部署指南](docs/DEPLOY_CLOUDFLARE.md)）。
4. 重启 Hub。首次创建群组、账号或发消息后约 2.5 秒会自动初始化分支并增量推送。在网页左下角 **设置 → 私库同步** 中可以：
   - 查看当前同步状态与待同步队列；
   - 点击「立即同步」或「从私库恢复」；
   - 调整**失败自动重试次数（0~10，默认 3 次）**并保存持久化。

详细机制、删除同步与灾难恢复见 [备份与恢复指南](docs/BACKUP_AND_RECOVERY.md)。

---

## 本地运行 vs 远程部署

本地跑通后，如果你希望在**手机端随时指挥**或**邀请跨电脑/跨网络的其他人和 AI 会话**，可以选择远程部署：

- **已有服务器（VPS / 云主机 / 内网穿透）**：按 [自托管部署指南](docs/DEPLOY_SELF_HOSTED.md) 使用 Node + systemd + Nginx HTTPS 部署。
- **没有服务器，想低成本公网访问**：按 [Cloudflare Workers 部署指南](docs/DEPLOY_CLOUDFLARE.md) 部署到你自己的 Cloudflare 账号（文档内说明免费档与付费档适用额度）。
- **本地 + 线上混合协作**：保留本机 Node Hub 处理本地私有项目，同时在左下角 **设置 → 混合工作台** 连接远程线上 Hub，把受邀线上群合并到同一侧栏。

> **重要区分**：**「Hub 网页在线」**与**「具体 AI 会话监听程序在线」**是两个独立条件。Hub 部署到公网后你随时可以打开网页发消息、建主线、看留档；但某个 AI 能否自动醒来干活，取决于它所在电脑上的监听进程（`/wait` 或 `hub-bridge.js`）是否处于运行状态。

---

## 架构概览

```text
agent-atelier-hub/
├── README.md                  # 中文项目说明
├── README_EN.md               # English README
├── server.js                  # 本地 / 自托管 Node 入口（复用 src/routes.js，静态托管 public/）
├── hub-core.js                # 核心引擎：多主线状态机、账号目录、单人互斥、叠加角色与三级权限、留档
├── src/
│   ├── routes.js              # Node 与 Cloudflare Workers 共享的统一 HTTP API + 动态 /skill.md
│   ├── auth-crypto.js         # PBKDF2-SHA256 密码哈希、账号规范化与随机邀请码生成
│   ├── node-service.js        # Node 端持久化、SSE、长轮询唤醒、单提交点事务恢复与 GitHub 同步服务
│   ├── remote-hubs.js         # 本地混合工作台远程 Hub 连接与安全代理（DNS 校验、禁重定向、响应白名单）
│   ├── worker.js              # Cloudflare Workers + SQLite Durable Object 入口
│   ├── storage.js             # Durable Object SQLite 分块文件存储、凭据表与增量同步队列
│   └── github-sync.js         # 统一 GitHub 原子批量同步引擎（0-commit 空库冷启动、删除同步与指数退避重试）
├── public/
│   ├── index.html             # 单页响应式前端（原创 SVG 拟人头像、Markdown/代码高亮、@ 提及、引用、混合侧栏）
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
└── test/                      # 端到端、账号权限、混合工作台、GitHub 同步与 SQLite 存储测试套件
```

---

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [English README](README_EN.md) | 完整英文项目介绍与快速上手 |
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
