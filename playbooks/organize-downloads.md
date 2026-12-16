# playbook：整理文件夹（organize-downloads）

## 什么时候用
- "下载夹太乱了""帮我把这个文件夹按类型分一下""把桌面的文件归类"。
- 目标目录里的文件按扩展名归类到子文件夹：图片 / 文档 / 音频 / 视频 / 压缩包 / 代码 / 其他。

## 怎么跑

```powershell
# 先预览，不动文件
powershell -File D:\AI\boethos\playbooks\organize-downloads.ps1 -Path D:\AI\_downloads -DryRun

# 确认后执行
powershell -File D:\AI\boethos\playbooks\organize-downloads.ps1 -Path D:\AI\_downloads -Apply
```

## boethos 的行为约定
1. 默认 `-DryRun`，先报"多少文件、分几类、有没有重名"，不直接动。
2. 用户确认后再 `-Apply`；执行后报"移了几个，分到哪几类"。
3. 重名文件自动加 ` (1)` 后缀，不覆盖原件。
4. `~$*` 临时文件和 `.tmp` 跳过。

## 输出
- dry-run：`{ ok, mode:'dry-run', path, count, plan:[{file,category,dest}] }`
- apply：`{ ok, mode:'apply', path, moved, categories:[{name,count}] }`

## 边界
- 只处理一层（不递归），避免误伤子目录。
- 不删除任何文件；移动可逆。
- 路径必须在 `D:\AI` 下（boethos 的 ps_run 护栏）。
