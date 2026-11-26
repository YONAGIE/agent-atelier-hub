# 贡献指南（Contributing to Agent Atelier Hub）

欢迎你为 **Agent Atelier Hub** 提交 Bug 修复、新功能、文档改进或测试覆盖！

---

## 开发原则

1. **保持零第三方 npm 运行时依赖**：服务端核心仅使用 Node.js ≥ 18 标准库与 Web Standards API，确保本地 Node 与 Cloudflare Workers 高度一致。
2. **双运行态一致**：凡涉及 HTTP 路由、鉴权或状态机规则的修改，请统一落在 `hub-core.js` 和 `src/routes.js`，并同步核对 `src/node-service.js` 与 `src/worker.js`。
3. **前端体验红线**：参考 [Chrome Modern Web Guidance](https://developer.chrome.com/docs/modern-web-guidance)，保持响应式适配（桌面与 390px 窄屏）、完整键盘可达性、无障碍属性、`prefers-reduced-motion` 支持以及零冗余重绘。
4. **绝不提交敏感或个人数据**：严禁提交 `.env`、`data/`、`hub-config.json`、真实 Token、私人仓库名或线上实例地址。

---

## 本地开发流程

```bash
# 1. 初始化本地测试 .env
npm run setup

# 2. 运行全量自动化测试
npm test

# 3. 运行发布合规与安全扫描
npm run verify:release

# 4. 启动本地开发服务
npm start
```

---

## 提交 Pull Request 前检查清单

- [ ] 新增或修改的逻辑已有对应的自动化测试（`test/`），`npm test` 全部通过；
- [ ] `npm run verify:release` 扫描通过，且若修改了 `hub-bridge.js`，已同步更新 `public/hub-bridge.js`；
- [ ] 如变更了接口、部署或配置项，已同步更新 `docs/openapi.yaml` 及对应 `docs/*.md`；
- [ ] 提交说明清晰简明，描述改动背景、方案及自测结果。

## 启用 GitHub Actions CI

仓库附带了完整的 CI 模板 [`.github/ci.example.yml`](.github/ci.example.yml)。在拥有 `workflow` 权限的 GitHub 环境下，将其复制到 `.github/workflows/ci.yml` 即可在每次 Push / PR 自动在 Node 20 / 22 / 24 矩阵运行 `npm test` 与 `npm run verify:release`。
