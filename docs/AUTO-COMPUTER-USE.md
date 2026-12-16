# Auto Computer Use (Beta)

输入框工具栏里的 **Auto Computer Use `beta`** 复选框（`#optACU`）。勾选后：

- 模型知道它可以看屏幕并用鼠标/键盘控制电脑，由它**自主判断**什么时候需要（只在必须操作图形界面、普通工具做不了时用；能用 open_app/open_folder/文件/Office/run_command 完成就不用）。
- 每一步点击都会：**点击前截图 → 桌面显示可见的虚拟鼠标（亮黄箭头移动到目标 + 点击涟漪 + 可选文字标签）→ 真实左键点击 → 点击后截图**，前后截图保存到 `shots/acu/`，并在 TRACE 工具行内显示缩略图（`/shots/acu/...`）。
- **不勾选**时：`click_text`、`type_text`、`press_key`、`computer_click`、`computer_plan` 都不会出现在 4B 的工具列表/schema 中（提示词也明确声明 ACU 未开启）；模型不会做鼠标/键盘自动化。如果任务必须操作界面，它会提示用户勾选该复选框。

## 工具

| 工具 | 权限 | 说明 |
|---|---|---|
| `computer_click` | input | 参数 `{"text":"屏幕可见文字"}` 或 `{"x":..,"y":..}`；文字通过 UIA/OCR 定位（`ui-find.ps1`），然后虚拟鼠标点击；返回前后截图路径 + `images`。 |
| `click_text` | input | 原有工具，ACU 开启时与 `computer_click{text}` 走同一条虚拟鼠标路径。 |
| `type_text` / `press_key` | input | 原有键鼠工具；ACU 开启时操作前后各截一张图（`shots/acu/`）。 |
| `computer_plan` | read | **3 个 0.8B 手脚并行干活**：先读取屏幕 OCR/窗口（`observe`），再并发问 3 个 0.8B（`hands.mjs`，`runHands` width=3，hand 服务已配置 `--parallel 3`）：手1 定位/手2 下一步/手3 核对与风险；返回建议 + 屏幕截图，由 4B 决策执行。 |
| `observe` / `vision_look` | read | 屏幕 OCR / 本地 VL 描述（不依赖 ACU，始终可用）。 |

通用工具（`open_app`/`open_folder`/`run_command`/文件工具等）保持可用。ACU 工具只对日常 4B 和非 coding 的专业附脑会话开放；35B coding 工具包路径不包含它们。

## 虚拟鼠标实现

- `boethos-gui-action.ps1`（计划任务 `BoethosGuiAction`，Medium IL）新增 `virtual_click` 分支，调用 `boethos-virtual-click.ps1`。
- 脚本：设 DPI aware（物理像素）→ 截屏 Before → WinForms 覆盖层（`TopMost`、透明颜色键、`WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TRANSPARENT | WS_EX_LAYERED`，不抢焦点不挡鼠标，显示不激活）绘制 `#FDFD1F` 箭头平滑移动到目标 + `#FF5A4D/#00FFA2` 点击涟漪 + 标签 → 隐藏覆盖层 → `SetCursorPos` + `mouse_event` 左键 down/up → 等约 250ms → 截屏 After → 关闭释放资源。坐标按主屏物理像素（本机 3840×2160）。
- `agent-tools.mjs` 的 `guiBridge` 轮询间隔 500ms → 150ms，单次点击约 1.5–2s（含 PowerShell 启动与 4K 截图）。
- 截图目录：`shots/acu/<ISO时间>-<序号>-before.png` / `-after.png`（`type_text`/`press_key` 由 node 侧 PowerShell `CopyFromScreen` 截取）。TRACE 缩略图通过新增的 `GET /shots/...` 静态路由提供（路径限制在 `shots/` 下、仅图片扩展名）。
- 后台任务（`/api/jobs`、`/api/tasks`）强制 `autoComputerUse:false`（没有可见前台交互，不做屏幕自动化）。

## 模型如何知道 / 如何自主判断

`agent-core.mjs` 根据 `options.autoComputerUse` 生成提示词块并过滤工具：

- 开启：`【Auto Computer Use (Beta) 已开启】...由你自主判断何时使用：只有当任务必须操作图形界面...且用 open_app/open_folder/文件/Office/run_command 等普通工具无法完成时才用...每次只做一步：先看屏幕...点击优先传可见文字而不是猜坐标，操作后用返回的 after 截图核对。`
- 未开启：`【Auto Computer Use (Beta) 未开启】当前不能使用鼠标/键盘控制电脑...` 且键鼠工具被过滤掉。

`agent-core` 生成工具 schema 的 enum 来自当前可用工具，因此未勾选时模型无法选择这些工具；`computer_click` 的 `INPUT_TOOLS` 触发点击后的自动 `observe`。

## 实测（2026-12-16）

- 单元：`node --test eval/acu.test.mjs eval/hands.test.mjs eval/virtual-click.test.mjs`
  - ACU 开关时的工具/提示词/权限门控 6 项；hands 3 并发（峰值并发=3）6 项；虚拟点击脚本协议/截图/非法坐标 3 项。
- 真实桌面：临时 WinForms 测试窗口（按钮「ACU测试按钮」）上调用 `runTool('computer_click', {"text":"ACU测试按钮"})` → 点击成功（按钮 Click 写标记文件），前后截图约 700KB。
- 端到端 `/api/chat`（4B v3 决策 + base 最终回答，`autoComputerUse:true`）：模型自主选择 `computer_click` 点击按钮；TRACE 返回 2 张截图；`autoComputerUse:false` 同请求未点击、未执行键鼠工具。
- `computer_plan` 真实调用 0.8B 服务：3 个手脚并行返回（约 4.1s 含 OCR 与截图）。
- UI（Edge 无头）：复选框存在，点击后 checked/`on` 样式生效，页面无异常；TRACE 工具行图片缩略图渲染已验证。

## 已知限制

- 仅主屏（主屏物理像素；多屏/副屏未处理）；覆盖层不跨屏。
- 没有 Esc/F12 急停、没有"用户动鼠标即暂停"、没有逐步确认开关（目前靠勾选 + 可随时 Ctrl+C/关闭页面；后台已禁用）。
- 坐标点击对 DPI 敏感（已做 DPI aware 并实际验证 150% 缩放 4K 屏）；拖拽/滚动/热键/组合键尚未封装成 ACU 工具（仅有 `type_text`/`press_key`）。
- 网页/CEF 应用可能仍忽略合成输入（与原有工具相同的限制）；`computer_plan` 依赖 0.8B 服务（11710）与 Windows OCR，0.8B 不在线时手脚会返回失败但主流程仍可继续。
- 4K 全屏 PNG 每张约 0.7MB；大量步骤会占用磁盘，`shots/` 已入 `.gitignore`，需自行清理。
- Beta 目前以日常 4B 与非 coding 专业会话为主；35B coding 工具包（Work+coding）不加载 ACU 工具。
