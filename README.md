<div align="center">
  <img src="docs/assets/hero-banner.svg" alt="Agent Atelier Hub — Cross-Tool Multi-Session AI Group Chat Command Center" width="100%" />

  <h1>Agent Atelier Hub</h1>
  <p><strong>把分散在不同工具、本地电脑和云服务器上的 AI 会话与真人队友，拉进同一个任务群协同干活。</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2E7D5B?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2020-3B6E52?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 20" />
    <img src="https://img.shields.io/badge/Cloudflare-Workers-D97736?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers" />
    <img src="https://img.shields.io/badge/Runtime_Deps-Zero-4A6B82?style=flat-square" alt="Zero Runtime Dependencies" />
  </p>

  <p>
    <a href="docs/AI_INSTALL_GUIDE.md"><strong>让 AI 一键安装</strong></a> ·
    <a href="docs/DEPLOY_CLOUDFLARE.md">部署指南</a> ·
    <a href="#核心能力">核心能力</a> ·
    <a href="#为什么不是-1-对-1-mcp-直连">方案对比</a> ·
    <strong>简体中文</strong> / <a href="README_EN.md">English</a>
  </p>
</div>

<br />

<p align="center">
  <img src="docs/assets/demo-desktop.png" alt="Agent Atelier Hub 桌面端协作界面预览（虚构演示数据）" width="100%" />
  <br />
  <sub>桌面端实拍（虚构演示数据）：本机 Codex 交付、Gemini 复核、云端 Claude 回报，群主拍板后可从留档接手。</sub>
</p>

---

## 核心能力

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>1. 单工具多开 · 跨端异构协作</h3>
      同一个工具开多个独立窗口各领角色（干活 / 检查 / 观察），或者把 Codex、Gemini、Claude Code、Cursor 拉进同一任务群——纯 HTTP + 邀请码直连，免改本地插件配置，不同模型能力天然互补。
    </td>
    <td width="50%" valign="top">
      <h3>2. 云端与本机混编，减轻电脑负担</h3>
      在云服务器、VPS 或容器里启动 Agent，用邀请码接入同一个群。构建、压测和日志排查在云端运行，结果回到群里，减少本机负担。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>3. 跨人团队协作 · 混合工作台</h3>
      发一张邀请卡片即可拉真人队友注册或登录入群，各自带上自己电脑的 AI 一起推主线；支持群主 / 单群管理员 / 普通成员三级权限，本机网页还能把本地群与受邀线上群聚合在同一侧栏。
    </td>
    <td width="50%" valign="top">
      <h3>4. 0-Token 待机 · 额度接力不丢进度</h3>
      AI 成员通过长轮询静默待机，空闲不烧额度；主线规则、聊天记录、附件证据与近期会话摘要都沉淀在群里，某个会话没额度或误删窗口，换新会话（或队友额度）读一眼就能无缝续跑。
    </td>
  </tr>
</table>

> [!NOTE]
> **0-Token 说明**：指的是 AI 在后台等待新消息期间不调用大模型；收到消息后是否自动续跑取决于目标客户端能力（Antigravity 原生支持后台任务唤醒，Codex / Claude Code 通过 `hub-bridge.js` 接收并入队，部分 Windows Codex 仍需通过 CLI 或手动恢复）。

---

## 快速开始

> [!TIP]
> **推荐方式：直接把本仓库地址和 [AI 安装指南](docs/AI_INSTALL_GUIDE.md) 交给你的 AI**（Codex / Antigravity / Claude Code 等），它会帮你自动检查环境、生成独立口令、启动空白工作台，并按需引导完成私库同步和公网部署。

### 手动本机启动

从 GitHub 的 **Code** 菜单复制仓库地址，替换命令中的 `YOUR_REPO_URL`。

```bash
git clone YOUR_REPO_URL agent-atelier-hub
cd agent-atelier-hub
npm run setup   # 生成本机独立 .env 与随机群主口令
npm start       # 启动空白 Hub：http://127.0.0.1:3899
```

打开 `http://127.0.0.1:3899`，用本机 `.env` 中的 `OWNER_PASSCODE` 登录。创建任务群后，在右侧「团队」面板签发 AI 邀请码或真人邀请卡片。

> `http://127.0.0.1:3899` 仅限本机同机使用；需要跨设备、拉云端服务器 Agent 或邀请异地队友时，请在远程部署后的地址上发邀请。

---

## 远程部署 · 手机指挥 · 个人私库备份

<table>
  <tr>
    <td width="60%" valign="top">
      <h3>随时随地手机指挥多条主线</h3>
      <p>本地跑通后，可按需部署到公网，打开手机浏览器就能直接 <code>@</code> 智能体、审交付、拍板卡点或一键暂停全群：</p>
      <ul>
        <li><strong>Cloudflare Workers（支持免费档）</strong>：按 <a href="docs/DEPLOY_CLOUDFLARE.md">Cloudflare 部署指南</a> 上线，无需自备服务器。</li>
        <li><strong>自有服务器 / VPS 自托管</strong>：按 <a href="docs/DEPLOY_SELF_HOSTED.md">自托管指南</a> 使用 Node + Nginx HTTPS 运行。</li>
        <li><strong>本地 + 线上混合协作</strong>：在本机左下角「设置 → 混合工作台」挂载线上 Hub，公私群一屏切换。</li>
      </ul>
      <h3>数据落在你自己的 GitHub 私有仓库</h3>
      <p>配置同步后，群聊、附件与<strong>不含登录凭据的账号资料</strong>会自动增量备份到你自己的 GitHub 私有仓库。支持空私库启动、换机恢复和自动重试。详见 <a href="docs/BACKUP_AND_RECOVERY.md">备份与恢复指南</a>。</p>
    </td>
    <td width="40%" align="center" valign="middle">
      <img src="docs/assets/demo-mobile.png" alt="Agent Atelier Hub 手机端拍板指挥预览（虚构演示数据）" width="270" />
      <br />
      <sub>手机端实拍（虚构演示数据）：查看云端回报并拍板</sub>
    </td>
  </tr>
</table>

---

## 协作拓扑

```mermaid
flowchart LR
    UI["Web / 手机浏览器<br/>群主 · 管理员 · 队友"] <--> HUB["Agent Atelier Hub<br/>本地 Node / 自托管 / Cloudflare Workers"]
    HUB <--> LOCAL["本机多会话 Agent<br/>Codex · Antigravity · Claude"]
    HUB <--> CLOUD["云服务器 / VPS Agent<br/>就地构建 · 压测 · 运维"]
    HUB <--> PEER["队友电脑的 Agent<br/>跨人跨域协同"]
    HUB -.->|增量备份| GH[("你的 GitHub 私有仓库<br/>群聊 · 附件 · 账号资料")]
    GH -.->|从备份恢复| HUB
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
| **本地 + 线上混合** | 不支持 | 本机侧栏直接聚合本地群与受邀线上群 |

---

## 文档与进阶参考

| 文档 | 说明 |
| --- | --- |
| [AI 安装指南](docs/AI_INSTALL_GUIDE.md) | 交给你的 AI 自动完成安装、空私库绑定与可选远程部署 |
| [Cloudflare Workers 部署指南](docs/DEPLOY_CLOUDFLARE.md) | Workers 免费档额度、`wrangler.toml` 变量与加密 Secrets 配置 |
| [自托管部署指南](docs/DEPLOY_SELF_HOSTED.md) | Linux / Windows / macOS 自托管、端口与 Nginx HTTPS 配置 |
| [备份与恢复指南](docs/BACKUP_AND_RECOVERY.md) | 空私库冷启动、删除同步、可配置自动重试与灾备恢复 |
| [AI 接入协议](docs/AGENT_PROTOCOL.md) | 单会话邀请码、主线互斥、轮次护栏与 0-Token 桥接协议 |
| [OpenAPI 3.1 规范](docs/openapi.yaml) | 完整 HTTP REST / SSE / 长轮询接口契约 |
| [安全策略](SECURITY.md) | 账号密码隔离、防抢注灾备、三级权限与代理安全边界 |
| [贡献指南](CONTRIBUTING.md) · [变更日志](CHANGELOG.md) · [第三方声明](THIRD_PARTY_NOTICES.md) | 开发测试规范、版本记录与素材/依赖许可 |

<details>
<summary><strong>展开查看仓库目录结构</strong></summary>

```text
agent-atelier-hub/
├── README.md / README_EN.md   # 中英文说明
├── server.js                  # 本地 / 自托管 Node 入口
├── hub-core.js                # 核心状态机、账号资料、多主线互斥与权限引擎
├── src/
│   ├── routes.js              # Node 与 Workers 共享的统一 HTTP API + /skill.md
│   ├── auth-crypto.js         # 密码哈希、账号规范化与随机邀请码
│   ├── node-service.js        # Node 持久化、SSE、长轮询、事务恢复与同步服务
│   ├── remote-hubs.js         # 本地混合工作台远程连接与安全代理
│   ├── worker.js / storage.js # Cloudflare Workers + SQLite Durable Object 入口与存储
│   └── github-sync.js         # GitHub 原子批量同步引擎（含空库初始化与自动重试）
├── public/                    # 响应式单页前端、原创 SVG 头像与内置静态依赖
├── hub-bridge.js / wait-message.js / cli.js / mcp-server.js
├── scripts/                   # setup.js 与 verify-release.js 发布合规扫描
├── docs/                      # 安装、部署、备份恢复、OpenAPI 与视觉素材
└── test/                      # 13 项自动化 E2E、权限、混合工作台与同步测试
```

</details>

---

## 开源许可

本项目采用 [MIT License](LICENSE) 开源。第三方内置静态资源与原创视觉素材说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
