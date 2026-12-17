# 训练计划（对话 + 工具选择）

> **v3 权重下载**：已发布的 `out-boethos-v3-Q4_K_M.gguf`（2.55GiB）在 GitHub Release `v0.1.1-basalt.1`（因 GitHub 附件限制分成两个 <2GiB 分卷）；在仓库根目录运行 `scripts\download-models.ps1` 即可下载、合并并校验。详见 [docs/MODELS.md](../docs/MODELS.md)。训练脚本和数据仍在本目录。

目标：让 4B 在 boethos 场景里**不答非所问**、**选对工具**。不训练世界知识和复杂推理。

## 为什么先训这两个

- 对话：现在工具提示词太重，模型容易把"聊天"也当任务，答非所问；
- 选工具：工具 22 个，名字相近（open_app / foreground / music_play / click_text），4B 经常选错。

## 数据

| 文件 | 内容 | 当前 |
|---|---|---|
| `data/dialogues_seed.jsonl` | boethos 风格对话（简洁/诚实/不编造） | 12 条种子 |
| `data/tool_choice_seed.jsonl` | goal → `{tool,arg}`，含困难负例 | 59 条（自动生成） |

**这远远不够。** 目标 1000–2000 条：
1. 用 `build_tool_data.mjs` 扩充工具示例（每题 5–10 种说法）；
2. 用强模型（Kimi/云端）批量扩写，人工抽检；
3. 对话数据从真实会话里挖，只保留"回答正确且简洁"的样本。

## 训练

```powershell
cd D:\AI\boethos\train
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe build_tool_data.mjs
node eval_tool_choice.mjs --data data/tool_choice_seed.jsonl
.\.venv\Scripts\python.exe train_lora.py --model D:\AI\Models\qwen3.5-4b-hf-02e1cd0 --data data/tool_choice_seed.jsonl --data data/dialogues_seed.jsonl --out out-boethos-lora --epochs 2
```

5090 32GB 上 4B LoRA：约 1–3 小时（取决于数据量）。

## 导出与接入

1. 合并 LoRA：`python merge_lora.py --base ... --adapter out-boethos-lora --out out-merged`
2. 转 GGUF：llama.cpp `convert_hf_to_gguf.py` + `quantize`
3. 用新 GGUF 起一个 llama-server，对比 `eval_tool_choice.mjs` 与 `npm run eval`。

## 验收

- 工具选择准确率 ≥ 90%（held-out 200 条）；
- boethos eval 通过率不下降；
- 5 条"答非所问"回归用例全部通过。

## 诚实提醒

- 71 条种子直接训 = 背题，不是能力；
- 必须留 held-out，不能拿评测集训练；
- 训练解决不了 UI 自动化/权限问题。

## 首轮实测（2026-12-10）

- 环境：RTX 5090 32GB，torch 2.14+cu130（复用 D:\AI\cs-highlight\.venv-train），transformers 5.17，peft 0.22；
- 数据：53 条工具选择 + 12 条对话（train），6 条 held-out；
- LoRA r=32，2 epoch，18 step，57 秒，train_loss=0.953；
- 工具选择：**base 0/6 (0%) → LoRA 3/6 (50%)**；
- 失败：open_app→calculator、cmd→powershell、powershell→shell。

结论：管线通了，但 6 条验证集没有统计意义；要 1000–2000 条训练、200 条 held-out 才能谈能力。
## 第二轮（1000 条级，2026-12-10）

- Kimi 余额不足（HTTP 429），改用本地 Qwen3.5-35B-A3B 合成；
- 数据：662 条工具选择 + 361 条对话（train 921，val 66/36）；
- LoRA v1：2 epoch，232 step，10 分钟，train_loss=0.525；
- 工具选择：**base 6/66（9%）→ LoRA 63/66（95%）**；
- 对话：从冗长/夸大能力变为简洁、会要求确认；但合成数据带来“正在检索/正在尝试”这类无工具证据的表述，需要清洗后重训。

失败样例：music_play→music_stop（语义模糊）、powershell 嵌套 JSON 被评测解析截断、cmd→powershell。
## v2 与端到端 A/B（2026-12-10）

- 清洗对话：移除“正在/已/已经/请稍等”等无证据表述，390 条干净对话（含 125 条严格重生成）；
- 平衡 JSON 解析器已修（Python + JS），嵌套参数不再误判；
- LoRA v2：2 epoch，238 step，10.3 分钟，loss 0.539；
- 工具选择：base 6/66（9%）→ v2 **65/66（98%）**（GGUF Q4 服务端复测同为 65/66）；
- 导出：merge → f16 GGUF（8.41GB）→ Q4_K_M（2.55GB），11713 服务；
- 端到端（boethos 10 任务）：base **10/10**，v2 **7/10**。
  失败：capability（正则不认“文档”）、readme-read / weekly-draft（模型说“需要调用 read_file”而不真正调用工具）。
- 结论：工具选择 SFT 有效，但对话 SFT 让 agent 模式变得“先请示”，破坏了工具调用协议。v3 需要把训练样本放进**真实 agent 执行器上下文**（计划/历史/规则），并减少“请确认”式对话。
## v3：agent 上下文训练（2026-12-10）

- 数据重构：1192 条带“计划/历史/观察/规则”的 agent 执行器样本 + 388 条清洗对话；
- 训练：1 epoch，198 step，10.6 分钟，loss 0.475；
- agent 上下文工具选择：**63/66（95%）**（剩余全是 cmd→powershell 的语义模糊）；
- 端到端 10 任务：**10/10**（v2 为 7/10，base 10/10；修复了 readme 评测的歧义正则后）；
- 对话：不再编造天气，会要求城市；删除/播放会先确认；
- 产物：`out-boethos-v3-Q4_K_M.gguf`（2.55GB），11714 服务，boethos 8789。

注意：v3 只在 agent 上下文有效（简单 system prompt 仅 12/66），因为训练分布就是执行器提示词；boethos 的实际调用都走 agent 循环，所以这是有意取舍。

下一步：把 10 条饱和的 E2E 扩成 30 条真实场景，才能继续区分 v3 与 base。