# 场景配方

每个配方是一段可复现的工作流：目标 → 前置条件 → 步骤 → 验证 → 失败处理。

boethos 的价值不在"能调多少工具"，而在这些**具体工作能稳定完成**。新增配方请附一条 `eval/tasks.json` 评测。

| 配方 | 适用 | 需要 |
|---|---|---|
| [downloads-organize](downloads-organize.md) | 下载目录按类型归档 | 文件系统 |
| [weekly-report](weekly-report.md) | 把零散记录整理成周报 | 文本/Office 文件 |
| [email-triage](email-triage.md) | Outlook 邮件分诊与回复草稿 | Outlook + UIA |

约定：
- 所有移动/删除动作先 dry-run，用户确认后执行；
- 每步有可验证结果（文件存在、数量、标题）；
- 失败要说明卡在哪一步、试过什么。
