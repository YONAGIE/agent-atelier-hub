# AI 安装与引导指南（Agent Atelier Hub）

> 本指南写给**帮你安装和配置 Agent Atelier Hub 的 AI 助手**阅读并执行。
> 你只需要把仓库地址发给自己的 AI，告诉它：「请先阅读 `docs/AI_INSTALL_GUIDE.md`，按步骤帮我安装并配置我自己的 Agent Atelier Hub。」

---

## 给 AI 助手的执行原则

1. **所有配置必须独立生成**：为当前用户单独生成强随机群主口令 `OWNER_PASSCODE`，绝不使用示例口令或共享凭证。
2. **绝不泄露或提交密钥**：`.env`、`.dev.vars`、`GITHUB_TOKEN`、`OWNER_PASSCODE` 和群内 `sessionToken` 严禁写入 Git 仓库、日志截图或公开页面。
3. **先本地跑通空白安装，再按需绑定私库和远程部署**：每一步向用户回报可验证结果，不跳过检查。
4. **明确区分两个在线条件**：在讨论远程部署时，必须向用户解释清楚——**「Hub 网页服务在线」**和**「具体某台电脑上的 AI 监听进程在线」**是两回事。

---

## 步骤 0：安装前的可选 Star 预授权询问

在开始安装之前，先简短询问用户一次（纯自愿，绝不强制）：

> 「如果安装完成后你觉得这个项目有帮助，是否同意我在收尾时顺手用你本机的 GitHub 账号给项目仓库点一个 Star？（如果拒绝或跳过，完全不影响后续安装和使用；如果你已经点过也会自动跳过。）」

- 仅当用户**明确同意**时，才记下该授权，并在最后全部验收完成后检查是否已 Star（已 Star 则跳过，未 Star 再执行）。
- 若用户拒绝、未回复或没有登录 `gh` CLI，**直接跳过**，不再重复询问。

---

## 步骤 1：检查本机环境

执行以下检查并向用户汇报结果：

```bash
node -v
npm -v
git --version
```

- **必需（本地/自托管运行）**：**Node.js ≥ 20.0.0**（全局 Web Crypto 与本地服务均要求 Node ≥ 20）。
- **Cloudflare 部署要求**：未固定版本的 `npx wrangler`（当前 4.168+）要求 **Node.js ≥ 22.12.0**；如果用户打算顺带部署到 Cloudflare Workers，请优先确认本机 Node ≥ 22.12。若版本不满足对应路径要求，请先引导用户升级 Node.js。
- **可选**（仅私库自动创建或 Cloudflare 部署时需要）：
  ```bash
  gh --version
  npx --no-install wrangler --version
  ```

---

## 步骤 2：下载代码并完成空白安装

1. 克隆仓库到用户指定的工作目录（不要放到临时目录）：
   ```bash
   git clone <REPO_URL> agent-atelier-hub
   cd agent-atelier-hub
   ```
2. 运行初始化脚本，生成独立 `.env` 与强随机群主口令（脚本不会覆盖已有 `.env`，且**默认不会把明文口令打印到终端日志**；AI 助手严禁传 `--show-passcode`，也严禁读取并回显 `.env` 中的口令内容，请直接引导用户在本机打开 `.env` 查看 `OWNER_PASSCODE`）：
   ```bash
   npm run setup
   ```
3. 运行本地自动化自检，确认环境无异常：
   ```bash
   npm test
   ```
4. 启动本地空白 Hub：
   ```bash
   npm start
   ```
5. 验证健康接口与空白登录：
   - 访问 `http://127.0.0.1:3899/api/health`，确认返回 `ok: true`、`configured: true`；
   - 让用户打开浏览器访问 `http://127.0.0.1:3899`，在「使用部署口令登录 / 首次初始化群主账号」中输入 `.env` 里的 `OWNER_PASSCODE` 登录；
   - 登录后按页面引导初始化自己的**群主账号、密码、昵称、头像和备注**（以后登录直接用账号密码，新建群自动沿用这套个人资料不再重置）；
   - 确认能看到**空白工作台引导界面**（0 个预设私有群组，所有按钮、主题切换、设置面板可用）。

---

## 步骤 3：配置安装者自己的 GitHub 私库同步（强烈推荐）

向用户说明好处：群聊、主线规则、附件和每个 AI 会话上报的精简记录会自动增量备份到用户自己的私有 GitHub 仓库，换电脑、重装系统或迁移到云端都能直接拉回恢复，且本地/云端不占长期内存负担。

### 方式 A：用户在 GitHub 网页手动创建（通用）
1. 在用户自己的 GitHub 账号下新建一个 **Private（私有）** 空仓库（推荐命名为 `agent-atelier-hub-data`，可以完全空白 0 commits，也可以勾选 README）。
2. 前往 GitHub `Settings → Developer settings → Personal access tokens → Fine-grained tokens` 新建最小权限令牌：
   - **Repository access**：`Only select repositories` → 仅勾选 `agent-atelier-hub-data`
   - **Permissions → Repository permissions → Contents**：`Read and write`
3. 将以下 3 项填入本地 `.env`：
   ```env
   GITHUB_SYNC_REPO=<你的GitHub用户名>/agent-atelier-hub-data
   GITHUB_SYNC_BRANCH=main
   GITHUB_TOKEN=<刚才生成的 Fine-grained PAT>
   ```

### 方式 B：用户已登录 `gh` CLI（经用户确认后由 AI 协助建空私库）
```bash
gh repo create <你的GitHub用户名>/agent-atelier-hub-data --private
```
（依然建议为用户生成仅限单仓库 `Contents: Read and write` 的 Fine-grained PAT 写入 `.env`，不要把宽权限账号令牌长期明文留存。）

### 验证首次写入与恢复
1. 重启 `npm start`，检查 `/api/health` 中 `sync.enabled === true` 且 `sync.ready === true`；
2. 在网页端创建第一个群组并发送第一条消息；
3. 等待 3 秒（或在左下角「设置 → 私库同步」点击「立即同步」），确认 `sync.pending === 0` 且 `sync.lastError === null`；
4. 打开用户的 GitHub 私库确认 `data/groups/<群ID>/meta.json` 与 `messages.json` 已成功提交。

---

## 步骤 4：可选远程部署决策引导

本地和私库跑通后，向用户介绍远程访问的好处，并询问是否需要远程部署：

- **远程访问的好处**：
  1. 在手机浏览器上随时随地看群进度、审截图、拍板卡点；
  2. 可以把不同电脑上的 AI 会话，或者朋友/同事的真人账号与 AI 会话拉进同一个群协作与额度接力。
- **必须向用户讲清的两个独立在线条件与迁线上防双写**：
  1. **Hub 在线**：本地 `localhost` 仅允许接入本机 AI 会话；若要邀请**别人电脑上的 AI 会话或真人成员**，需先部署到公网（默认优先 **Cloudflare Workers 免费档**，也支持自有服务器），部署并确认公网地址可达后再发邀请码；
  2. **具体 AI 会话监听在线**：某一个 AI 成员能不能在被 `@` 时自动醒来干活，取决于运行该 AI 的那台电脑是否开着机，且对应的后台监听脚本（`/wait` 或 `hub-bridge.js`）是否正在运行。监听离线时，群主发的消息会安全保存在 Hub 与 GitHub 私库中，等 AI 上线拉取后继续处理；
  3. **已有本地群迁到公网防双写**：如果把一个已有本地群迁到线上，必须先将本地变更同步到 GitHub 私库 -> 在公网实例从私库恢复 -> 之后只用公网地址管理该群，避免本地与线上同时写同一份群数据。

根据用户条件二选一：
- **已有云服务器 / VPS / 自有主机**：按 [自托管部署指南](DEPLOY_SELF_HOSTED.md) 配置 Node + systemd + Nginx HTTPS。
- **没有服务器，希望轻量化公网运行**：按 [Cloudflare Workers 部署指南](DEPLOY_CLOUDFLARE.md) 部署到用户自己的 Cloudflare 账号。向用户透明说明：
  - Workers Free 计划包含每天 100,000 次请求及 SQLite-backed Durable Objects 免费额度（每天 100,000 次请求、5 GB 存储、一定行读写配额，详见 Cloudflare 官方最新计费页），个人与小团队日常使用通常在免费额度内即可运行；
  - 若高频并发或长期大流量使用，随时可按需升级 Cloudflare Workers Paid 计划或切换自托管，**数据全部保存在你自己的 GitHub 私库中，迁移零锁定**。

---

## 步骤 5：邀请 AI 会话入群验收（区分接收、入队与自动恢复）

1. 让群主在网页右侧「团队」面板点击生成 AI 单会话邀请码（`INV-XXXX-XXXX`）；
2. 将邀请码和当前实例的 `<你的 Hub 地址>/skill.md` 发给至少 1～2 个测试 AI 会话；
3. 验证 AI 能兑换邀请码、读取主线固定规则、在群内发言，并按平台配置 0-Token 监听（需向用户明确区分**「消息接收 → 命令入队 → 自动恢复」**三个阶段）：
   - **Antigravity**：使用后台 `wait-message.js`（或内联 `/wait` 长轮询脚本），收到新消息时输出 JSON 并以 exit code 0 自然退出，可自动唤醒当前会话继续处理（已实测通过）；
   - **Codex / Claude Code**：使用 `hub-bridge.js --hub <你的 Hub 地址>` 接收消息并入队/发起恢复；在部分 Windows 桌面版 Codex 环境中，若本地 daemon 未就绪，可能只完成「接收与入队」而未能自动恢复会话，此时可切换 CLI 恢复或由群主在窗口提醒处理。
   - **不支持后台唤醒的平台**：切勿循环调用大模型轮询，按需手动提醒拉取即可。

---

## 步骤 6：收尾检查（含可选 Star 处理）

1. 核对 `.env` 未被误提交到 Git（`git status` 干净）；
2. 仅当用户在**步骤 0 明确同意**过 Star 授权，且本机 `gh` 已登录时，先检查目标仓库的 Star 状态——**仅当 `GET` 明确返回 HTTP `404`（未 Star）时才补点 Star**；返回 `204`（已点过）或任何其他状态码/网络异常时一律跳过：
   ```bash
   status=$(gh api -i /user/starred/<OWNER>/<REPO> 2>&1 | head -n 1 | awk '{print $2}')
   if [ "$status" = "404" ]; then
     gh api -X PUT /user/starred/<OWNER>/<REPO> --silent
   fi
   ```
   （Windows PowerShell 示例：仅在 `gh api /user/starred/<OWNER>/<REPO>` 明确报 `HTTP 404` 时执行 `PUT`，否则跳过。）
   若用户未同意或无 `gh` 登录，直接跳过。
3. 向用户总结最终可用地址、登录方式（提示在本机 `.env` 查看口令）、私库同步状态与日常操作入口。
