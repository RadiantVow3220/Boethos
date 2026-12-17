# 模型下载与分发

boethos 仓库只包含代码；**模型权重不放在 Git 跟踪的文件里**。这不是遗漏，而是 GitHub 的限制：

- Git 普通仓库单个文件硬上限 **100 MB**；
- GitHub Release 单个附件上限 **2 GiB**；
- Git LFS 单文件约 2 GB，免费额度/流量也不适合几十 GB 的权重；
- 本项目需要的基础模型 + Qwen4 / Basalt 包合计超过 **60 GB**，其中 Qwen4 33.6GB、Basalt STQ 包 24.68GiB 属于第三方模型。

因此分发方式是：**仓库放代码、下载脚本和说明；权重放 GitHub Release（我们的 v3 微调模型）或上游官方仓库（第三方模型）**。

## 模型清单

| 用途 | 文件/标识 | 大小 | 来源 | 默认本地路径 |
|---|---|---|---|---|
| 4B 主脑 | `Qwen3.5-4B-Q4_K_M.gguf` | 约 2.55 GiB | [unsloth/Qwen3.5-4B-GGUF](https://huggingface.co/unsloth/Qwen3.5-4B-GGUF)（Apache-2.0） | `D:\AI\Models\qwen3.5-4b\Qwen3.5-4B-Q4_K_M.gguf` |
| 0.8B 手脚/安全 | `Qwen3.5-0.8B-Q4_K_M.gguf` | 约 508 MiB | [unsloth/Qwen3.5-0.8B-GGUF](https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF)（Apache-2.0） | `D:\AI\Models\qwen3.5-0.8b\Qwen3.5-0.8B-Q4_K_M.gguf` |
| **boethos v3**（Work/工具选择） | `out-boethos-v3-Q4_K_M.gguf` | 2.55 GiB | 本仓库 GitHub Release `v0.1.1-basalt.1` 的 `part1`/`part2` | `<仓库>\train\out-boethos-v3-Q4_K_M.gguf` |
| Qwen4 重载（Ollama，可选） | `qwen4:35b-a3b-q4_K_M` | 约 33.6 GB + 0.84 GB mmproj | Ollama 官方模型库（`ollama pull`） | Ollama 自己的模型目录（见下） |
| Qwen4 Basalt STQ-8GB（可选，Basalt 分支） | `Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt` | 24.68 GiB | [florian862-art/Qwen4-35B-A3B-STQ-Basalt](https://huggingface.co/florian862-art/Qwen4-35B-A3B-STQ-Basalt) | `D:\AI\tools\basalt-v0.8.0-windows-x64\models\`（见 [Basalt 文档](https://github.com/RadiantVow3220/Boethos/blob/basalt/docs/BASALT.md)） |
| 视觉（可选） | `mmproj-F16.gguf` | 641 MB（4B）/ 195 MB（0.8B） | 对应 unsloth HF 仓库 | 按 README 的 VL 路径 / `Start-Qwen3.5-Vision.cmd` |

SHA-256：

- Qwen3.5-4B-Q4_K_M.gguf：`00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4`
- Qwen3.5-0.8B-Q4_K_M.gguf：`bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517`
- out-boethos-v3-Q4_K_M.gguf：`065f861052857bd77c7ffb62e14ae334a5b7219f8c78ac35fcbb47f3ae6160db`
  - Release 分卷：`part1` = `60cf0d0ecefc169ab7c1817bed6b188610745721870fb5f08c23a9c21f387c52`，`part2` = `c0a2c8afb833f516fa2b1d850aacda46d027054d9fcc122c7da7feb290998fe7`

只有 **v3** 是本项目训练的权重（基座 Qwen3.5-4B，Apache-2.0；仓库代码 MIT，训练脚本/数据在 `train/`）。其余都是第三方权重，按其原始许可证分发。

## 全自动安装（推荐）

不想手动装运行时和模型时，在仓库根目录双击 `boethos-setup.cmd`，或执行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
```

它会完成下面全部步骤（已存在且校验通过的文件会跳过）：

1. **llama.cpp b12722** + CUDA 13.5 运行库 → `D:\AI\tools\llama.cpp\dist-b12722\`；
2. **Qwen3.5-4B / 0.8B + boethos v3** → 调用 `scripts\download-models.ps1`（下载、合并 v3 分卷、SHA-256 校验）；
3. **重载后端**（按分支/GPU 自动选择，也可用 `-Backend` 指定）：
   - **Basalt**（`basalt` 分支 + NVIDIA Blackwell，或已装好 Basalt）：Basalt v0.8.0、`uv sync` 的 Python 环境、CUDA 13 DLL、Qwen4 STQ-2.500bpw-8GB 模型包、`qwen4-stq8.json`，并运行 `basalt doctor`；
   - **Ollama**（其他情况/主分支/无 Blackwell）：Ollama 0.40.22、`Start-Qwen4.cmd`、启动服务、`ollama pull qwen4:35b-a3b-q4_K_M`；
4. 写入用户环境变量 `BOETHOS_LLAMA_EXE`、`BOETHOS_LLAMA_MODEL`、`BOETHOS_HANDS_MODEL`、`BOETHOS_TUNED_MODEL`，以及 `BOETHOS_BASALT_EXE` / `BOETHOS_BASALT_CONFIG` 或 `BOETHOS_QWEN4_START`；显式 `-Backend` 时还写 `BOETHOS_QWEN4_BACKEND`。

要求：Windows 10/11 x64、Node.js 22+、`curl.exe`、能访问 GitHub / Hugging Face / Ollama 模型库的网络。下载量约 30GB（Basalt）或 40GB（Ollama），耗时长；中断后重跑可续传（Ollama 模型走 Ollama 自身续传）。脚本**不安装** Node、llama 工具的 Python 依赖或 Windows 之外的运行时。

常用开关：

```powershell
# 强制某个重载后端（否则 auto）
powershell -File scripts\setup.ps1 -Backend basalt
powershell -File scripts\setup.ps1 -Backend ollama

# 只取消某个大模型下载
powershell -File scripts\setup.ps1 -SkipBasaltModel     # 只装 Basalt 运行时/配置
powershell -File scripts\setup.ps1 -SkipQwen4           # 只装 Ollama/建 Start-Qwen4，不拉 34.7GB
# 跳过 llama.cpp / 基础+v3 / 整个重载运行时
powershell -File scripts\setup.ps1 -SkipLlamaCpp -SkipModels -SkipOllama
# 不改用户环境变量 / 只预览
powershell -File scripts\setup.ps1 -NoPersistEnv
powershell -File scripts\setup.ps1 -DryRun
```

> 注意：Ollama 路线需要启动 Ollama 服务；脚本生成的 `D:\AI\Start-Qwen4.cmd` 已设置 `OLLAMA_MODELS=D:\AI\Models\Qwen4-local\weights`、`OLLAMA_HOST=127.0.0.1:11434`、`LLAMA_ARG_CPU_MOE=1`。Basalt 路线不依赖 Ollama。

## 一键下载（仅模型）

在仓库根目录执行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\download-models.ps1
```

脚本会：

1. 从 Hugging Face 下载 Qwen3.5-4B / 0.8B 的 Q4_K_M（已存在且 SHA-256 一致则跳过）；
2. 从 GitHub Release `v0.1.1-basalt.1` 下载 v3 的 `part1`、`part2`，按顺序合并为 `train\out-boethos-v3-Q4_K_M.gguf` 并校验 SHA-256。

常用参数：

```powershell
# 只下基础模型 / 只下 v3
powershell -File scripts\download-models.ps1 -SkipTuned
powershell -File scripts\download-models.ps1 -SkipBase

# 改模型根目录（默认 D:\AI\Models）；服务默认路径也随之改，见 README / boethos-services.ps1
powershell -File scripts\download-models.ps1 -ModelsRoot E:\Models

# 指定 v3 输出路径（默认 <仓库>\train\out-boethos-v3-Q4_K_M.gguf）
powershell -File scripts\download-models.ps1 -TunedPath D:\AI\boethos\train\out-boethos-v3-Q4_K_M.gguf
```

需要 `curl.exe`（Windows 10/11 自带）。脚本只下载，不会启动 Ollama / Basalt，也不会把模型放进 Git。

## 手动下载

基础模型：

```powershell
curl.exe -L --fail -o D:\AI\Models\qwen3.5-4b\Qwen3.5-4B-Q4_K_M.gguf `
  https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf
curl.exe -L --fail -o D:\AI\Models\qwen3.5-0.8b\Qwen3.5-0.8B-Q4_K_M.gguf `
  https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/main/Qwen3.5-0.8B-Q4_K_M.gguf
```

v3（ GitHub 附件限制，必须分卷）：

- 下载页面：<https://github.com/RadiantVow3220/Boethos/releases/tag/v0.1.1-basalt.1>
- 下载 `boethos-v3-Q4_K_M.gguf.part1` 和 `.part2`；
- 用 `cmd` 合并：`copy /b part1+part2 out-boethos-v3-Q4_K_M.gguf`，再校验上面的完整 SHA-256。
- 用脚本下载最省事，脚本会自动合并和校验。

v3 是 **4B 模型**，与重载后端选择无关：`main` 和 `basalt` 分支都可以用同一个 v3 文件。它不在普通 git 历史中，但作为 Release 附件公开可下载。

## Qwen4 重载（Ollama，可选）

Basalt 分支用户通常不需要这一步（Basalt 会接管重载）；`main` / Ollama 回退需要：

1. 安装 Ollama 0.40.22 或兼容版本（仓库不附带）。
2. 与 `Start-Qwen4.cmd` 一致地设置独立模型目录，并拉取模型：

```powershell
$env:USERPROFILE = 'D:\AI\Models\Qwen4-local'
$env:HOME = $env:USERPROFILE
$env:OLLAMA_MODELS = 'D:\AI\Models\Qwen4-local\weights'
$env:OLLAMA_HOST = '127.0.0.1:11434'
# 启动 Ollama 服务（按自己的 ollama.exe 路径）
ollama serve
# 另一个终端、同一组环境变量下：
ollama pull qwen4:35b-a3b-q4_K_M
```

`qwen4:35b-a3b-q4_K_M` 是 Ollama 模型库里的模型（本机实测 `qwen4exp` 架构、56.4B 总参、Q4_K_M 权重 33.6GB + 0.84GB mmproj）。`boethos-services.ps1` 的默认 `Start-Qwen4.cmd` 搜索路径是仓库根、`D:\AI`、`D:\AI\organized\other`；自己放一份 `Start-Qwen4.cmd` 或设 `BOETHOS_QWEN4_START` 即可。低显存默认 `LLAMA_ARG_CPU_MOE=1`。

## Basalt STQ-8GB（可选，Basalt 分支）

Basalt 引擎和 24.68GiB 的 Qwen4 STQ 模型包太大，不在 GitHub。完整安装步骤见 **[docs/BASALT.md](https://github.com/RadiantVow3220/Boethos/blob/basalt/docs/BASALT.md)**：Basalt v0.8.0 Windows 发行包、`uv sync`、CUDA 13 DLL、`basalt doctor`、`hf download florian862-art/Qwen4-35B-A3B-STQ-Basalt`、`qwen4-stq8.json` 配置。`BOETHOS_QWEN4_BACKEND=auto` 会自动检测并优先使用。

## 还有什么是仓库不带的

- **llama.cpp**（默认 b12722，`D:\AI\tools\llama.cpp\dist-b12722\llama-server.exe`）——从 llama.cpp Releases 下载；
- **Ollama** 0.40.22——可选，用于 Qwen4 重载；
- **Basalt v0.8.0**——可选，仅 Basalt 分支；
- Python 工具依赖：`pip install requests beautifulsoup4 lxml openpyxl python-docx python-pptx`。

这些都是程序/运行时，不是模型权重；README 的「快速开始」列出默认路径，可用环境变量覆盖。

## 为什么“下载了不能用”的问题现在解决了

- 之前 v3 没有托管，别人 clone 仓库后 Work/工具选择会因缺 `train\out-boethos-v3-Q4_K_M.gguf` 而不可用或回退；
- 现在 v3 在 GitHub Release `v0.1.1-basalt.1` 中有两个可验证的分卷，`scripts\download-models.ps1` 会自动下载、合并、校验；
- 4B/0.8B 基础模型有固定 HF 链接和 SHA-256；
- Qwen4 / Basalt 包保留在其公开上游；`docs/BASALT.md` 给出完整步骤。

如果你希望 v3 也上 **Hugging Face**（单文件、无需分卷、更容易被 `hf download` 使用），维护者登录 HF 后可以镜像；目前没有登录，所以先以 GitHub Release 形式提供。
