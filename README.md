# boethos

本地优先的 **Windows 工作助理**：4B 主脑 + 0.8B 手脚，能看屏幕、开应用、读写文件、跑 PowerShell、查邮件、联网检索，并留下可核对的调用轨迹。

> 目标不是"更强的聊天"，而是"真的替你动手，且数据不出本机"。

> **Windows 启动器**：双击仓库根目录的 **`boethos.lnk`** 即可启动（自动准备本地服务并打开应用窗口）。如果仓库不在 `D:\AI\boethos`，请改用 `boethos-ui.cmd`（脚本按自身所在目录定位）。
>
> **Basalt 可选分支**：本分支 `basalt` 基于 `v0.1.1`（并包含之后的 Ollama 低显存修复），为小显存 RTX 50 系（Blackwell）用户提供可选的 Basalt 重载后端；默认自动检测，没有 Basalt 时回退 Ollama。详见 [docs/BASALT.md](docs/BASALT.md)。

## 为什么做它

云端 AI 很强，但你的文件、邮件、屏幕不该全部上传。boethos 把「理解 + 动手」放在本机：

- 模型可换：本地 llama.cpp，或任意 OpenAI 兼容端点；
- 行为可审计：每次工具调用、检索来源、权限判断都显示在 TRACE 面板；
- 经验会积累：SQLite 记录应用路径、成功配方、失败模式。

## 现在能做什么

- 自然语言指挥：打开**任意应用/系统位置**（open_app 通过 App Paths 注册表、开始菜单、PATH、Steam 注册表解析；如“打开 steam”“打开回收站”“打开此电脑/控制面板/设置”），以及网页、点击/输入、等待；
- **观察闭环**：动作后 OCR 看屏幕，再决定下一步；
- 文件与 Office：读写当前工作区下文本（默认 `D:\AI`，可在 设置 → 工作区 切换），读 docx/xlsx/pptx；
- 白名单 PowerShell / CMD 只读诊断；`run_command` 执行任意命令（需确认）；
- 邮件：读取 Outlook 阅读窗格（需 WebView2 accessibility）；
- 联网：关键词检索（360 为主，Serper/DuckDuckGo/Bing 回退）+ 相关性过滤 + `web_fetch` 读原文；
- 权限：只读 / 标准 / 完全 / 自动审批（独立 0.8B 安全模型）；
- Work 模式：计划 → 执行 → 观察 → 验证；
- **Auto Computer Use (Beta)**：截图 + 可见虚拟鼠标点击 + 3 个 0.8B 并行手脚（勾选后模型自主判断，未勾选不启用）；
- **集群模式稳健降级**：0.8B 手脚输出为空/超长截断时先重试，仍不完整则由 4B 补位该分片；TRACE 显示「集群降级」，不再让整个任务以“swarm 没有返回完整结果”失败；
- **本机感知与工具链**：`system_info`、任意应用/系统位置启动、Coding Toolchain V1（检索/精确编辑/构建测试/检查点/网页验收/MCP 客户端）；
- **界面语言**：设置里可切换 简体中文 / English；
- **首次启动 + 环境诊断**：首次打开自动检查（`GET /api/doctor`），顶栏「诊断」可随时复查；列出 Node、llama.cpp、4B/0.8B/v3 模型、Python 依赖、本机服务、GPU、Basalt/Ollama 状态与路径，缺失项给出可复制的修复命令，并支持整文件 SHA-256 校验；
- **可选工作区**：设置 → 工作区 可输入路径或「浏览…」选择文件夹；立即生效并持久化（`<仓库>\tmp\workspace.json`，下次启动沿用）。文件、Office、白名单 PowerShell、`run_command` 默认目录与 Coding 工具链统一跟随新工作区；
- 后台任务、工业风 TRACE、SQLite 经验库。

## 快速开始

要求：Windows 10/11、Node.js 22+（推荐 24）、llama.cpp b12722。**模型文件不随仓库分发**（GitHub 单文件 100MB / Release 单附件 2GiB 限制；原因与全部下载方式见 [docs/MODELS.md](docs/MODELS.md)）。

**一键安装（推荐）**：在仓库根目录双击 `boethos-setup.cmd`，或运行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
```

脚本会按当前分支和 GPU 自动选择重载后端（`basalt` 分支 + Blackwell → Basalt；其他 → Ollama），并依次下载/配置：

- llama.cpp b12722（CUDA 13.5 Windows 版）；
- Qwen3.5-4B、0.8B 基础模型与 **boethos v3** 微调模型（约 5.6GB；v3 分卷下载、合并并校验 SHA-256）；
- Basalt 路线：v0.8.0 + Qwen4 STQ-2.500bpw-8GB（24.68GiB）+ `qwen4-stq8.json` + Python 环境；或
- Ollama 路线：0.40.22 + `qwen4:35b-a3b-q4_K_M`（约 34.7GB）+ `Start-Qwen4.cmd`；
- 写入模型/Basalt/Ollama 路径等用户环境变量（加 `-NoPersistEnv` 可关闭）。

需要 Node.js 22+ 和系统自带的 `curl.exe`。下载量：Basalt 路线约 30GB、Ollama 路线约 40GB，请预留磁盘；下载中断后重跑可续传。常用选项：`-Backend basalt|ollama`、`-SkipBasaltModel`、`-SkipQwen4`、`-SkipModels`、`-SkipLlamaCpp`、`-NoPersistEnv`、`-DryRun`。只想下载模型可用 `scripts\download-models.ps1`。

分步/手动说明见 [docs/MODELS.md](docs/MODELS.md) 和 [docs/BASALT.md](docs/BASALT.md)。也可以把 `boethos-services.ps1` 中的路径/环境变量（`BOETHOS_UPSTREAM`、`BOETHOS_HANDS_URL`、`BOETHOS_TUNED_UPSTREAM`、`BOETHOS_VL_URL`）改成你自己的 OpenAI 兼容端点。`tools/boethos_tools.py` 的 Office 读取与网页搜索需要 Python 3 + `requests beautifulsoup4 lxml openpyxl python-docx python-pptx`（一键脚本不安装这些 Python 包）。

1. 启动本地模型（llama.cpp）：
   - 4B 主脑：`http://127.0.0.1:11711`
   - 0.8B 手脚：`http://127.0.0.1:11710`
2. 启动 boethos：
   ```powershell
   cd boethos
   node boethos-server.mjs
   ```
3. 打开界面：双击仓库根目录的 **`boethos.lnk`**（或 `boethos-ui.cmd`），或访问 `http://127.0.0.1:8787`。

**界面语言**：设置（右上角齿轮）→ 界面语言 → `简体中文` / `English`。切换后页面自动重新加载；只翻译界面控件/标签，不翻译对话正文、模型回复、工具参数/摘要。也可以用 `http://127.0.0.1:8787/?lang=en` 临时预览英文界面。

**关闭与退出**：通过 `boethos.lnk` / `boethos-ui.cmd` 启动时，关闭最后一个应用窗口后等待约 8 秒；若有后台任务正在执行或已到运行时间，则继续处理并在完成后再次检查。空闲后，boethos 的本地服务（4B / 0.8B / tuned 的 `llama-server`、`boethos-server`，以及本次启动的 Ollama）会自动停止并退出；刷新页面或切换界面语言不会触发退出。直接手动运行 `node boethos-server.mjs` 且不经过启动器打开界面时，服务保持常驻，需自行结束。

环境变量：

| 变量 | 默认值 |
|---|---|
| `BOETHOS_PORT` | `8787` |
| `BOETHOS_WORKSPACE` | 显式设置时优先于设置页；未设置时使用上次保存的工作区，首次为 `D:\AI` |
| `BOETHOS_WORKSPACE_STATE` | 可选：工作区状态文件，默认 `<仓库>\tmp\workspace.json` |
| `BOETHOS_UPSTREAM` | `http://127.0.0.1:11711/v1/chat/completions` |
| `BOETHOS_HANDS_URL` | `http://127.0.0.1:11710/v1/chat/completions` |
| `BOETHOS_THINKING` | 关（设 `1` 开启） |

**工作区与权限**：右上角设置（齿轮）→ **工作区**。可以直接输入绝对路径，或点 **浏览…** 打开 Windows 文件夹选择框；没有任务正在执行时，点 **应用** 后立即生效并保存（`<仓库>\tmp\workspace.json`），下次启动沿用；**恢复默认** 回到 `D:\AI`。`GET /api/workspace`、`POST /api/workspace`（`{path}`）和 `POST /api/workspace/pick` 是同一功能的 API。

- 工作区决定 `read_file` / `write_file` / `move_file` / `copy_file` / `office_read` / `open_folder`、白名单 PowerShell 路径守卫、`run_command` 默认 cwd、Coding 工具包的项目根（当仓库不在工作区时默认项目根=工作区）以及网页截图输出目录的边界；**不存在“只读 D:\AI”的限制**，切换后旧工作区立即被拒绝。
- 不能选择磁盘根（`C:\`、`D:\`）、Windows/Program Files 等系统目录，也不能选择 `.secrets` 目录或其内部；工作区内的 `.secrets` 仍永久禁访。
- 系统级动作（打开应用、键鼠、Outlook/邮件、网页搜索）不受工作区限制。
- 显式设置 `BOETHOS_WORKSPACE` 环境变量时优先于设置页保存的值（适合脚本/测试）；普通启动不设置它即可使用设置页保存的工作区。

## 0.1.2–0.1.3：本地附件、可信表格、确认与后台任务

- **添加附件**：聊天框选择 UTF-8 文本、Markdown、CSV、JSON、常见源码、DOCX / XLSX / PPTX 或 PNG / JPEG / WebP。仅支持从本机打开的同源 `/api/chat` 和本机模型。Office 需要 PATH 中有 Python 3，使用标准库在内存中提取正文；图片需要 `BOETHOS_VL_URL` 指向可用的本机视觉服务（默认端口 11716），回答依据图片转录与描述，不是原图直接输入主脑。解析失败会说明原因，不会只拿文件名作答。
- **可信 Excel 计算**：上传单个 `.xlsx` 后，若问题能完整解释为“单张明细表 + 等值条件 + 数值列合计/记录计数”（例如「只用“实收”表，品名=蓝盒且状态=合格的数量合计是多少？仅输出合计的整数」），由 `sheet-math.mjs` 直接按工作簿明细精确计算并交付结果，**不调用模型猜数字**；十进制定点求和不丢精度。必须明确指定表名/列名，条件只能是与/且连接的等值；公式缓存值、带格式文本、缺数、截断附件、合计行、重复表头、歧义筛选都会被明确拒绝为“无法精确计算”，不会给出部分结果。仅适用于单个工作簿的简单合计/计数，其他分析、多表或语义问题仍交给模型；不执行宏，也不重算公式。
- 每轮最多 8 件，单件 4 MiB、合计 8 MiB；最多提取 6000 字符（含文件名等），TRACE 标出各文件读取量及截断。Office 不会执行宏或重算公式，不保留原始版式。仅本轮作为分析资料，不调用操作工具、联网搜索或顾问。原始文件和提取原文不写入聊天历史，文件名及模型回答仍会保存；追问需要原文时请重新添加。API 使用顶层 `attachments: [{name, data}]`（`data` 为纯 Base64，不带 Data URL 前缀）。
- **确认与显示**：所有前台模型共用同一个确认框；关掉流式输出后，正文一次显示，TRACE 和确认框仍实时可用。更改 `BOETHOS_PORT` 后，启动器和界面使用相同端口；设置页的 API 端点留空即可。
- **工作区**：执行中的任务会暂时禁止切换工作区。排队任务记录提交时的目录，执行时若不一致会进入 `BLOCKED`，在 JOBS 查看结果，切回原目录后点「重试」。升级前未记录工作区的待执行任务需要重新提交。未来定时任务不会让服务一直驻留。
- **离线回归**：在仓库根运行 `npm test`。服务测试使用临时目录、独立数据库和本机模拟模型，不会恢复你的任务。与需要真实模型的 `npm run eval` 不同。

## 4B 主脑和可选附脑

桌面入口为 `boethos.lnk`（根目录）或 `boethos-ui.cmd`。本机助手默认选 **自动**，也可以在输入框下方固定档位。`Work` 和权限单独设置，模型选择不会提升权限。

| 档位 | 任务与实现 |
|---|---|
| 日常 | 4B Base 回答；原有 Work 由 v3 选择工具，最终回答保持 Base。 |
| 集群 | 0.8B 分片提取、4B 合并。短输入分别提取与核对；长文本按段交给两个并行请求，按原顺序归并。限 10 万字符，摘要不替代原始数据。 |
| 重载 | 本机 Qwen4 直接生成代码、方案以及工作结果。**默认低显存：MoE 专家权重在系统内存，显存只放注意力/共享层与 KV**（实测 30 层约 1.7GB 显存 / ~36 t/s；旧模式约 15.8GB / ~43 t/s）。聊天只生成回答；打开 Work 可读文本、读 Office 和经确认写文本。不自动执行生成的代码或构建命令。 |

**重载低显存（默认）**：boethos 启动 Ollama 时会设置 `LLAMA_ARG_CPU_MOE=1`，把 MoE 专家权重留在系统内存；显存只放注意力/共享层和 KV。本机 RTX 5090 实测（32K 上下文、`num_gpu=30`）：**显存约 1.7GB、生成约 36 t/s**；旧的全层显存模式约 **15.8GB、43 t/s**。这解决的是小显存，不是小内存：`qwen4:35b-a3b-q4_K_M` 实际为 **56.4B 总参**（`ollama show`），Q4_K_M 权重 33.6GB + 0.84GB projector，建议系统内存 ~40GB 起；16GB 内存会依赖页面文件，速度会明显下降。若在你的终端手动启动 Ollama（不由 boethos 拉起），请先执行 `set LLAMA_ARG_CPU_MOE=1` 再 `ollama serve`；想要旧的高速大显存模式可设 `BOETHOS_QWEN4_CPU_MOE=0`。

**Basalt 重载（可选，面向小显存 RTX 50 系）**：本分支检测到本地 Basalt + Qwen4 STQ 8GB 包时会自动优先使用（`BOETHOS_QWEN4_BACKEND=auto`），否则回退 Ollama 低显存。Basalt v0.8.0 + STQ-2.500bpw-8GB 实测：冷启动约 **37s**（Ollama 低显存约 101s），首答约 **429 t/s**（引擎内部 decode，32K 上下文）；RTX 5090 上全部专家进显存（cuda0 12.0GiB），8GB 卡按文档专家溢出到内存。需要 Blackwell GPU、CUDA 13 和单独下载 24.68GiB 模型包；安装、配置与限制见 [docs/BASALT.md](docs/BASALT.md)。

**如何试用**

1. 在自动档发送“写一个 JavaScript 函数 twiceK9，把数字翻倍”。随后问“现在几点”，再发“继续刚才的任务，保持函数名，改为三倍”。在同一聊天中用 `brain` 标记保留专业轮次，换任务建议新建聊天。TRACE 显示实际路径及原因。自动选择是本地规则，不是对任意指令的语义保证。
2. 集群支持三个精确输入格式：首行写 `求和`、`统计非空行数` 或 `合并去重`，之后每行一项。前者每行只放一个十进制数字；去重以去掉前后空白的非空行首次出现顺序为准。这三种由程序直接计算，不调用模型。其他整合任务是语义摘要；本版不是自动扫描完整 Excel、文件夹或邮件库的批处理器。
3. 点 **后台** 把输入框中的独立文本提交到 SQLite 队列（不附加聊天历史或附件）。在 **JOBS** 查看两类后台任务、交付正文、Qwen4 状态、剩余显存和取消按钮。SQLite 队列仍顺序运行，前台可继续问 4B。程序不会为后台重载任务批准写入；需要修改文件时在前台开启 Work，提供明确路径并确认写入。只读、标准权限不允许专业附脑写文件；现有文件须先完整读入且内容未变化，超过 6000 字符拒绝覆盖。
4. `GET /api/brains` 查看设备与服务状态。灰色/未连接时先确认 `D:\AI\Start-Qwen4.cmd` 指向的独立 Ollama 服务可用、模型存在。缺少显存、槽位忙、接口离线都会明确提示，不会偷偷转云端。启动器只尝试启动本机守护进程，不会自动下载模型。手动启动 Node 时需自行准备各服务。

调用 `/api/chat`、`/api/jobs`、`/api/tasks` 使用 `options.brain: "auto" | "normal" | "swarm" | "deep"`。前端保留 assistant 消息的 `brain` 字段以便重载追问；用 API 时也请回传 TRACE 中的 `brain`。`options.agent:false` 禁用 Agent 工具。附脑默认不走自动联网预检，现有日常联网功能需显式开启。下列环境变量在服务启动时生效：

| 变量 | 默认值与说明 |
|---|---|
| `BOETHOS_TUNED_UPSTREAM` | `http://127.0.0.1:11714/v1/chat/completions` |
| `BOETHOS_QWEN4_ENABLED` | `1`；设 `0` 停用专业附脑，自动档相关请求转回 4B |
| `BOETHOS_QWEN4_PORT` / `BOETHOS_QWEN4_MODEL` | `11434` / `qwen4:35b-a3b-q4_K_M`；仅回环地址 |
| `BOETHOS_QWEN4_GPU_LAYERS` | `30`（41 层中放显存的注意力/共享层数）；其余层与全部 MoE 专家留在系统内存；32K 上下文、单并发 |
| `BOETHOS_QWEN4_CPU_MOE` | `1`（默认，低显存：专家权重在 CPU 内存）；设 `0` 关闭卸载，恢复全层显存模式（大显存更快） |
| `LLAMA_ARG_CPU_MOE` | `boethos-services.ps1` 启动 Ollama 时设为 `1`（Ollama runner 继承）；手动启动 Ollama 时也需自行设置；可用 `LLAMA_ARG_N_CPU_MOE=N` 做部分层卸载 |
| `BOETHOS_QWEN4_START` | 可选：自定义 `Start-Qwen4.cmd` 路径；默认在仓库根、`D:\AI`、`D:\AI\organized\other` 查找 |
| `BOETHOS_QWEN4_LOAD_MB` / `BOETHOS_GPU_RESERVE_MB` | 低显存默认：加载估算 `900 + 45×layers` MiB（30 层=2250 MiB，实测约 1.7GB），预留 `1024` MiB；`BOETHOS_QWEN4_CPU_MOE=0` 时恢复旧估算（30 层 16700 MiB、预留 4096 MiB）。可覆盖；属于准入估计而非强制显存上限 |
| `BOETHOS_QWEN4_IDLE_MIN` | `5`，Ollama keep_alive；v3 由本机 llama.cpp 启动参数在 20 秒空闲后休眠 |
| `BOETHOS_QWEN4_BACKEND` | `auto`（默认）：检测到 Basalt 就优先使用，否则回退 Ollama；`basalt` 强制 Basalt；`ollama` 只用 Ollama |
| `BOETHOS_BASALT_URL` / `BOETHOS_BASALT_MODEL` | `http://127.0.0.1:8091`（根地址，不带 `/v1`）/ `qwen4`（须匹配 Basalt 配置的 `alias`） |
| `BOETHOS_BASALT_EXE` / `BOETHOS_BASALT_CONFIG` / `BOETHOS_BASALT_HOME` | 可选：Basalt 可执行文件、配置文件、缓存 HOME 路径；默认值见 [docs/BASALT.md](docs/BASALT.md) |
| `BOETHOS_ROUTING` | 设 `0` 强制 Base 对照，不走 v3/集群/重载 |

无需模型的测试：`node --test eval/brains.test.mjs eval/auxiliary.test.mjs`（文件写入覆盖用例针对 Windows）。

## Coding Toolchain V1（2026-12-16）

35B 专业附脑在 Work 模式下通过 **`tool-registry.mjs`** 装配统一工具链（工具注册中心 + 工具包 + 权限元数据）；完整说明见 [docs/TOOLCHAIN.md](docs/TOOLCHAIN.md)：

- **工具包**：`coding`（默认：代码检索/符号/精确编辑/Git/检查点/构建测试）、`web`（网页预览、截图、控制台、布局、交互、视觉验收，目标含网页/浏览器/截图等自动加载）、`mcp`（动态 `mcp__<server>__<tool>`）、`blender`/`unreal`/`unity`（MCP 配置 `packs` 标记）；显式用 `options.toolPack` 或环境变量 `BOETHOS_TOOLPACK`；`GET /api/toolpacks` 查看。
- **项目根**：`options.projectRoot` / `options.project` → 目标里的绝对目录 → `BOETHOS_PROJECT_ROOT` → 仓库根（仅当它在当前工作区内）→ 当前工作区；最终必须在工作区内。
- **新工具模块**：`code-analysis.mjs`（11 个检索/符号/依赖/摘要工具）、`coding-tools.mjs` 扩展（edit_file / multi_edit / insert_lines / replace_range / apply_patch_text / format_code）、`build-tools.mjs`（detect_project / run_build_managed / run_tests_managed / run_lint / run_typecheck / parse_errors / read_build_log / get_process_status / cancel_build）、`checkpoint-tools.mjs`（checkpoint_list/compare/diff、git_show）、`web-tools.mjs`（7 个网页验收工具）、`mcp-client.mjs`（stdio MCP 总线，配置 `mcp-servers.json`，示例 `mcp-servers.example.json`）、`system-tools.mjs`（35B 任意 `powershell`/`cmd` 命令 + `open_folder`，执行前确认）。日常 4B 侧新增 `run_command`（任意 PowerShell/CMD，强制确认）与 `open_folder`。
- **配置**：项目根可放 `boethos.build.json`（build/test/lint/typecheck 命令，字符串或 argv 数组；程序名白名单）；`BOETHOS_CODING_MAX_STEPS` 默认 24；后台任务仍无确认人，写/执行工具会如实拒绝。
- **测试**：`node --test eval/toolchain.test.mjs eval/code-analysis.test.mjs eval/coding.test.mjs eval/build-tools.test.mjs eval/checkpoint-tools.test.mjs eval/mcp-client.test.mjs eval/web-tools.test.mjs eval/system-tools.test.mjs`（`eval/toolchain.test.mjs` 用 stub decide 驱动真实 runAgent coding 流程，不依赖 35B）。

## 联网搜索 v2 + 本机感知（2026-12-16）

- **关键词检索**：`web-query.mjs` 自动把整句问题提炼成搜索关键词（去对话词/疑问词/时间词，保留型号/技术符号），生成 1–2 个查询；支持 `C++`、引号短语等。
- **更可靠的引擎**：`tools/boethos_tools.py` 新增 360 搜索解析（标题/摘要/真实 URL，`--engine auto|serper|360|ddg|bing`）；recent 模式走新闻 RSS；丢弃 360 图片/AI/文库/短视频卡片等自家聚合页。
- **相关性过滤**：按关键词覆盖度、标题匹配、权威域名加分、广告/SEO 减分排序；URL 去重、同域最多 3 条；不相关结果不进入最终提示词；无结果时明确"未找到可靠来源"而非硬用无关结果。
- **`web_fetch` 工具**：抓取 http(s) 页面正文（去脚本/样式）核实摘要；最终回答要求引用只能来自检索结果 URL、禁止编造来源。
- **本机感知**：新增 `system_info` 工具（Windows/CPU/内存/GPU/磁盘/屏幕/用户目录/node、python 路径，缓存 60s），最终系统提示注入本机环境摘要；`press_key` 支持 Ctrl+C/V/A/Z、Alt+Tab 等组合键；新增 `scroll`（ACU 下滚动窗口）。
- 文档：[docs/WEB-SEARCH-AND-COMPUTER.md](docs/WEB-SEARCH-AND-COMPUTER.md)。测试：`node --test eval/web-query.test.mjs eval/web-search.test.mjs eval/machine-info.test.mjs eval/input-keys.test.mjs`。

## Auto Computer Use (Beta)（2026-12-16）

输入框工具栏新增 **Auto Computer Use `beta`** 复选框。勾选后 4B（以及非 coding 专业会话）知道它可以看屏幕并用鼠标/键盘控制电脑，会**自主判断**何时使用（只在必须操作图形界面、普通工具无法完成时）；每次点击会先截图、在桌面显示可见的虚拟鼠标（箭头+点击涟漪）、再真实点击并截点击后图，前后截图进入 TRACE（`shots/acu/`）。**不勾选时不会暴露或使用任何键鼠自动化工具**。`computer_plan` 调用 3 个 0.8B 手脚并行分析屏幕（定位/下一步/核对）；0.8B 服务已配置 `--parallel 3`。详见 [docs/AUTO-COMPUTER-USE.md](docs/AUTO-COMPUTER-USE.md)。

- 测试：`node --test eval/acu.test.mjs eval/hands.test.mjs eval/virtual-click.test.mjs`；后台任务强制关闭 ACU；限制：仅主屏、暂无急停/拖拽。

## 架构

```
ui/app.html         聊天界面 + TRACE / 权限 / 任务面板
boethos-server.mjs  SSE API、静态服务、任务接口
agent-core.mjs      计划、观察闭环、重试、权限、验证
agent-tools.mjs     工具实现（obs/文件/PS/CMD/邮件/音乐…）
agent-db.mjs        SQLite 经验库（apps / recipes / events）
agent-jobs.mjs      后台任务持久化
boethos-gui-action.ps1  Medium IL GUI 代理（前台/点击/输入）
music-player.ps1    WinRT 本地播放器
```

## 评测

```powershell
npm run eval
```

评测会通过 `/api/chat` 跑一组真实任务，输出通过率与失败原因到 `eval/results.json`。没有评测就没有进步。

## 路线图

- v0.1：3 个可复现场景（文件归档 / 周报 / 邮件分诊），通过率 ≥ 90%；
- v0.2：任务运行时（后台执行、断点恢复、预算）；
- v0.3：场景插件与社区配方。

## 已知限制

- UI 自动化依赖 Windows 完整性级别，部分 CEF 应用会忽略合成输入；
- 新版 Outlook 需开启 WebView2 accessibility 才能被 UIA 读取；
- 4B 推理能力有限，可靠性主要来自确定性流程和验证，而不是模型本身。

## 许可

MIT。开发日志见 [docs/DEVLOG.md](docs/DEVLOG.md)。

## P0：真实评测、任务运行时、视觉兜底（2026-12-15）

- **真实任务评测**：`eval/hard/` 共 11 条，带文件级后置条件、失败注入（缺失文件、文件被占用、权限拦截、只给方案不许移动）。结果：v3 11/11，base 10/11。
- **常驻任务运行时**：`agent-runtime.mjs` 用 SQLite 存 tasks 队列（queued/running/done/failed/cancelled），支持 `notBefore` 定时、重启恢复（running→queued 自动重跑）、取消/重试。API：`POST /api/tasks`、`GET /api/tasks`、`GET /api/tasks/:id`、`POST /api/tasks/:id/cancel|retry`。
- **执行层**：新增 `move_file` / `copy_file` / `organize_files`（通配符、自动建目录、拒绝覆盖、逐文件报错）；`vision_look`（Qwen3.5 VL + mmproj，默认端口 11716）看截图；`planOnly` 安全阀：用户说"只给方案/不要移动/不要执行"时禁止 write/input 工具。
- 评测命令：`node eval/hard/run.mjs --url http://127.0.0.1:8787`
## P1/P2（2026-12-15）

- **长期记忆**：`memories` 表 + 两字中文 bigram 检索；`记住：…` 走确定性 `remember`；agent 决策与最终回答 system 都会注入命中的记忆；同目标成功步骤存入 recipes，下次同目标自动提示。
- **格式约束**：工具选择改用 llama-server JSON Schema（`response_format: json_schema`，tool 枚举 + arg），硬保证合法 JSON 和合法工具名。
- **安全**：PowerShell 黑名单扩充（-EncodedCommand/Invoke-Command/下载/删除 API 等）；工具返回、网页检索、OCR、邮件内容在 system 中标为不可信；所有工具完成事件写 `events` 审计表。
- **路由/性能**：chat 模式用 base（11711），work 模式决策用 tuned（11714），最终回答统一用 base；`BOETHOS_ROUTING=0` 可关闭；health 返回 base/tuned/routing。
- **配置**：`boethos-config.mjs`（WORKSPACE / UPSTREAM / TUNED_UPSTREAM / HANDS_URL / VL_URL，全可用环境变量覆盖）；`agent-tools` 的 AI_ROOT 改为 `BOETHOS_WORKSPACE`。
- **消歧**：提示词区分 cmd（主机名/ipconfig/netstat/whoami/dir）与 powershell（Get-*/进程/端口/内存/磁盘/服务）。
- 验证：hard eval v3 **11/11**，base **9/11**；记忆"记住→召回"实测；审计 events 有工具记录。
- 未做：v4 重新训练、GitHub 远端发布、demo zip 未重建（仍是 P0 版）。