# boethos agent v2 — 模块契约（并行开发用）

目标：把 Work 模式升级成真 agent：观察闭环、可执行计划、失败重试、权限落地、后台任务、更多工具、并行调用、成功判定、playbook 记忆。

## 文件边界（禁止越界写）
- `boethos/agent-tools.mjs`：工具实现（新文件，由 tools agent 写）
- `boethos/agent-jobs.mjs`：后台任务（新文件，由 jobs agent 写）
- `boethos/ui/app.html`：UI（由 ui agent 独占）
- `boethos/agent-core.mjs` + `boethos/boethos-server.mjs`：由 lead 写

## agent-tools.mjs 契约
```js
export const TOOL_DEFS = [
  { name, desc, arg, perm: 'read'|'input'|'write'|'exec', risky: boolean }
];
export async function runTool(name, arg, ctx = {}) -> { ok: boolean, text: string }
export async function observe(opts = {}) -> { ok: boolean, text: string }
// ctx: { permission, emit(event), rootDir }
```
工具清单（全部实现）：
- observe：全屏截图 OCR + 顶层窗口列表（PowerShell UIA），返回文本
- read_file（D:\AI 下，≤256KB）、write_file（D:\AI 下，≤256KB）
- shell：白名单命令（dir / Get-ChildItem、git status、node --check、python --version），30s 超时
- clipboard_get / clipboard_set（文本，≤16KB）
- open_app（edge/chrome/firefox/cloudmusic/wechat/notepad/calc/explorer/outlook）
- open_url（http(s)）
- click_text / type_text / press_key / wait
- office_read / outlook_read / web_search / time
- browser_control：`goto:<url>` 打开；`read` 用 Playwright 可选，失败返回不支持
返回值统一 `{ok, text}`；失败 text 以「失败：」开头。
依赖现有脚本：`boethos-ps.ps1`、`ui-find.ps1`、`boethos-input.ps1`、`boethos-outlook-ui.ps1`、`tools/boethos_tools.py`。
注意：DSH 沙箱是 Low IL，UIA/键鼠可能失败，要捕获并返回清晰错误。

## agent-jobs.mjs 契约
```js
export async function createJob({ title, prompt, options }) -> job
export async function getJob(id) -> job|null
export async function listJobs(limit=20) -> job[]
export async function updateJob(id, patch) -> job|null
export async function appendEvent(id, evt) -> void
export async function cancelJob(id) -> boolean
export function isCancelled(id) -> boolean
```
- 持久化：`boethos/jobs/<id>.json`，job = { id, title, prompt, options, status: 'running'|'done'|'failed'|'cancelled', createdAt, updatedAt, events: [] }
- 并发写用临时文件 + rename；单进程内 Map 缓存。

## UI（app.html）契约
不要改已有功能；只加：
1. TRACE 支持新 kind：`plan`（步骤 checklist：done/doing/pending）、`observe`（观察摘要，可折叠）、`tool`/`status`/`research` 保持。
2. 确认弹窗：收到 `: confirm={"id","tool","arg","reason"}` 时显示工业风确认框（允许/拒绝），POST `/api/confirm` body `{id, allow}`。
3. 后台任务面板：顶栏加 `JOBS` 按钮，拉 `GET /api/jobs`，显示状态/标题/时间，支持取消 `POST /api/jobs/:id/cancel`；每 2s 刷新（面板打开时）。
4. TRACE 中并行工具调用可并排显示（同一 step 多个 tool 行即可）。
5. 样式延续工业风（石墨黑/等宽/琥珀+绿 LED）。
6. 不引入外部依赖；不破坏 SSE、Markdown、chips、设置、Work 开关。
预览用 `http://127.0.0.1:8787/`；可加 `?trace=1` 示例。
