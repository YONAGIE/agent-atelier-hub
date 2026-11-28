# 公网协作版 · 自托管部署指南（自有域名与服务器）

如果你已经有自己的 Linux 云服务器、VPS、域名或常开主机，可以直接运行内置的 Node.js 服务（零第三方 npm 依赖，与 Cloudflare Workers 共用同一套 `src/routes.js` 接口层）。若没有服务器，可改用 [Cloudflare Workers 免费档部署指南](DEPLOY_CLOUDFLARE.md)。

---

## 1. 环境要求

- **Node.js ≥ 20**（推荐 Node 20 / 22 / 24 LTS）
- 若需公网访问，建议配合 **Nginx / Caddy** 提供 HTTPS 证书（HTTPS 下登录会话 Cookie 会自动启用 `__Host-` + `Secure` 保护）

### 可选：已有 Docker 的服务器

如果 VPS 或 NAS 已在使用 Docker Compose，可以在代码目录运行：

```sh
node scripts/setup.js
docker compose up -d
```

Compose 默认映射到服务器本机 `127.0.0.1:3899`，公网访问时使用下文的 HTTPS 反向代理。数据存放在 `hub_data` 命名卷。曾把 `./data` 挂载进旧容器的实例，先按 [备份与恢复指南](BACKUP_AND_RECOVERY.md) 处理旧数据，再切到命名卷。

---

## 2. 上传代码与配置环境变量

将仓库代码部署到服务器目录（例如 `/opt/agent-atelier-hub`），不要上传本地 `data/` 或 `.env`。

创建权限受限的环境文件（如 `/etc/agent-atelier-hub.env`，执行 `chmod 600 /etc/agent-atelier-hub.env`）：

```env
HOST=127.0.0.1
PORT=3899

# 必填：群主强口令（每套实例独立设置）
OWNER_PASSCODE=<请替换为你的强随机群主口令>

# 可选：自定义本地数据目录
HUB_DATA_DIR=/var/lib/agent-atelier-hub/data

# 可选：旧版 MCP / CLI 共享密钥（新单会话邀请码模式不需要配置）
# AGENT_API_KEY=<32位以上随机密钥>

# 推荐：个人 GitHub 私库备份与恢复
GITHUB_SYNC_REPO=<你的GitHub用户名>/<你的私有数据仓库>
GITHUB_SYNC_BRANCH=main
GITHUB_TOKEN=<仅授予该单仓库 Contents: Read and write 权限的 Fine-grained PAT>
```

> 首次启动时若绑定了已有数据的私库，服务会自动从 GitHub 私库全量拉取恢复；若绑定的是全新的 0-commit 空私库，服务会以空白工作台就绪，待创建第一个群组后自动初始化分支并提交。

---

## 3. Linux systemd 进程守护

创建 `/etc/systemd/system/agent-atelier-hub.service`：

```ini
[Unit]
Description=Agent Atelier Hub Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/agent-atelier-hub
EnvironmentFile=/etc/agent-atelier-hub.env
ExecStart=/usr/bin/node /opt/agent-atelier-hub/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

启用并启动：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now agent-atelier-hub
sudo systemctl status agent-atelier-hub
```

---

## 4. Nginx HTTPS 反向代理配置

SSE（`/api/events`）和长轮询（`/api/groups/*/wait`）必须关闭代理缓冲并设置较长超时：

```nginx
server {
    listen 443 ssl http2;
    server_name hub.example.com;

    # SSL 证书配置（建议使用 Certbot / Let's Encrypt）
    # ssl_certificate     /etc/letsencrypt/live/hub.example.com/fullchain.pem;
    # ssl_certificate_key /etc/letsencrypt/live/hub.example.com/privkey.pem;

    client_max_body_size 25m;

    location /api/events {
        proxy_pass http://127.0.0.1:3899;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:3899;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 120s;
    }
}
```

---

## 5. 上线验收

1. **健康检查**：
   ```bash
   curl -sS https://hub.example.com/api/health
   ```
   确认 `ok: true`、`configured: true`、`sync.ready: true` 且 `sync.lastError: null`。
2. **未认证拦截**：
   ```bash
   curl -sS -o /dev/null -w "%{http_code}\n" https://hub.example.com/api/groups
   ```
   必须返回 `401`。
3. **空白登录与首次同步**：在浏览器打开 `https://hub.example.com`，用群主口令登录，创建测试群并发送消息，确认私库自动同步成功且手机/桌面双端通过 SSE 实时刷新。

---

## 6. 日常升级

```bash
cd /opt/agent-atelier-hub
git pull
npm test
sudo systemctl restart agent-atelier-hub
```

---

## 7. 可选：Docker Compose 容器部署（仅限已有 Docker 的服务器 / NAS）

> **普通 Windows / macOS 个人用户不需要安装 Docker**，直接在电脑上装 Node.js 并运行 `node bin/agent-atelier-hub.js` 或 `npm start` 即可。本节仅面向已经在 Linux 服务器或 NAS 上使用 Docker 管理服务的用户。

1. 先生成独立 `.env` 配置（包含随机群主口令与可选私库配置）：
   ```bash
   npm run setup
   ```
2. 启动容器（默认绑定宿主机 `127.0.0.1:3899` 供 Nginx / Caddy 反向代理，并使用命名卷 `hub_data:/app/data` 持久化数据，自动保留镜像内 UID 1000 `node` 用户写权限）：
   ```bash
   docker compose up -d
   ```
3. 查看健康状态与日志：
   ```bash
   docker compose ps
   docker compose logs -f
   ```
4. 如需改为宿主机目录挂载（例如 `./data:/app/data`），请在 Linux 宿主机上先执行 `chown -R 1000:1000 ./data` 以确保容器内非 root 用户可写入。
