# Boethos Toolchain V1

目标：让 35B 专业附脑（以及未来所有专业附脑）通过**统一工具注册中心**使用一套完整工具链——能定位、能读、能精确改、能构建测试、能看 Diff、能截图验收——同时不把 80 个工具一次性塞进提示词。

```
                    4B 主脑 / 0.8B 集群 / 35B 专业附脑
                                │
                                ▼
                        tool-registry.mjs
              （工具注册中心 + 工具包 + 权限元数据）
                                │
                      Permission Gate（core）
              allowed(permission) · planOnly · auto-judge · confirm
                                │
     ┌──────────┬───────────┬───┴────┬──────────┬───────────┐
  文件/检索    精确编辑     构建测试   Git/检查点  Web/视觉    MCP 总线
     │          │            │          │          │           │
     └──────────┴────────────┴───┬──────┴──────────┴───────────┘
                                ▼
                      Evidence / 检查复验
                     （修改后自动重跑原检查）
```

## 1. 工具包（Tool Packs）

`agent-core` 在 35B + Work 模式下按目标与选项装配工具链；`options.toolPack`（字符串或数组）可显式指定，环境变量 `BOETHOS_TOOLPACK` 可改默认。默认（未指定）时：

| 包 | 何时加载 | 模型 | 内容 |
|---|---|---|---|
| `coding` | 默认 | deep | 项目检索/代码分析/精确编辑/Git/检查点/构建测试 |
| `web` | 目标含 网页/页面/前端/浏览器/截图/视觉/布局/交互/验收/UI 等 | deep | preview_web, capture_screenshot, check_console, inspect_layout, test_interaction, visual_review, compare_screenshot |
| `mcp` | 显式或 MCP server 配置的 `packs` 命中 | deep | 动态 `mcp__<server>__<tool>` |
| `blender` / `unreal` / `unity` | 显式或 MCP server 的 `packs` 命中 | deep | 对应 MCP server 的工具（P7，走 MCP） |
| `daily` | 4B/集群（不经本注册中心重建） | normal/swarm | 原有 26 个日常工具（agent-tools.mjs） |

专业 35B 在非 coding 会话仍只保留 `read_file / write_file / office_read`；只有 Work + coding（或 projectRoot/toolPack）才装配完整工具链。

## 2. 统一工具契约

每个工具模块导出 `defs`（`{name, desc, arg, perm, risky, pack}`）与 `createTools({root, workspace}) → {defs, execute(name, rawArg, ctx)}`。约定详见 `docs/TOOLCHAIN-CONTRACT.md`。

- `perm`：`read`（只读）/ `write`（改项目文件）/ `exec`（运行构建测试）/ `input`（GUI）。
- 写/执行类工具**自行调用** `ctx.confirm(name, preview, reason)`；后台任务没有确认人时返回“用户拒绝执行或后台无法确认”。
- 所有路径强制限制在项目根（realpath、拒绝 `..`、符号链接、`.secrets`、`.git` 等）。
- 命令一律 `execFile/spawn(shell:false)` 且程序名来自白名单/项目配置；模型不能传任意命令行。
- 修改类工具要求先 `read_range`，原文唯一匹配且内容哈希未变，写入后回读校验并创建检查点（`.boethos-history/<uuid>.json`）。
- 修改成功后，`agent-core` 自动按原参数重跑之前的检查（`pack==='check'` 的工具），最多两轮修复。

## 3. 工具清单

### 检索与理解（`code-analysis.mjs`，read）
`list_directory`、`glob_files`、`search_regex`、`read_many`、`file_info`、`get_symbols`、`find_symbol`、`find_references`、`dependency_graph`、`project_summary`；`create_directory`（write，需确认）。

### 基础项目工具（`coding-tools.mjs`）
`project_tree`、`search_code`、`read_range`、`file_hash`（read）；`preview_diff`（read）、`apply_patch`、`create_file`、`restore_checkpoint`（write）；`git_status`、`git_diff`、`git_log`（read）；`validate_syntax`、`run_tests`、`run_build`（exec）。
V1 新增：`edit_file`、`multi_edit`、`insert_lines`、`replace_range`、`apply_patch_text`（unified diff，多 hunk 严格上下文）、`format_code`（仅项目配置的格式化器）。

### 构建 / 测试（`build-tools.mjs`）
`detect_project`、`parse_errors`、`read_build_log`、`get_process_status`（read）；`run_build_managed`、`run_tests_managed`、`run_lint`、`run_typecheck`（exec，需确认）、`cancel_build`。

命令来源优先级：环境变量 `BOETHOS_BUILD_CMD` / `BOETHOS_TEST_CMD` / `BOETHOS_LINT_CMD` / `BOETHOS_TYPECHECK_CMD` → 项目根 `boethos.build.json` 的 `build` / `test` / `lint` / `typecheck`（字符串或 argv 数组）→ 自动检测（Node：`npm run build` / `npm test`；Python：`python -m pytest -q`；`.NET`：`dotnet build` / `dotnet test` 等）。程序名有白名单；执行结果写入 `.boethos-logs/<jobId>.log`，默认超时 120s，可取消。

示例 `boethos.build.json`（放在被开发项目根，由用户/管理员维护）：
```json
{
  "build": ["node", "scripts/build.mjs"],
  "test": ["node", "--test", "test/*.test.mjs"],
  "lint": "npx eslint .",
  "typecheck": "npx tsc --noEmit"
}
```

### Git / 检查点（`checkpoint-tools.mjs` + `coding-tools.mjs`）
`git_show`、`checkpoint_list`、`checkpoint_compare`、`checkpoint_diff`（read）；`restore_checkpoint`（write，coding-tools 提供）。

### 系统执行（`system-tools.mjs`，35B）
- `powershell`、`cmd`：**任意** PowerShell/CMD 命令（可写文件、删除、安装、移动、启动程序）；`perm: exec`，执行前必须 `ctx.confirm`（前台会弹确认；后台无人确认则拒绝）。cwd=项目根，默认超时 60s（1s–300s），输出截断 6000 字符，环境变量剥除密钥类字段。**不再对命令内容做白名单/黑名单**——安全边界是权限 + 用户确认。
- `open_folder`：用资源管理器打开文件夹（`perm: input`，拒绝 `.secrets` 与不存在路径）；也可传已知位置名（回收站/此电脑/下载/文档 等）。
- 通用打开：日常 4B 的 `open_app` / `open_folder` 由 `boethos-open-target.ps1` 解析——支持任意已安装应用（App Paths 注册表、PATH、常见安装目录、开始菜单快捷方式、UWP Get-StartApps）、Steam（注册表/常见路径/`steam://open/main`）、系统位置（回收站 `shell:RecycleBinFolder`、此电脑、控制面板、网络、设置 `ms-settings:`）与用户文件夹（下载/文档/桌面/图片/音乐/视频）。不再有应用白名单；`open_app` 打不开时如实返回失败原因。
- 日常 4B 侧对应：新增 `run_command`（任意 PowerShell/CMD，core 的 `alwaysConfirm` 强制确认，仅 full/auto 权限）与 `open_folder`；原 `powershell`/`cmd` 保持只读诊断。目标里出现 powershell/命令行/终端/资源管理器/打开文件夹 等词时，35B 自动走 coding 工具链获得这些工具。

### Web / 视觉验收（`web-tools.mjs`）
`preview_web`、`capture_screenshot`、`check_console`、`inspect_layout`、`test_interaction`（click/type/key/wait/expectText/eval）、`visual_review`（本地 VL，失败如实返回）、`compare_screenshot`。

### MCP 工具总线（`mcp-client.mjs`）
`mcp-servers.json`（或 `BOETHOS_MCP_CONFIG`）配置本机 MCP server；Boethos 通过 stdio JSON-RPC 2.0 握手、`tools/list` 发现、`tools/call` 调用；工具注册为 `mcp__<server>__<tool>`。
```json
{
  "servers": [
    { "name": "serena", "command": "uvx", "args": ["--from", "git+https://github.com/oraios/serena", "serena", "start-mcp-server"], "enabled": true, "permission": "read", "packs": ["coding"] },
    { "name": "blender", "command": "uvx", "args": ["blender-mcp"], "enabled": false, "permission": "write", "packs": ["blender"] }
  ]
}
```
- 每个 server 需显式配置 `command/args`；`permission: "read" | "write"`；`packs` 决定在哪些工具包下暴露。
- 写权限工具调用前会要求确认；子进程由管理器的 `close()` 回收。
- **MCP server 是外部程序**：只配置你信任的本机命令；本仓库不内置、不自动下载任何 MCP server。

## 4. 权限与安全

- 权限仍由原有 `options.permission`（只读/标准/完全/自动）控制；模型选择不改变权限。
- `planOnly`（“只给方案/不要改动/不要执行”）时只允许 `read` 工具。
- 所有文件/构建工具限制在项目根；项目根必须在 `BOETHOS_WORKSPACE`（默认 `D:\AI`）内；默认根 `BOETHOS_PROJECT_ROOT` 或 `D:\AI\boethos`；目标里出现存在的绝对目录时自动作为项目根；也可传 `options.projectRoot` / `options.project`。
- 后台任务（jobs/tasks）没有前台确认人，写/执行工具会被拒绝并如实报告（不会偷偷放行）。
- 35B coding 步骤上限默认 24（`BOETHOS_CODING_MAX_STEPS`，8–48）；非 coding 专业会话仍 8。

## 5. 端到端用法

API（或前端）调用：
```json
{
  "model": "boethos-4b",
  "stream": true,
  "options": {
    "brain": "deep",
    "mode": "work",
    "permission": "full",
    "toolPack": "coding,web",
    "projectRoot": "D:\\AI\\my-project"
  },
  "messages": [{ "role": "user", "content": "修复 calc.mjs 让测试通过，然后检查页面布局" }]
}
```
工具链流程：`project_tree/list_directory → search_code/get_symbols → read_range → edit_file/apply_patch → validate_syntax → run_tests → parse_errors → 修复 → 原检查复验 → git_diff/checkpoint_list → 交付`。

## 6. 测试

```powershell
cd D:\AI\boethos
node --test eval/code-analysis.test.mjs eval/coding.test.mjs eval/build-tools.test.mjs eval/checkpoint-tools.test.mjs eval/mcp-client.test.mjs eval/web-tools.test.mjs eval/toolchain.test.mjs eval/system-tools.test.mjs eval/brains.test.mjs eval/auxiliary.test.mjs eval/help.test.mjs
node --check agent-core.mjs; node --check boethos-server.mjs; node --check tool-registry.mjs
```
`eval/toolchain.test.mjs` 用 stub `decide` 驱动真实的 `runAgent` coding 流程（project_tree → read_range → apply_patch → run_tests → done），不依赖 35B/Ollama。

## 7. 已知限制 / P7 后续

- 35B 的 coding 路径仍需要 Work 模式 + 前台确认写入；后台无人确认时不会写入。
- `web-tools` 依赖本机 Edge 无头与视频验收用 VL 服务（11716）；VL 离线时 `visual_review` 明确失败。
- MCP 各 server 的真实工具需要你本机安装并配置（Serena/Blender/UE/Unity）；仓库只提供客户端与示例配置。
- 符号分析是启发式正则，不是 LSP/编译级语义分析（可接入 Serena MCP 补强）。
- P7 的 Unity/UE/Blender 专用工具包通过 MCP `packs` 标记实现，尚需按本机实际 MCP server 配好并逐项验证。
