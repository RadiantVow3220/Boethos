# Toolchain V1 模块契约（Lead 与子模块共同遵守）

boethos 是 Node 24 ESM 项目（`D:\AI\boethos`）。所有新增工具模块必须满足本契约，Lead 会把它们注册进统一工具中心（`tool-registry.mjs`）。

## 1. 模块导出

```js
// <module>.mjs
export const defs = [
  { name, desc, arg, perm: 'read' | 'write' | 'exec' | 'input', risky: boolean, pack: 'project' | 'edit' | 'git' | 'check' | 'build' | 'web' | 'mcp' }
];

export function createTools({ root, workspace = WORKSPACE } = {}) {
  return {
    defs,                       // 同上（可含本实例信息）
    async execute(name, rawArg, ctx = {}) { /* 返回 { ok, text, ...extra } */ }
  };
}
```

- `rawArg` 是字符串：以 `{` 开头按 `JSON.parse` 解析；否则可按单路径/单查询处理。
- `ctx`：`{ permission, signal, confirm(name, preview, reason) => Promise<boolean>, emit }`。
- **任何会修改文件或执行命令的工具**必须先调用 `ctx.confirm(name, preview, reason)`；返回 false 时返回 `{ok:false,text:'用户拒绝执行或后台无法确认'}`，不得产生副作用。
- 所有错误 catch 后返回 `{ok:false,text:'失败：...'}`；不要 throw 到外层（`AbortError` 可 rethrow）。
- `text` 截断到 ≤ 6000 字符；文件读写 ≤ 1 MiB；UTF-8。
- 路径必须在 `root`（realpath 后）内：拒绝 `..`、符号链接、`.secrets`、`.git`、`node_modules` 等；不得跟随越界链接。
- 不执行模型给的任意 shell 字符串；命令一律 `execFile(file, args, { shell:false })` 或等价，文件名/程序名来自项目配置/白名单。
- 测试写在 `eval/<module>.test.mjs`（`node:test`），用 `os.tmpdir()` 建临时工程；至少覆盖正常 + 越权/拒绝/错误场景。

## 2. 已有工具名（不要重复）

- `coding-tools.mjs`（当前由本次扩展）：`project_tree`、`search_code`、`read_range`、`file_hash`、`preview_diff`、`apply_patch`、`create_file`、`restore_checkpoint`、`git_status`、`git_diff`、`git_log`、`validate_syntax`、`run_tests`、`run_build`
- `agent-tools.mjs`（日常 4B 工具，不要动）：`observe`、`vision_look`、`remember`、`read_file`、`write_file`、`move_file`、`copy_file`、`organize_files`、`shell`、`powershell`、`cmd`、`clipboard_get/set`、`open_app`、`open_url`、`click_text`、`type_text`、`press_key`、`wait`、`office_read`、`outlook_read`、`web_search`、`time`、`browser_control`、`music_play`、`music_stop`、`foreground`

## 3. 各模块负责的工具（互不冲突）

| 模块 | 负责人 | 工具 |
|---|---|---|
| `code-analysis.mjs` | A | list_directory, glob_files, search_regex, read_many, file_info, create_directory, get_symbols, find_symbol, find_references, dependency_graph, project_summary |
| `coding-tools.mjs`（扩展） | B | edit_file, multi_edit, insert_lines, replace_range, apply_patch_text, format_code |
| `build-tools.mjs` | C | detect_project, run_lint, run_typecheck, parse_errors, read_build_log, get_process_status, cancel_build, run_build_managed, run_tests_managed |
| `checkpoint-tools.mjs` | D | checkpoint_list, checkpoint_compare, checkpoint_diff, git_show |
| `mcp-client.mjs` | E | 动态 `mcp__<server>__<tool>` + loadMcpConfig/createMcpManager |
| `web-tools.mjs` | F | preview_web, capture_screenshot, check_console, inspect_layout, test_interaction, visual_review, compare_screenshot |

## 4. 测试与提交

- 只改自己负责的文件；不要 git commit；不要启动/停止服务；不要读 `D:\AI\.secrets`。
- 完成前运行 `node --test eval/<你的测试>.mjs` 并以真实输出为准。
- 最终回复：文件清单、导出接口、测试 pass/fail 数、已知限制。
