# playbook：周报（weekly-report）

## 什么时候用
- "出个周报""这周干了啥""汇总一下最近的产出"。

## 怎么跑

```powershell
python D:\AI\boethos\tools\weekly_report.py --days 7 --out D:\AI\Outputs\周报-20261206.docx
```

- `--out` 以 `.docx` 结尾就生成 Word；`.md` 结尾就生成 Markdown。
- `--days` 默认 7。

## 数据源
1. `D:\AI\Outputs` 最近 N 天的新文件（最多列 20 个）；
2. `D:\AI\logs\llm-usage.jsonl`：调用次数、估算花费、按任务分类；
3. `D:\AI\boethos\shots\boethos-*.jsonl`：boethos 运行次数与步数。

## boethos 的行为约定
1. 先跑脚本，用一句话报"几个产出、几次调用、多少钱"。
2. 把生成路径给出来；用户要改口径再说。
3. 不自作主张删旧周报。

## 实测（2026-12-06）
- 7 天：55 个产出文件、17 次 API 调用、¥1.34、16 次 boethos 运行；
- 同时生成 `.docx` 与 `.md`，Word 可正常打开。
