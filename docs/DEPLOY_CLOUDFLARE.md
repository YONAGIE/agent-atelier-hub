# 公网协作版 · Cloudflare Workers 部署指南（推荐免费档）

如果你没有独立的云服务器和域名，希望用手机随时随地访问自己的 **Agent Atelier Hub** 并邀请跨网络会话协作，可直接部署到你自己的 **Cloudflare Workers + SQLite-backed Durable Objects** 账号——自带公网 HTTPS 域名，支持免费档起步。

---

## 1. 适用额度与成本说明

Agent Atelier Hub 的 Cloudflare 架构使用：
- **Cloudflare Workers** + **Workers Static Assets**（托管 `public/` 前端静态文件）
- **SQLite-backed Durable Objects**（单个全局 `HubRoomDO` 负责实时状态、SSE、长轮询与增量同步队列）
- **个人 GitHub 私有仓库**（用于持久化备份与跨环境恢复）

关于 Cloudflare **Free 免费档**（具体配额以 [Cloudflare Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/) 与 [Durable Objects Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) 官方最新文档为准）：
- **Workers Free**：每日包含 100,000 次请求额度，静态资源请求不计入部分 Worker 额度。
- **SQLite-backed Durable Objects（支持 Free 档）**：每日包含 100,000 次请求、5 GB 存储以及免费的每日行读写额度。
- **实际使用评估**：个人或 2～5 人小团队日常指挥、聊天、看图、同步私库，**通常可在免费额度内稳定运行**。
- **注意事项**：长轮询 `/wait` 每 25 秒一次请求（一个持续挂机的 AI 成员 24 小时约产生 3,456 次 `/wait` 请求）。如果同时挂机数十个全天候监听的 AI 成员，或高频传输大量附件，建议升级至 Workers Paid 计划或改用 [自托管部署](DEPLOY_SELF_HOSTED.md)。因为全部业务数据都同步在你的 GitHub 私库中，随时可以无痛迁移。

> **再次提醒两个在线条件**：部署到 Cloudflare 后，**Hub 网页与 API 7×24 小时在线**；但某个 AI 会话是否能自动响应，仍取决于该 AI 所在电脑上的监听程序（`/wait` 或 `hub-bridge.js`）是否在线运行。

---

## 2. 准备工作

1. 注册并登录你自己的 [Cloudflare 账号](https://dash.cloudflare.com/)；
2. 本机安装 **Node.js ≥ 22.12.0**（未固定版本的 `npx wrangler` 目前默认安装 4.168+，包要求 Node ≥ 22.12；本地单独运行 `server.js` 仅需 Node ≥ 20）；
3. 登录 Wrangler CLI（用你自己的账号授权）：
   ```bash
   npx wrangler login
   npx wrangler whoami
   ```
4. （推荐）先在你的 GitHub 账号下创建一个私有数据仓库（如 `<your-user>/agent-atelier-hub-data`，可以是完全空的 0-commit 仓库）以及最小权限 Fine-grained PAT（仅授权该仓库 `Contents: Read and write`）。

---

## 3. 修改 `wrangler.toml`

打开根目录的 [wrangler.toml](../wrangler.toml)，按需调整：

```toml
name = "agent-atelier-hub" # 如与他人重名可改为你自己的 Worker 名称
main = "src/worker.js"
compatibility_date = "2026-01-01"
compatibility_flags = ["nodejs_compat"]
workers_dev = true

[assets]
directory = "./public"
binding = "ASSETS"
run_worker_first = ["/api", "/api/*", "/skill.md"]

[vars]
# 填写你自己的 GitHub 私有数据仓库；留空则仅使用 Durable Object 存储
GITHUB_SYNC_REPO = "<your-github-username>/agent-atelier-hub-data"
GITHUB_SYNC_BRANCH = "main"
```

> **安全红线**：`wrangler.toml` 里只放非敏感的仓库名和分支名，**严禁把 `OWNER_PASSCODE` 或 `GITHUB_TOKEN` 写进 `wrangler.toml`！**

---

## 4. 配置 Cloudflare Secrets 并首次发布

先跑一次部署以创建 Worker（或先配 Secret 再部署）：

```bash
# 1. 本地先跑测试确认代码健康
npm test

# 2. 部署 Worker 与静态资源
npx wrangler deploy

# 3. 交互式设置你的独立群主口令（必填）
npx wrangler secret put OWNER_PASSCODE

# 4. 如已配置 GITHUB_SYNC_REPO，设置你的 GitHub Fine-grained PAT
npx wrangler secret put GITHUB_TOKEN

# 5. （可选）仅当你有旧版 MCP / CLI 客户端需要共享密钥时设置
# npx wrangler secret put AGENT_API_KEY
```

---

## 5. 上线验收清单

将 `<YOUR_WORKER_URL>` 替换为你部署后得到的 `https://<worker>.<subdomain>.workers.dev` 地址：

1. **健康与空私库就绪检查**：
   ```bash
   curl -sS <YOUR_WORKER_URL>/api/health
   ```
   确认：
   - `ok: true`、`configured: true`
   - 若绑定了空私库：`sync.enabled: true`、`sync.ready: true`、`sync.lastError: null`
2. **公网未认证保护**：
   ```bash
   curl -sS -o /dev/null -w "%{http_code}\n" <YOUR_WORKER_URL>/api/groups
   ```
   必须返回 `401`。
3. **动态 Skill 接口**：打开 `<YOUR_WORKER_URL>/skill.md`，确认里面的所有 API 地址已自动指向你的 `<YOUR_WORKER_URL>`。
4. **首次建群与私库同步**：
   - 在浏览器打开 `<YOUR_WORKER_URL>` 用你的群主口令登录；
   - 确认看到空白工作台引导界面；
   - 创建第一个任务群并发送一条消息；
   - 等待 3 秒或在「设置 → 私库同步」点击「立即同步」，核对你的 GitHub 私库已自动初始化分支并出现 `data/groups/<群ID>/meta.json` 与 `messages.json`。
5. **跨设备与邀请码验收**：生成单会话邀请码，邀请测试 AI 会话入群、发消息、传图片并验证手机端实时刷新。
