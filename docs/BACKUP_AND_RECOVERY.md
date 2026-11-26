# 备份、同步与恢复指南

Agent Atelier Hub 采用「本地/边缘即时读写 + GitHub 私有仓库原子增量同步」的双层持久化设计。本机 Node 运行时与 Cloudflare Workers 共用同一套 `src/github-sync.js` 同步引擎，数据格式 100% 互通，可随时在本地 Node、自托管服务器与 Cloudflare Workers 之间无缝迁移。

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

## 2. 空私库首次启动、重启基线与分支保护

系统通过 `GitHubSync.inspect()` 与本地持久化基线（`.hub-sync-state.json`）精确区分 4 种远端状态与重启场景：

| 远端私库状态 / 重启场景 | 系统行为 |
| --- | --- |
| **全新 0-commit 空仓库**（无任何分支与提交） | 验证仓库与写入权限通过后标记 `ready: true, emptyRemote: true`，展示空白工作台；当创建第一个群组并触发同步时，自动通过 Contents API 创建初始提交初始化目标分支，随后走原子 Tree + Commit 批量推送。 |
| **已有提交但无群组数据的合法空快照**（如仅有 `README.md` 或删空所有群组后保留的 `data/.hub-keep`） | 若当前实例从未同步过该库，则以空白工作台就绪；若当前实例**曾经同步过该库且本地无未推变更**，重启时会同步清理本地残留群组并更新基线，绝不把已删除的旧群再次推回远端。 |
| **本地有未推送变更（含删群）但推送前重启** | Node 端启动时从 `.hub-sync-state.json` 恢复持久化的同步基线与待推队列，**不以旧远端覆盖本地**，立即标记就绪并继续把重启前未推完的修改或删除推送至远端。 |
| **目标分支拼写错误**（仓库已有其他提交，但 `GITHUB_SYNC_BRANCH` 不存在） | **拒绝伪装为空库**，明确报错并提示实际默认分支名，防止误写错分支或覆盖。 |
| **令牌无效 / 缺少权限 / 仓库不存在**（401 / 403 / 404） | 明确返回 `sync.lastError`，阻断写入直至配置修复。 |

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
