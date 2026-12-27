# LibriSeek 项目 Agent 规范

## Git 提交规范（强制）

- **每次完成任务并通过验证后，必须自行执行 `git commit`，严禁留一堆未提交改动等待用户提醒。**
- Commit message 遵循 Conventional Commits 规范：
  - `feat:` 新功能
  - `fix:` Bug 修复
  - `docs:` 文档与规范修改
  - `refactor:` 重构（不改变外部行为）
  - `test:` 新增或调整测试
  - `chore:` 构建、配置、依赖或杂项
- 提交粒度要求：一次 commit 聚焦一个独立改动主题；如果同时完成了多个无关修复/功能，请拆分提交。
- **提交前必须检查 `git status` 与 `git diff`**，确保：
  - 相关测试已通过（如 `npm test`）。
  - **严禁提交**敏感信息与本地产物：`账密.txt`、`node_modules/`、`dist/`、`*.log`、`*.tmp`、密钥或 Token。
- 未经用户明确要求，不要擅自 `git push` 或修改远程仓库配置。

## 开发与验证

- 单元测试：`npm test`（覆盖 `test/pinyin.test.js`、`test/search.test.js`、`test/ai.test.js`）。
- 开发调试：`npx electron . --dev`（不置顶、不启动看门狗）。
- 涉及渲染进程交互/动画/焦点类的 bug，优先使用 Electron 脚本实测复现并验证修复效果。
- 不要在代码或文档中泄露 `账密.txt` 内容；注意 `dist/` 中已有打包产物不会随源码修改自动更新，涉及打包时需提醒用户或按需执行 `npm run dist`。

## AI 荐书模块约定

- 界面已固定提供 `↻ 换一批` 按钮；AI `followUps`（后续建议）提示词与服务端过滤（`FOLLOW_UP_PROMPT_LINES` / `isGenericRefreshFollowUp` / `normalizeFollowUps`）必须同步维护，禁止输出“换一批、再来一批、换一组、更多推荐、还有吗”等同义泛化刷新词。
