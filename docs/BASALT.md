# Basalt 可选重载后端（面向小显存 RTX 50 系）

本分支 `basalt` 基于 **v0.1.1**（并带上 v0.1.1 之后的 Ollama 低显存回退修复），为 **NVIDIA Blackwell / RTX 50 系**用户增加一个**可选**的 Basalt 重载后端：

- **Basalt v0.8.0**（MIT）作为「重载 · Qwen4」的推理引擎；
- **Qwen4-35B-A3B STQ-2.500bpw-8GB** 模型包（Apache-2.0，24.68 GiB，面向 8GB 显存档）；
- 普通显卡（非 Blackwell）继续走 Ollama 低显存模式，或强制回退 Ollama。

Basalt 引擎、Qwen4 模型包、基础模型（Qwen3.5-4B/0.8B）和 boethos v3 微调模型都不随 git 仓库分发；基础模型与 v3 的下载脚本/SHA-256 见 [MODELS.md](MODELS.md)，Basalt 与 Qwen4 STQ 模型包的安装在下方。

## 为什么

实测（RTX 5090 / 32GB 显存 / 125.7GB 内存，同一 prompt、32K 上下文、48 输出 token、关闭思考）：

| 指标 | Ollama 低显存（Q4_K_M） | Basalt STQ-2.500bpw-8GB |
|---|---:|---:|
| spawn → 首份完整回答 | 约 101 s | **约 37.1–37.4 s** |
| 冷启动首答生成 | 5.6 t/s | 引擎内部约 429 t/s（整请求约 0.53–0.56 s） |
| 模型占用显存 | 1.70 GB（`size_vram`） | cuda0 = 12.0 GiB（5090 上全部专家进显存） |
| 整卡显存增量 | +2.77 GiB | +13.05 GiB |
| 模型文件 | 36.84 GB 加载大小（Q4_K_M） | 24.68 GiB |

- 在 **RTX 5090** 上 STQ 8GB 包的专家全部装进显存，所以显存占用比 Ollama 低显存模式高，但换来了约 2.7 倍冷启动速度和数量级更高的 decode 速度。
- 在 **8GB 显存**（如 RTX 5060 / 8GB 笔记本）上，按 Basalt/STQ 模型卡说明：放不下的专家会溢出到系统内存；`--drafter mtp` + `--ple-io direct` 下进程 RAM 约 **11.5–13.6 GiB**（32GB 内存可跑；不需要把 10.73 GiB 的 n-gram 表锁进内存）。**本机没有 8GB 卡，8GB 档未实测**。
- 质量：STQ-2.500bpw 的模型卡标称 BF16 Top-1 **88.78%**（官方 NVFP4 为 93.71%）。这是拿质量换体积/显存。若你用的是 24–32GB 显卡，并可接受 32GiB 下载，官方 `Qwen4-35B-A3B-NVFP4.basalt` 更合适。
- Basalt 要求 **Blackwell（compute capability 12.0/12.1）**、R580+ 驱动、CUDA 13（cuBLAS）；**非 Blackwell 显卡用不了 Basalt**。

## 工作原理

- `BOETHOS_QWEN4_BACKEND=auto`（默认）：启动器检测到本地 Basalt 可用时自动启动并优先使用；否则回退 Ollama（低显存）。`/api/brains` 的 `deep.backend` 会显示 `basalt` / `ollama`，界面显示「Qwen4 · Basalt」。
- `BOETHOS_QWEN4_BACKEND=basalt`：强制 Basalt；不可用时重载会明确报错，不回退 Ollama。
- `BOETHOS_QWEN4_BACKEND=ollama`：只用 Ollama。
- `boethos-services.ps1` 启动 Basalt 时使用 **`--lazy`**：API 先起来（boethos 界面很快可用），第一次重载请求触发模型加载。
- `model-specialist.mjs` 的 Basalt 适配：OpenAI 兼容 `/v1/chat/completions`；SSE 流式只取 `delta.content`（忽略 `reasoning_content`）；工具决策用 `response_format: {type:"json_schema", ...}`；`think=true` 映射为 `reasoning_effort: high`，否则 `none`。
- Basalt 的缓存默认写入 `~/.cache/basalt`（Windows 上是 `%USERPROFILE%\.cache\basalt`）。本分支启动 Basalt 子进程时会把它的 `USERPROFILE/HOME` 指向 `BOETHOS_BASALT_HOME`（默认 `<仓库>\tmp\basalt-home`），避免沙箱/权限问题。
- 生命周期：通过 `boethos.lnk` / `boethos-ui.cmd` 启动时，**本次新启动**的 Basalt（默认端口 8091）会写入生命周期状态，关窗后一起停止；你自己事先启动的 Basalt 不会被关窗杀掉。

## 安装 Basalt 和模型

**最快方式**：在仓库根目录双击 `boethos-setup.cmd`，或运行 `powershell -ExecutionPolicy Bypass -File scripts\setup.ps1`。在 `basalt` 分支 + Blackwell GPU 上，它会自动下载 llama.cpp、基础模型、v3、Basalt v0.8.0 和 Qwen4 STQ-8GB，创建 `qwen4-stq8.json`、Python 环境与 CUDA DLL 配置，并写入用户环境变量；检测到非 Blackwell 或主分支时会改为安装 Ollama 路线。可用 `-Backend basalt` 强制；详见 [MODELS.md](MODELS.md)。下面的手动步骤用于排查或自定义路径。

以下路径是默认值，均可用环境变量覆盖（见下表）。

1. 下载 [Basalt v0.8.0 Windows x64](https://github.com/jesdga95/basalt/releases/tag/v0.8.0)（`basalt-v0.8.0-windows-x64.zip`），解压到例如：
   `D:\AI\tools\basalt-v0.8.0-windows-x64\basalt-v0.8.0-windows-x64\`
2. 在解压目录执行 `uv sync`（需要 [uv](https://docs.astral.sh/uv/)；会自动准备 Python 3.12+ 环境）。
3. 把 CUDA 13 的 `cublas64_13.dll`、`cublasLt64_13.dll`（以及 `cudart64_13.dll`）放到 `bin\` 旁边（也可以放到 PATH；本机从 Ollama 的 `lib\ollama\cuda_v13\` 复制）。
4. 验证：`.\bin\basalt.exe doctor` 应显示 GPU、cuBLAS、RAM、Python 都正常。
5. 下载 STQ 8GB 模型包：
   ```
   uv tool run --from huggingface-hub hf download florian862-art/Qwen4-35B-A3B-STQ-Basalt `
     --include "Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt" `
     --local-dir D:\AI\tools\basalt-v0.8.0-windows-x64\models
   ```
   SHA-256 应为 `7479a2b8cad09a63312976c144fd13777f98747ab4bb749369c2ee0bf977c5c9`（24.68 GiB）。
6. 把下面的配置保存为 `D:\AI\tools\basalt-v0.8.0-windows-x64\qwen4-stq8.json`（模型路径相对配置文件所在目录；如用官方 NVFP4 包可替换 `model` 并在配置中调大显存/上下文）：

```json
{
  "version": 2,
  "models": [{
    "model": "models/Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt",
    "alias": "qwen4",
    "gpu": "0",
    "max-context": 32768,
    "kv": "nvfp4",
    "drafter": "mtp",
    "ple-io": "direct",
    "vision": "dynamic"
  }],
  "engine": { "vram-reserve-mib": 1024 },
  "server": { "host": "127.0.0.1", "port": 8091 }
}
```

配置项说明（完整见 Basalt 自带 `docs\configuration\index.md`）：`max-context=32768` 与 boethos 的 Ollama 路径一致；`kv=nvfp4` 省 KV 显存；`drafter=mtp` 是 STQ 8GB 档推荐（DFlash 2 更快但多占约 0.5GiB 显存）；`ple-io=direct` 让 PLE n-gram 表按需从 SSD 读，省主机内存；`vision=dynamic` 支持图片但按需占用专家缓存。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `BOETHOS_QWEN4_BACKEND` | `auto` | `auto` / `basalt` / `ollama` |
| `BOETHOS_BASALT_URL` | `http://127.0.0.1:8091` | Basalt 服务根地址（不要带 `/v1`） |
| `BOETHOS_BASALT_MODEL` | `qwen4` | 请求里的模型名，应匹配配置中的 `alias` |
| `BOETHOS_BASALT_EXE` | `D:\AI\tools\basalt-v0.8.0-windows-x64\basalt-v0.8.0-windows-x64\bin\basalt.exe` | Basalt 可执行文件 |
| `BOETHOS_BASALT_CONFIG` | `D:\AI\tools\basalt-v0.8.0-windows-x64\qwen4-stq8.json` | Basalt 配置 |
| `BOETHOS_BASALT_HOME` | `<仓库>\tmp\basalt-home` | 启动 Basalt 时设置的 USERPROFILE/HOME（缓存目录） |

如果手动启动 Basalt 而不让 boethos 拉起，需要自行设置可写 HOME，然后：

```powershell
$env:USERPROFILE = 'D:\AI\boethos\tmp\basalt-home'
$env:HOME = $env:USERPROFILE
cd D:\AI\tools\basalt-v0.8.0-windows-x64\basalt-v0.8.0-windows-x64
.\bin\basalt.exe serve --config D:\AI\tools\basalt-v0.8.0-windows-x64\qwen4-stq8.json --lazy
```

若不设置 `BOETHOS_QWEN4_BACKEND`，手动运行 `node boethos-server.mjs` 时会在 `auto` 模式下探测 Basalt；若 Basalt 未运行则回退 Ollama。

## 验证 / 查看

- `GET /api/brains`：`deep.backend` 为 `basalt` / `ollama`；`deep.state` 为 `loaded` / `loading` / `sleep` / `offline` 等；`deep.freeMiB` 来自 `nvidia-smi`。
- Basalt 健康检查：`GET http://127.0.0.1:8091/health`（`service: "basalt"`、`loaded`、`loading`）。
- 关闭 boethos 窗口后，本次启动的 Basalt（端口 8091）与 4B/0.8B/v3、boethos-server 一起在约 8 秒宽限期后停止；外部手动启动的 Basalt 不会被停止。

## 已知限制

- 只支持 NVIDIA Blackwell；其他显卡用 Ollama 低显存路线。
- Basalt 需单独安装，仓库不附带 Basalt 或模型权重。
- `think` 只有布尔语义，映射到 Basalt 的 `reasoning_effort` 只有 `none` / `high` 两档；boethos 的「低/中/高」思考档位在 Basalt 下不细分。
- 后端在进程启动时选择；不支持同一个聊天里热切换 Basalt/Ollama。
- STQ 2.500bpw 质量低于 Q4_K_M / NVFP4；选它主要是为了 8GB 显存档。8GB 显卡上的实际速度未在本机实测。
- 模型包文件 24.68 GiB；即使显存很小，系统内存/SSD 仍需容纳它（Basalt 文档称 32GB 内存可跑 STQ 8GB 档，`--ple-io direct`）。
