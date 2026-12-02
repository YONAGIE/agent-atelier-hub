# 备份、同步与恢复指南

Agent Atelier Hub 采用 **端口与适配器（Ports & Adapters）** 架构，将全部持久化与双向备份收口为单一统一存储出口 **`SyncProvider`**（`src/sync-provider.js`）。无论你选择 **本地文件夹（`local`）**、**GitHub 私有仓库（`github`）**、**通用 HTTP 远端存储网关（`http`，可桥接 Cloudflare R2 / AWS S3 / 阿里云 OSS / WebDAV / 数据库）**，还是**自定义编程驱动**，都共用同一套双向同步、防复活删除、单点提交事务与首绑双端冲突保护引擎，本机 Node 运行时与 Cloudflare Workers 100% 互通。

---

## 0. 统一存储出口（`SyncProvider`）与内置驱动

通过环境变量 `SYNC_DRIVER`（默认 `auto`）即可无痛切换任意存储后端，无需改动核心业务代码：

| `SYNC_DRIVER` | 驱动实现 | 适用场景 | 必需环境变量 |
| --- | --- | --- | --- |
| `auto`（默认） | 自动检测 | 优先检测 `SYNC_HTTP_URL`（启用 `http`），其次检测 `GITHUB_SYNC_REPO + GITHUB_TOKEN`（启用 `github`），均未设置则回退 `local` | 无（完全兼容旧版配置） |
| `local` | `LocalSyncProvider` | 纯本地文件夹存储，强制不连接任何远端（即便环境中存在旧凭证） | 可选 `HUB_DATA_DIR` |
| `github` | `GitHubSync` | 免费零运维个人私有仓库双向备份与跨设备恢复 | `GITHUB_SYNC_REPO`、`GITHUB_TOKEN`、可选 `GITHUB_SYNC_BRANCH` |
| `http` | `HttpSyncProvider` | 接入任意第三方或自建存储（Cloudflare R2、S3、OSS、COS、WebDAV、PostgreSQL/MySQL 网关） | `SYNC_HTTP_URL`、可选 `SYNC_HTTP_TOKEN`、`SYNC_HTTP_NAMESPACE` |
| `<custom>` | `registerSyncDriver()` | 嵌入式集成或自定义 SDK 驱动 | 代码注册或 `createHubServer({ syncProvider })` 直接注入 |

通用可选配置：`SYNC_LABEL`（在设置页展示的存储名称，如 `公司 R2 存储`）、`SYNC_RETRIES`（瞬时网络/5xx/429 重试次数 `0~10`，默认 `3`）。

### 0.1 通用 HTTP 远端存储协议（`SYNC_DRIVER=http`）

任意语言编写的存储网关只需实现以下 **3 个标准 HTTP 接口**，即可直接作为 Hub 的双向持久化出口（摘要算法使用标准 `SHA-256`，请求头自动携带 `Authorization: Bearer <SYNC_HTTP_TOKEN>`、`X-Hub-Sync-Protocol: 1` 与 `X-Hub-Sync-Namespace: <namespace>`）：

1. **`GET <SYNC_HTTP_URL>/snapshot?namespace=<ns>`** — 返回当前远端版本快照：
   ```json
   {
     "head": "rev-42",
     "empty": false,
     "files": [
       { "path": "data/accounts.json", "sha": "<64-char-sha256>", "size": 512 },
       { "path": "data/groups/g_xxx/meta.json", "sha": "<64-char-sha256>", "size": 218 }
     ]
   }
   ```
   - 空白远端返回 `{ "head": null, "empty": true, "files": [] }`。
2. **`GET <SYNC_HTTP_URL>/files?path=<encodedPath>&namespace=<ns>[&sha=<sha>]`** — 返回目标文件的原始字节流（`application/octet-stream`）。
3. **`POST <SYNC_HTTP_URL>/commit`** — 原子批量写入/删除变更：
   ```json
   {
     "namespace": "default",
     "expectedHead": "rev-42",
     "changes": [
       { "path": "data/groups/g_xxx/messages.json", "op": "upsert", "sha": "<sha256>", "size": 1024, "contentBase64": "..." },
       { "path": "data/groups/g_old/meta.json", "op": "delete" }
     ]
   }
   ```
   - 成功返回 `200`：`{ "head": "rev-43", "changed": 2, "uploaded": 1, "deleted": 1 }`。
   - 若请求携带 `expectedHead`（用于冲突覆盖时的 CAS 乐观锁）且与远端当前 `head` 不一致，返回 `409`：`{ "code": "remote_head_changed", "remoteHead": "<currentHead>", "error": "远端版本已变化" }`。

### 0.2 编程扩展自定义驱动

在嵌入式 Node 服务中，可通过 `registerSyncDriver(name, factory)` 注册全局驱动，或在启动时直接注入实现了 `inspect()`、`readFile(sha, path)`、`pushFiles(files, opts)` 三个方法的对象：

```js
import { registerSyncDriver } from './src/sync-provider.js';
const { createHubServer } = require('./server.js');

// 方式 A：注册驱动后通过 SYNC_DRIVER=my-s3 启用
registerSyncDriver('my-s3', (env, options) => myS3Provider);

// 方式 B：直接注入实例
const { server } = await createHubServer({ syncProvider: myS3Provider });
```

### 0.3 本地版文件夹备份与恢复（`SYNC_DRIVER=local`）

如果不配置远端出口（或设置 `SYNC_DRIVER=local`），Agent Atelier Hub 会以 **本地存储** 模式运行，直接把所有群聊、主线、附件和账号公开资料存放在本机数据目录（默认 `./data`，可通过 `--data-dir <目录>` 或环境变量 `HUB_DATA_DIR` 指定，也可在网页左下角「设置 → 存储与同步出口」查看当前绝对路径）。

- **备份本地数据**：停止服务后（或确认无正在进行的写入），完整复制数据目录（`accounts.json`、`groups/`、`attachments/` 等）到你的备份位置即可。注意 `.hub-runtime.json` 仅存本机登录会话与密码哈希，换机恢复时通常只迁移 `accounts.json` 和 `groups/`，或按第 4 节重置密码。
- **恢复本地数据**：将备份的数据文件夹放回原目录，或启动时指定 `HUB_DATA_DIR=<备份目录>` / `node bin/agent-atelier-hub.js --data-dir <备份目录>`。
- **按需接入远端出口**：随时可在 `.env` 中配置 GitHub 私库或 `SYNC_HTTP_URL`；首次绑定时会先执行 6 场景预检，绝不静默覆盖原有数据。

---

## 1. GitHub 私库目录结构

所有同步文件统一放在私有仓库的 `data/` 目录下：

```text
data/
├── accounts.json                 # 不含登录凭据的账号公开资料（用户名、角色、跨群头像/昵称/备注）
└── groups/
    └── <group-id>/
        ├── meta.json             # 群名称、协作模式（open/collab）、默认轮次上限、暂停状态
        ├── state.json            # 多主线状态机 tracks[1..3]、规则、时间线、证据、附件索引、已读回执
        ├── members.json          # 群成员、叠加角色、单群管理员标记、归属主线、头像、分工备注、人设、回复模式
        ├── messages.json         # 群聊消息流（含主线归属、跨线标记、卡点与拍板记录、引用与附件）
        ├── attachments/          # 群内图片、文件与自定义上传头像原件（单文件 ≤ 15 MB）
        └── sessions/             # 各成员单会话上报的精简记录（<member-id>.json，最近 80 条）
```

> 群主口令 `OWNER_PASSCODE` 由 Node 实例的部署环境（本机可用 `.env`）或 Cloudflare Secrets 提供。登录会话、账号密码哈希（PBKDF2-SHA256）、未兑换邀请和旧真人口令保留在实例运行时状态（Durable Object SQLite 或 Node 的 `<dataDir>/.hub-runtime.json`，POSIX 系统权限为 `0600`）。Node 另在 `<dataDir>/.hub-sync-state.json` 记录同步基线和待推状态。这些设置和记录均不随数据备份同步。

---

## 2. 首次绑定 6 场景预检、双端冲突保护与重启基线

Node 运行时严格按照**「当前仓库与分支是否已建立过成功同步基线（`baselineVerified`）」**区分首次绑定与重启续传（仅保存配置或磁盘已有未推文件，均不算绑定成功）。首次绑定时通过 `GitHubSync.inspect()` 与本地文件内容（按 Git Blob SHA1 逐文件比对，时间仅作辅助）精确处理 6 种场景：

| 首次绑定 / 运行场景 | 系统行为 |
| --- | --- |
| **1. 两端都空**（本地无群无账号，远端 0-commit 或合法空快照） | 验证私有库与写入权限通过后登记基线，标记 `ready: true, emptyRemote: true`，直接进入空白工作台。 |
| **2. 本地有数据 + 远端为空** | 登记基线并保留本地数据，自动排队将本地群组、账号与附件推送初始化到远端私库。 |
| **3. 本地为空 + 远端有数据** | 完整下载校验远端快照，经 `.hub-swap-tx.json` 单点提交事务原子落盘并登记基线。 |
| **4. 两端都有数据且文件内容完全相同** | 按文件 SHA 核对完全一致，零传输直接登记同步基线，不重复覆盖。 |
| **5. 两端都有数据且内容不同（冲突保护）** | **本地群聊继续正常可用**，但**服务端**拦截自动同步、手动同步（`POST /api/sync`）和手动恢复（`POST /api/sync/pull`，均返回 HTTP `409`）。群主在「设置 → 存储模式与私库备份」核对两端摘要（群数、消息数、附件数、账号数、最近更新时间、同路径不同文件数及替换影响）后三选一：**以本地覆盖远端**（完整快照替换并删除远端独有文件，支持中断续传）、**以远端覆盖本地**（走单点提交原子恢复）、或**暂不绑定（保持本地暂停）**。确认请求绑定当时两端快照指纹 `snapshotToken`，执行前若任一端变化会返回 `409` 并刷新摘要重确；并发或重复点击只执行一次。 |
| **6. 私有库校验失败 / 分支拼写错误 / 凭证错误** | 严禁同步公开仓库或 Enterprise `internal` 仓库（HTTP `403`、0 写入）；目标分支拼写错误时明确报错并提示默认分支名，绝不伪装为空库。若本地已有数据，本地群聊仍可继续读写。 |
| **已有基线的重启续传（本地有未推送变更或删群）** | 从 `.hub-sync-state.json` 恢复已验证基线与待推队列，**不以旧远端覆盖本地**，继续推送重启前未完成的修改与删除。 |

---

## 3. 自动同步、手动同步与删除同步

- **自动防抖增量推送**：任意群组写入（建群、改规则、发消息、传附件、同步会话记录、解散群组）后，本地/DO 将变更路径入队，约 **2.5 秒防抖**后按 Git Blob SHA 去重批量打包为一个原子 Commit 推送到私库（单批最多 12 个文件 / 24 MB，超出则自动分批继续推直到队列归零）。
- **并发冲突重试与可配置自动重试**：
  - 若外部同时修改了分支 HEAD 导致 HTTP 409/422，同步引擎会自动刷新最新快照并重试合并一次；
  - 遇到网络波动、连接超时或 GitHub 上游 `429 / 5xx` 瞬时错误时，默认自动指数退避重试 **3 次**（401/403/404 确定性错误快速失败）。群主可在左下角 **设置 → 私库同步**（或调用 `PATCH /api/sync/config`）将重试次数调整为 `0~10` 次并持久化保存。
- **删除同步防复活（真实 GitHub API 兼容）**：
  - 纯新增/更新使用轻量 `base_tree` 增量提交；
  - 当批次包含删除操作（如解散群组）时，为规避 GitHub `POST /git/trees` 在 `base_tree` 下删空嵌套子目录或清空整个仓库返回 HTTP 404 的限制，`src/github-sync.js` 会**不使用 `base_tree` 而是重建完整根 Tree**：完整保留仓库中所有非 `data/` 顶级条目（如用户的 `README.md`）与剩余存活的 `data/` 文件；若整个仓库即将变为 0 文件，则自动写入极轻量的 `data/.hub-keep` 占位文件。
  - 删除最后一个群并推送归零后，远端不再存在任何 `data/groups/*/meta.json`；新实例或旧本地实例再次同步时，已解散的群不会复活。
- **单点提交硬崩溃事务保护（`.hub-swap-tx.json`）**：目录切换与新 `.hub-sync-state.json`（带单调 `stateSeq` 与 `restoreTxId`）封装在同一笔可重放事务中，严格以 `.hub-sync-state.json` 原子落盘为唯一提交点（Commit Point）：
  - **提交点前失败**（目录改名或写基线本身抛错）：自动回滚 `groups/` 为旧备份，目录与旧基线保持严格一致；
  - **提交点后失败**（写 `committed` 标记或删除备份/日志时发生 I/O 错或强杀）：**绝不回滚目录**；下次启动按 `stateSeq`/`restoreTxId` 识别基线已提交（或已被后续写入推进，绝不覆写更新基线），仅完成残余备份与事务日志清理。
- **手动触发**：群主可在网页左下角 **设置 → 私库同步** 点击：
  - **立即同步**（`POST /api/sync`）：立刻将当前待同步队列推送至 GitHub；
  - **从私库恢复**（`POST /api/sync/pull`）：在无待推变更时，从 GitHub 私库拉取最新全量备份并原子替换当前视图（若远端为空而本地已有群数据，会保护本地数据不被误清空）。

---

## 4. 换机迁移与灾难恢复

当你需要把 Hub 从本地迁到 Cloudflare、从 Cloudflare 迁回自托管，或原实例损坏需要重建时：

1. 在新环境部署相同或更高版本的 Agent Atelier Hub；
2. 配置新的 `OWNER_PASSCODE`，并将 `GITHUB_SYNC_REPO`、`GITHUB_SYNC_BRANCH`、`GITHUB_TOKEN` 指向你原有的私有数据仓库；
3. 启动新实例：
   - 实例启动时识别私库中的 `data/groups/*/meta.json` 和 `data/accounts.json`，校验后原子落盘。只含账号、没有群组的快照也可以恢复。
   - 恢复后可查看群组、主线状态、规则、聊天、附件、账号资料和成员近期留档。
4. 在新实例重新发放 AI 邀请码。已注册的真人由群主签发一次性 `HRST-` 链接，设置新密码后登录。旧口令成员由群主重新安排入群，详见 [账号与灾备说明](../SECURITY.md)。

---

## 5. 升级与旧备份兼容

`hub-core.js` 内置向后兼容迁移逻辑（`migrateMeta` / `migrateMember` / `ensureState`）：
- 早期备份中缺失 `groupMode`（默认补为 `open`）、`replyMode`（默认补为 `auto`）、`contentFormat`（保留原有展示行为）或旧人设别名时，读取阶段会自动平滑兼容，无需人工改写历史 JSON 文件。
- SQLite Durable Object 的 Schema 迁移采用幂等 `CREATE TABLE IF NOT EXISTS` 与安全 `ALTER TABLE`，覆盖部署时自动平滑升级。
