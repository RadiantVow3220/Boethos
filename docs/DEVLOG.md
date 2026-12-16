# boethos — 本地 UI 自动化 agent

**boethos**（希腊语 Βόηθος，"帮助者"）是这套本地 UI 自动化 agent 的名字：

- `ui-find.ps1` —— 眼睛和手：UI Automation / Windows OCR / VL 兜底定位，可选点击；
- `brain-hands.mjs` —— 4B 大脑 + 0.8B 手脚的"观察 → 决策 → 执行 → 再观察"循环；
- `boethos.mjs` —— agent 入口：带工具集、护栏、屏幕变化比对和多步执行（默认 dry-run）；
- `Qwen3.5-0.8B + mmproj` —— 视觉兜底与手脚模型。

## boethos（agent 入口）

```bat
boethos.cmd "点击软件更新"                                    :: 默认只规划，不碰桌面
boethos.cmd "点击创建文件" --fixture shots\fixture-synthetic.json
boethos.cmd "在搜索框输入 hello 并回车" --allow-act            :: 真正执行
```

**工具**：`ps_run`（PowerShell 白名单：`Get-*` / `Test-Path` / `Resolve-Path` / `Copy-Item` / `Move-Item` / `Rename-Item` / `New-Item`（路径限 `D:\AI` 下）/ `Start-Process` 仅 notepad、calc、mspaint、explorer、winver、charmap；禁止管道、串联、重定向和破坏性动词）/ `click_text` / `type_text` / `press_key`（Enter、Tab、Esc、方向键等白名单）/ `scroll`（≤2000px）/ `wait`（100–5000ms）/ `done` / `fail`。

**优先程序化**：能用 PowerShell 完成的目标（查进程、查路径、打开应用）优先 `ps_run`；只有必须操作界面时才 `click_text`。点击时 `ui-find` 会先尝试 UI Automation 的 `Invoke/Select/LegacyIAccessible` 默认动作，**失败才退回鼠标坐标**，并在结果的 `method` 里如实记录（`invoke` / `select` / `legacy` / `mouse` / `denied`）——能程序化调用就不点坐标，减少误点。

**每一步**：截图 + Windows OCR → 0.8B 给候选打类型标签 → 按目标关键词用 LCS 预筛出 ≤12 条短名单 → 4B 选工具 → 确定性护栏 → 执行 → 再观察并比对屏幕文字变化。

**护栏**：`click_text` 的目标必须能在候选里规范化匹配到（大脑只写关键词时自动回填 OCR 原文），且与目标关键词有 ≥2 个连续字重合；按键/滚动/等待都有白名单和范围。

**停止条件**：`done` / `fail` / 最多 `--max-steps`（默认 5）/ 连续两步屏幕无变化 / 执行被拒。

实测（2026-12-06）：

| 目标 | 结果 |
|---|---|
| fixture「点击创建文件」 | 1 步 `click_text → 创 建 文 亻`，护栏放行 |
| 实时屏幕「点击 boethos」 | 1 步命中页面里含 boethos 的那行（回填 OCR 原文） |
| 实时屏幕「点击创建文件」（不存在） | 大脑乱猜「旧应用编辑」，护栏 0 字重合 → fail |
| 执行被拒 | `ui-find` 返回 `clicked=false`，循环立即停下并记录原因 |

## 办公助手模式 v1（可靠、话不多、活人气）

人格与说话规则见 [boethos-office.md](boethos-office.md)：先说结论、句子短、不客服腔、不确定直说、危险动作先问、交付带证据。

`--brief` 只输出一句人话：

```bat
boethos.cmd "检查 D:\AI\boethos\boethos-office.md 是否存在" --allow-act --brief
> boethos: 在。
```

**Playbooks**：
- [整理文件夹](playbooks/organize-downloads.md)：先 `-DryRun` 报数量与分类，确认后 `-Apply`；重名加后缀、不删文件、只处理一层。

实测（2026-12-06）：

| 项 | 结果 |
|---|---|
| 整理文件夹 | 6 个文件 → dry-run 计划 → apply 移入 5 类，树结构验证通过 |
| 路径护栏 | `Get-ChildItem C:\Windows` 被拒（path outside D:\AI） |
| 删除护栏 | `Remove-Item` 仍被拒 |
| 口吻 | `--brief` 输出「在。」/「不在。」 |
| 办公文档读写 | 未接（python-docx / openpyxl 可用，v2 再加） |

## v2：Office 文件 / 联网搜索 / 记忆 / 周报

本机没装 Microsoft Office（无 Word/Excel/PowerPoint/Outlook 的 COM ProgID），所以 v2 按**文件格式兼容**实现：生成/读取的 docx、xlsx、pptx 都能被 Office 正常打开；要驱动 Office 本体或 Outlook，需要先装 Office。

**新增工具**（按任务类型自动选子集，避免 4B 在 15 个工具里乱选）：
`web_search`（DDG lite 优先、Bing 兜底）、`web_fetch`（正文 ≤4000 字）、`office_read`、`office_stats`、`office_write`、`remember`、`recall`。

**实测（2026-12-06）：**

| 项 | 结果 |
|---|---|
| docx 写入 → 读回 | 标题/正文/要点完整，「周报测试 / 本周进展 / Office 读写接入」 |
| xlsx 统计 | `数据:3x3`，空值 0、数值范围 100–250 |
| pptx 生成 | 标题页 + 要点页，可被 python-pptx 读回 |
| 联网搜索 | DDG lite 返回「docx_百度百科 / 什么是 Docx 文件 / Aspose DOCX」等结果 |
| 周报 | 7 天 55 个产出、17 次调用、¥1.34、16 次运行，docx + md 双份 |
| 记忆 | 写入「下载夹默认路径 D:\AI\_downloads」，recall 可查回 |
| 失败样本 | `shots/failures.jsonl` 已记 3 条（ps_run 路径截断/选错工具），供以后微调 |

**已知短板**：4B 偶尔把 done 的 reason 退化成「在」；正常路径已用结果详情行兜底（搜索会打印前几条标题与链接）。周报、Excel、PPT 的工具调用已经跑通，但复杂指令（多步组合、跨文件汇总）还需要更强的脑子或微调。

**Outlook**：本机是新版 Outlook（`olk.exe`，无 COM），收发走 UI 自动化，必须在普通窗口运行；细节见 [boethos-outlook.md](boethos-outlook.md)。

## ui-find —— 按可见文字定位并点击

三级回退，按可靠性和成本排序：

1. **UI Automation** — 元素自带 `Name` + 精确矩形，零模型、毫秒级。
2. **Windows OCR**（`Windows.Media.Ocr`，系统自带）— 截屏取每词矩形，约 0.2–0.6 秒，中文识别好。
3. **本地 Qwen3.5-VL（mmproj）** — 最后兜底，慢且坐标精度低，仅用于"图标/无文字"场景。

## 快速开始

```bat
rem 看当前有哪些顶层窗口
ui-find.cmd -ListWindows

rem 只定位，不点击（先看坐标对不对）
ui-find.cmd -Text "创建文件" -Window "*文件资源管理器*" -Json

rem 定位并点击
ui-find.cmd -Text "创建文件" -Window "*文件资源管理器*" -Click

rem 跳过 UIA，只用 OCR
ui-find.cmd -Text "创建文件" -OcrOnly -NoVision

rem 看 OCR 读到了什么（排错用）
ui-find.cmd -OcrDump -VisionImage ".\shots\synthetic.png"

rem 离线图片测试（不碰桌面）
ui-find.cmd -Text "创建文件" -OcrOnly -NoVision -VisionImage ".\shots\synthetic.png" -Json
```

## 参数

| 参数 | 说明 |
|---|---|
| `-Text` | 要找的可见文字（子串匹配；OCR 层带容错，见下） |
| `-Window` | 顶层窗口标题正则；省略时用前台窗口做 UIA 范围 |
| `-Click` | 找到后点击中心点（默认只输出坐标） |
| `-Json` | 机器可读输出 |
| `-OutFile <path>` | 结果写 JSON 文件（无论是否 `-Json`） |
| `-ListWindows` | 列出所有顶层窗口（名字/类名/PID/矩形） |
| `-VisionOnly` | 跳过 UIA 和 OCR，直接视觉兜底 |
| `-OcrOnly` | 跳过 UIA，只用 OCR（不强制禁用视觉；加 `-NoVision` 才是纯 OCR） |
| `-OcrDump` | 打印 OCR 识别到的所有行/词/矩形，不搜索 |
| `-NoOcr` / `-NoVision` | 分别禁用 OCR / 视觉兜底 |
| `-OcrLanguage` | OCR 语言，默认跟随系统（本机 `zh-Hans-CN`） |
| `-VisionImage` | 用指定 PNG 代替实时截图（测试/离线用） |
| `-VisionModel` / `-VisionMmproj` | 覆盖视觉模型（默认本目录 0.8B；可指向 9B） |
| `-VisionPasses` / `-GridStep` | 视觉精修轮数 / 截图网格间距（默认 2 / 200px） |

输出字段：`ok / text / source(uia|ocr|vision) / confidence / clicked / click / matches[] / image / elapsedMs / ocrLanguage`。

## 实测结果（2026-12-06，本机 3840×2160 @150%）

**OCR 层**
- 合成图（100×100 按钮，文字「创建文件」）：**184 ms**，识别为「创 建 文 亻」（末字误读），容错匹配命中，rect `(304,341)-(394,367)`，中心 `(349,354)` —— 真值 `(350,350)`，误差 4 px。
- 实时全屏：**631 ms**，命中 Chrome 界面里的「本地模型…」文字，`confidence=high`。
- 容错规则：先精确子串匹配；不一致时对长度 ≥3 的关键字做 Levenshtein 滑动匹配（允许 `min(2, max(1, len/4))` 个字符差异），命中记 `confidence=medium`；长度 ≤2 的关键字只接受精确匹配（避免误点）。

**UI Automation**
- 经典 Win32 窗口能直接拿到 `Name` + 精确矩形，零模型。
- 但在 **DSH 沙箱（Low 完整性级别 S-1-16-4096）** 里，Chrome / 微信(Qt) / Windows 11 资源管理器 / 新版记事本的内部控件不可见（实测 Chrome 整窗 2 个节点、微信 2 个、资源管理器 12 个），并且 `SetCursorPos` 返回 false——**鼠标注入被拒**。
- 从普通 cmd / 双击 `ui-find.cmd` 运行（Medium IL）时覆盖完整，点击可用；工具检测到 Low IL 会在输出里提示。

**视觉兜底（0.8B + mmproj）**
- 能读出界面文字，但坐标精度不足（合成按钮曾给出 `(135,240)`，真值 `(350,350)`）。结果一律 `confidence=low` 并保存截图证据；几何质检会直接拒掉细条/超大的离谱结果。
- 要更准可把 `-VisionModel/-VisionMmproj` 指向 9B 的模型和投影器。

## 坐标与 DPI

- 启动时设 per-monitor DPI aware v2，所有坐标是**物理像素**（本机逻辑 2560×1440，物理 3840×2160）。
- 截图、OCR 词框、UIA 矩形使用同一坐标空间。
- 点击用 `SetCursorPos` + `mouse_event`，不走第三方"绝对坐标"接口（Windows-MCP 在 150% 缩放下有已知坐标 bug #607）。

## 安全

- 默认只输出坐标，**加 `-Click` 才会点**。
- 视觉兜底点击属低置信度，每次保留证据截图；危险按钮（删除/格式化/支付）建议先人工看截图。
- 多命中时排序：完全匹配 > 面积最小 > 靠上/靠左，只点第一个。

## 依赖

- Windows PowerShell 5.1（系统自带），UIA / 截图 / OCR 全部用系统组件。
- 视觉兜底才需要 `D:\AI\tools\llama.cpp\dist-b12722\llama-mtmd-cli.exe` 和本目录的 GGUF/mmproj。
- 脚本以 UTF-8 with BOM 保存（PowerShell 5.1 才能正确读取中文）。
- `shots\synthetic.png` 是自检夹具：黑白网格 + 蓝色按钮「创建文件」+ 干扰文字「打开设置」。

## brain-hands —— 4B 大脑 + 0.8B 手脚

`brain-hands.mjs` 把蜂群 POC 的"大脑/手脚"分工接到 UI 自动化上：

```
观察（截图 + Windows OCR）
   → 手脚（qwen3.5-0.8b，127.0.0.1:11710）：给每条候选文字打类型标签（button/menu/link/text/other）
   → 大脑（qwen3.5-4b，127.0.0.1:11711）：根据目标 + 候选 + 历史，输出 {"action":"click|done|fail",...}
   → 执行（ui-find.ps1，UIA/OCR 定位 + 点击）
   → 再观察，最多 --max-steps 轮
```

启动两个本地服务：

```bat
D:\AI\tools\llama.cpp\dist-b12722\llama-server.exe -m "D:\AI\Models\qwen3.5-4b\Qwen3.5-4B-Q4_K_M.gguf" -ngl 99 -c 16384 --port 11711
D:\AI\tools\llama.cpp\dist-b12722\llama-server.exe -m "D:\AI\Models\qwen3.5-0.8b\Qwen3.5-0.8B-Q4_K_M.gguf" -ngl 99 -c 8192 --port 11710
```

用法：

```bat
node brain-hands.mjs --goal "点击创建文件" --dry-run
node brain-hands.mjs --goal "点击创建文件" --fixture shots\fixture-synthetic.json --dry-run
node brain-hands.mjs --goal "点击创建文件" --click
```

护栏（防止小模型乱点）：
- 大脑的 `target` 必须**原样出现在候选列表里**；
- 还必须与目标关键词有 **≥2 个连续相同汉字**，否则强制改判 `fail`；
- 0.8B 的类型标签只作提示，大脑看到的始终是原始文字 + 坐标；
- 点击注入失败（Low IL 沙箱）时 `ui-find` 返回 `clicked=false`，循环立即停下并记录原因。

实测（2026-12-06）：

| 项 | 结果 |
|---|---|
| 4B 单步决策 | 0.33 s，JSON 合法 |
| 0.8B 类型分类（6 条） | 3/6 正确（保存/创建文件/取消对；文件→text、欢迎语→button、了解更多→link） |
| fixture「点击创建文件」 | 1 步选中「创 建 文 亻」，guard 通过（与目标重合 3 字） |
| 实时屏幕（目标不存在） | 大脑先猜「旧应用编辑」，guard 判定 0 字重合 → fail |
| 一轮实时观察（30 候选 + 30 次手脚 + 大脑） | 约 8.4 s |

## 启动方式（方案 A：本地服务 + Edge 应用窗口）

- `boethos-ui.cmd`：检查/启动本地服务，再用 Edge `--app` 打开独立窗口（没有地址栏和标签页）。
- 桌面快捷方式 `boethos.lnk`：图标取自 `logo-triangle-white-trinity.svg`，双击即用。
- 服务：`boethos-server.mjs`，`http://127.0.0.1:8787`，托管 `ui/`；`/api/chat` 流式转发到本地 4B（`http://127.0.0.1:11711/v1/chat/completions`）。
- 思考默认关闭（`chat_template_kwargs.enable_thinking=false`），首字更快；需要思考时启动服务前设 `BOETHOS_THINKING=1`。
- 通过 8787 打开时页面自动使用 `/api/chat`，不用手填端点；直接双击 `index.html` 仍走本地 mock。
- 端口/上游可用 `BOETHOS_PORT` / `BOETHOS_UPSTREAM` 覆盖。- 启动器现在会确保 **llama-server(4B, 11711)** 与 **boethos 服务(8787)** 都在运行；已在运行则跳过，不重复启动。
- **开机自启（可选，默认关闭）**：
  - 开启：`powershell -File D:\AI\boethos\boethos-autostart.ps1 -Action on`
  - 关闭：`-Action off`；查看：`-Action status`
  - 只启动后台服务，不弹窗口；双击桌面图标仍然是打开窗口。
- 路径可覆盖：`BOETHOS_LLAMA_EXE`、`BOETHOS_LLAMA_MODEL`。
## multiagent（4B 主脑 + 0.8B 手脚）

- 模型选择器新增 `multiagent`：3 个 0.8B 手脚（11710）并行做分析/提纲/风险点，4B 主脑（11711）综合后流式回答。
- 手脚数量可用 `BOETHOS_HANDS` 调整（1–6，默认 3），端点可用 `BOETHOS_HANDS_URL` 覆盖。
- 实测：`multiagent hands=3`，短问题整轮 0.38s，SSE 首包带 `: multiagent hands=3` 注释。
- 配色同步：主黄色改为 `#FFFA00`，悬停 `#FFF500`（浅色/深色一致）。
## 入口

- **应用窗口**：双击 `D:\AI\boethos\ui\index.lnk`，或桌面 `boethos` 图标；由 `boethos-open.ps1` 启动服务后以 Edge `--app` 打开。
- 页面本体是 `ui/app.html`；服务根路径 `/` 直接返回它，`/index.html` 会 302 跳到 `/app.html`。
- 直接双击 `app.html` 会看到黄色提示层：浏览器标签页无法隐藏地址栏，请改用上面的快捷方式。
## Agent 工具权限（2026-12-06）

- 新增 `time`（本机时间）、`open_app`（edge/chrome/firefox/cloudmusic/wechat/notepad/calc/explorer）、`open_url`（默认浏览器打开 http(s) 网址）。
- `ps_run` 的 `Start-Process` 白名单同步扩到上述应用，并允许直接打开网址。
- 打开应用/网址、发送邮件都是单次动作：成功后立即结束，不重复执行。
- DSH 工具壳是 Low IL：普通应用能开；需要完整用户权限（管理员/UWP 受限应用）时，从普通窗口运行 `boethos.cmd`。
- 注意：应用窗口里的聊天目前不带工具（纯对话）；带工具的是命令行 agent `boethos.mjs`。
## v3：权限 / 技能 / 插件市场 / 思考强度 / 上下文压缩 / Work 模式

- **权限**：设置里的 4 档（只读 #00FFA2 / 标准 #4B93FF / 完全 #FFFA00 / 自定义 #FF00F0）。当前是**提示层**：写进 system prompt 约束模型行为，不做操作系统级强制。
- **技能**：`skills/*.md`（周报整理 / 文件整理 / 联网调研），勾选后正文注入 system prompt；可在设置里多选。
- **插件**：`plugins/catalog.json` + `plugins/installed.json`；面板含「已安装 / 市场」，支持安装、停用、卸载（只改本地状态，不执行第三方代码）。
- **思考强度**：关/低 = 关闭 Qwen thinking；中/高 = 开启（会明显变慢、流变大，演示慎用）。
- **上下文压缩**：超过约 12k 字符或 6 条以上时，用 4B 把较早消息压成摘要再发送；SSE 会带 `: context=compressed`。
- **Work 模式**：计划 → 草稿 → 评审 → 最终回答（多轮多步）；SSE 带 `: work steps=3`；Work 模式有独立配色（5 套），通过 `data-mode="work"` + `data-work-accent` 生效，关闭后恢复普通配色。
- 助手消息顶部 chips 显示：`multiagent ×N`、`work 3 步`、`上下文已压缩`、`思考：低`。- Work 模式开关已移到**新对话/空会话的主界面**（空状态里的「Work 模式」胶囊），设置面板不再放开关，只保留 Work 配色；`?new=1` 可直接打开一个空会话便于演示。- 权限与思考强度已从设置面板移入**聊天输入区工具栏**：权限是带色点的下拉（只读/标准/完全/自定义，色点 #00FFA2/#4B93FF/#FFFA00/#FF00F0），思考是「思考关/低/中/高」下拉；两者仍通过 options 传给后端。
## 动效（2026-12-06，MiniMax M4 + 已安装 UI skills）

- 会话切换：`.chat-inner` 150ms 淡入上移；空状态子元素 40ms 依次淡入。
- 面板：设置抽屉 `translateX` 180ms 滑入；技能/插件弹层淡入+轻缩放；遮罩淡入。
- 控件：switch 轨道/圆钮 160ms、swatch 选中 120ms、分段控件滑块、侧栏 200ms。
- 微交互：hover 抬 1px、active 缩放 .98、输入框聚焦过渡。
- 令牌 `--dur-fast/--dur/--dur-slow/--ease`；`prefers-reduced-motion` 下关闭动画。- 动效补齐：会话项、插件 tab、模型/权限/思考下拉、输入框、工具按钮、跳转按钮全部加过渡；设置与技能/插件面板里的复选框改成自绘样式（勾选缩放 120ms）；分段控件滑块、switch、swatch 均已覆盖。
## 联网检索（免费优先）

- 无 key：relevant 走 DuckDuckGo-lite → Bing HTML；recent 走 Google News RSS → Bing News RSS。
- 有 key：优先 Serper（relevant 取前 4；recent 用 tbs=qdr:w 近一周），失败自动退回免费链。
- key 放 `D:\AI\.secrets\serper_api_key.txt`（或环境变量 `SERPER_API_KEY`），无需重启。
- 模式由 0.8B 手脚按问题判断，SSE 带 `: research=recent|relevant`。
## v2 真 agent（2026-12-06，多智能体并行实现）

模块：
- `agent-core.mjs`：可执行计划、观察闭环、失败重试、权限检查、并行工具、完成验证、playbook。
- `agent-tools.mjs`：17 个工具（observe/read_file/write_file/shell/clipboard/open_app/open_url/click_text/type_text/press_key/wait/office_read/outlook_read/web_search/time/browser_control）。
- `agent-jobs.mjs`：后台任务持久化（`boethos/jobs/<id>.json`），状态 running/done/failed/cancelled，events ≤500。
- `boethos-server.mjs`：`/api/confirm`、`/api/jobs`、`/api/jobs/:id/cancel`，SSE 实时 trace。
UI：TRACE 增加 PLAN checklist、OBSERVE 行、并行工具行；确认弹窗；JOBS 面板（2s 刷新）。
验证：read 权限拦截 open_app；jobs 后台跑完 done；并行 `time+observe` 通过；playbook 已落盘。
限制：键鼠注入在 DSH Low IL 可能无效；新版 Outlook UIA 需 WebView2 accessibility；browser_control read 需 Playwright。
## 自动审批（auto 权限，2026-12-06）

- 权限档位「自动审批（0.8B）」取代原来的「自定义」。
- 每个非只读动作（open_app/click/type/shell/write…）先交给独立的 0.8B 模型判断：ALLOW / DENY + 理由；结果以 `kind:"judge"` 事件显示在 TRACE（AUTO-APPROVE）。
- 拒绝会阻止执行并记录原因；审批模型不可用时默认 DENY（安全侧）。
- 实测：`打开记事本` → ALLOW（说明相关）；`shell 删除 D:\AI 下文件` → DENY（说明违反谨慎原则），未执行。