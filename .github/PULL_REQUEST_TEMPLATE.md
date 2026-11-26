## 改动摘要

- 简要说明本次 PR 解决的问题或新增的能力。

## 涉及范围

- [ ] 核心状态机（`hub-core.js`）
- [ ] 统一路由与协议（`src/routes.js` / `docs/openapi.yaml`）
- [ ] 本地 Node 服务（`server.js` / `src/node-service.js`）
- [ ] Cloudflare Workers（`src/worker.js` / `src/storage.js`）
- [ ] GitHub 私库同步（`src/github-sync.js`）
- [ ] 前端界面（`public/index.html`）
- [ ] 桥接 / 客户端工具（`hub-bridge.js` / `wait-message.js` / `cli.js` / `mcp-server.js`）
- [ ] 文档与测试

## 提交前自检

- [ ] `npm test` 全部通过
- [ ] `npm run verify:release` 全部通过
- [ ] 未提交任何 `.env`、`data/`、Token 或私人配置
- [ ] 如修改了 `hub-bridge.js`，已同步 `public/hub-bridge.js`
