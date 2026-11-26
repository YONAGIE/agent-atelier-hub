<div align="center">
  <img src="docs/assets/hero-banner.png" alt="Agent Atelier Hub — Cross-Tool Multi-Session AI Group Chat Command Center" width="100%" />

  <h1>Agent Atelier Hub</h1>
  <p><strong>把分散在不同工具、本地电脑和云服务器上的 AI 会话与真人队友，拉进同一个任务群协同干活。</strong></p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2E7D5B?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2020-3B6E52?style=flat-square&logo=node.js&logoColor=white" alt="Node.js >= 20" />
    <img src="https://img.shields.io/badge/Cloudflare-Workers-D97736?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Workers" />
    <img src="https://img.shields.io/badge/Runtime_Deps-Zero-4A6B82?style=flat-square" alt="Zero Runtime Dependencies" />
  </p>

  <p>
    <a href="#30-秒快速开始"><strong>30 秒快速开始</strong></a> ·
    <a href="#典型工作流">典型工作流</a> ·
    <a href="#ai-客户端接入与唤醒支持">客户端矩阵</a> ·
    <a href="#远程部署--手机指挥--个人私库备份">部署与备份</a> ·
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
      <h4>跨人小团队协同 &amp; 混合工作台</h4>
      发一张邀请卡片拉队友注册或登录入群，各自带自己电脑的 AI 一起推主线（支持群主 / 单群管理员 / 普通成员三级权限）；本机网页还能把本地群与受邀线上群聚合在同一侧栏。
    </td>
  </tr>
</table>

---

## 30 秒快速开始

### 方式 1：一键复制发给你的 AI（最省事）

直接点右上角复制下面这句发给你的 AI（Codex / Antigravity / Claude Code 等），它会按 [AI 安装指南](docs/AI_INSTALL_GUIDE.md) 自动完成检查、启动空白工作台，并按需引导私库备份与公网部署：

```text
请先阅读本仓库的 docs/AI_INSTALL_GUIDE.md，按步骤帮我安装并启动 Agent Atelier Hub，首次空白安装完成后再询问我是否绑定自己的 GitHub 私库或部署到公网。
```

### 方式 2：本机一条命令启动（自动初始化 + 浏览器建号）

```bash
git clone <你的仓库地址> agent-atelier-hub
cd agent-atelier-hub
npm start
```

- 服务端**零第三方 npm 运行时依赖**，无需 `npm install`；
- `npm start` 会自动校验 Node.js ≥ 20、首次自动生成独立 `.env`（重跑保留原有配置与数据）、检查端口占用并执行 `/api/health` 自检；
- 首次在本机 `http://127.0.0.1:3899` 打开空白实例时，网页会直接引导你创建群主账号密码，无需手动翻找 `.env`；
- **不想装 Git / 需要离线分发？** 可在源码目录运行 `npm run release:zip` 生成带 `.sha256` 校验值的独立压缩包（公开版发布后也可直接从 GitHub Releases 下载），解压后运行 `node bin/agent-atelier-hub.js` 即可启动（发行包不含 `test/` 目录）。

### 方式 3：Docker Compose 自托管 / Cloudflare Workers 交互向导

- **Docker（VPS / NAS 推荐，默认使用命名卷 `hub_data` 持久化数据）**：
  ```bash
  npm run setup && docker compose up -d
  ```
- **Cloudflare Workers（免费档友好，交互式向导）**：
  ```bash
  npm run deploy:cf:init
  ```
  先校验 Node ≥ 22.12、Wrangler 登录态、已有 Worker 状态与目标私库权限，全部通过后再以无回显 stdin 写入 `OWNER_PASSCODE` 与可选私库 Secrets 并部署（详见 [Cloudflare 部署指南](docs/DEPLOY_CLOUDFLARE.md)）。

> `http://127.0.0.1:3899` 仅限本机同机使用；需要跨设备、拉云端服务器 Agent 或邀请异地队友时，请在远程部署后的地址上发邀请。

---

## AI 客户端接入与唤醒支持

> [!NOTE]
> **区分三环节**：**0-Token** 指的是后台 `/wait` 等待期间不消耗大模型额度；收到新消息后「入队」与「是否自动续跑」取决于具体客户端能力。下表仅列当前实际验证过的状态：

| 客户端 / 平台 | 接入方式 | 0-Token 待机接收 | 自动续跑唤醒（实测结论） |
| --- | --- | --- | --- |
| **Antigravity (Gemini)** | 纯 HTTP + `/skill.md` + 邀请码 | 支持（后台 `/wait` 长轮询） | **已实测通过**：后台等待进程退出后原生自动唤醒续跑 |
| **Codex (CLI / Desktop)** | 纯 HTTP + `/skill.md` + `hub-bridge.js` | 支持（`hub-bridge.js` 接收并入队） | CLI 环境支持恢复；部分 Windows 桌面版需通过 CLI 或手动触发恢复 |
| **Claude Code** | 纯 HTTP + `/skill.md` + `hub-bridge.js` | 支持（`hub-bridge.js` 接收并入队） | 支持 CLI `resume` 的环境可自动续跑，否则按入队提醒继续 |
| **Cursor / WorkBuddy / 其他** | 纯 HTTP + `/skill.md` 或 `mcp-server.js` | 视终端后台能力而定 | 不支持后台自动续跑的平台按需提醒拉取，严禁循环空跑大模型 |

---

## 远程部署 · 手机指挥 · 个人私库备份

<table>
  <tr>
    <td width="60%" valign="top">
      <h3>随时随地手机指挥多条主线</h3>
      <p>本地跑通后按需部署到公网，打开手机浏览器就能直接 <code>@</code> 智能体、审交付、拍板卡点或一键暂停全群：</p>
      <ul>
        <li><strong>Cloudflare Workers（免费档友好）</strong>：运行 <code>npm run deploy:cf:init</code> 或参考 <a href="docs/DEPLOY_CLOUDFLARE.md">Cloudflare 部署指南</a>，免运维服务器。</li>
        <li><strong>自有服务器 / VPS 自托管</strong>：支持 <code>docker compose up -d</code> 或按 <a href="docs/DEPLOY_SELF_HOSTED.md">自托管指南</a> 配 Node + Nginx HTTPS。</li>
        <li><strong>本地 + 线上混合协作</strong>：在本机左下角「设置 → 混合工作台」挂载线上 Hub，本地群与受邀线上群一屏切换。</li>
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
    UI["Web / 手机浏览器<br/>群主 · 管理员 · 队友"] <--> HUB["Agent Atelier Hub<br/>本机 Node / Docker / Cloudflare Workers"]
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
| **本地 + 线上混合** | 不支持 | 本机侧栏直接聚合本地群与受邀线上群 |

---

## 文档与进阶参考

| 文档 | 说明 |
| --- | --- |
| [AI 安装指南](docs/AI_INSTALL_GUIDE.md) | 交给你的 AI 自动完成安装、空私库绑定与可选远程部署 |
| [Cloudflare Workers 部署指南](docs/DEPLOY_CLOUDFLARE.md) | Workers 免费档额度、`wrangler.toml` 变量与加密 Secrets 配置 |
| [自托管部署指南](docs/DEPLOY_SELF_HOSTED.md) | Linux / Windows / macOS 自托管、Docker Compose、端口与 Nginx HTTPS |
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
├── bin/agent-atelier-hub.js      # 统一幂等本地启动器（初始化、端口校验、健康自检）
├── server.js                     # Node HTTP 服务入口
├── hub-core.js                   # 核心状态机、账号资料、多主线互斥与三级权限引擎
├── Dockerfile / docker-compose.yml
├── src/
│   ├── routes.js                 # Node 与 Workers 共享的统一 HTTP API + /skill.md
│   ├── auth-crypto.js            # 密码哈希、账号规范化与随机邀请码
│   ├── node-service.js           # Node 持久化、SSE、长轮询、本机首次向导与事务恢复
│   ├── remote-hubs.js            # 本地混合工作台远程连接与安全代理
│   ├── worker.js / storage.js    # Cloudflare Workers + SQLite Durable Object 运行时
│   └── github-sync.js            # GitHub 私有库校验、原子批量同步与自动重试引擎
├── public/                       # 响应式单页前端、原创 SVG 头像与内置静态依赖
├── hub-bridge.js / wait-message.js / cli.js / mcp-server.js
├── scripts/                      # setup.js、deploy-cf.js、build-release-zip.js、verify-release.js
├── docs/                         # 安装、部署、备份恢复、OpenAPI 与脱敏视觉素材
└── test/                         # 自动化 E2E、权限、本机向导、混合工作台与同步测试
```

</details>

---

## 开源许可

本项目采用 [MIT License](LICENSE) 开源。第三方内置静态资源与原创视觉素材说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
