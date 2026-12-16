# 贡献指南

## 可以贡献什么

1. **场景配方**：在 `recipes/` 里加一个可复现的工作流（目标、步骤、验证）；
2. **工具**：在 `agent-tools.mjs` 加工具，必须带权限级别与失败信息；
3. **技能**：在 `skills/` 加 markdown 技能卡；
4. **评测任务**：在 `eval/tasks.json` 加真实任务。

## 开发要求

- Node.js 22+，零外部依赖优先；
- 新工具必须返回 `{ ok, text }`，失败文本以「失败：」开头；
- 涉及文件/命令的工具必须有路径限制或白名单；
- 提交前跑：
  ```powershell
  node --check agent-core.mjs
  node --check agent-tools.mjs
  node --check boethos-server.mjs
  npm run eval
  ```
- 评测通过率不能低于基线（当前 60%，目标 90%）。

## 提交规范

- 一个 PR 只做一件事；
- 描述里写：解决什么问题、怎么验证、失败时怎么恢复；
- 不要提交模型文件、密钥、个人路径之外的运行时数据（见 `.gitignore`）。

## 安全

- 不要提交 `.secrets/` 或任何 API key；
- 高风险动作（删除、发送、支付）必须走权限门控或确认；
- 报告安全问题请私下联系维护者，不要开公开 issue。
