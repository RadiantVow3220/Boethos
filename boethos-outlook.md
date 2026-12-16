# boethos × 新版 Outlook（UI 自动化收发）

## 现状
- 本机装的是**新版 Outlook**（`olk.exe`，WebView2，包名 `Microsoft.OutlookForWindows`）。
- 没有 `Outlook.Application` COM，所以读信/发信只能走 **UI 自动化**（UIA + 键鼠）。
- **必须在普通窗口（Medium IL）运行**：DSH 沙箱是 Low IL，UIA 看不到 WebView2 内部，键鼠注入也会被拒。

## 文件
| 文件 | 作用 |
|---|---|
| `boethos-outlook-ui.ps1` | `status` / `diagnose` / `read` / `compose` / `send` |
| `boethos-outlook.ps1` | 只唤起写信窗口（不发送） |
| `outlook-diagnose.cmd` | 双击跑 `diagnose`，导出 UIA 树 |

## 第一次：校准
在普通 PowerShell 窗口：

```powershell
powershell -File D:\AI\boethos\boethos-outlook-ui.ps1 -Action status
powershell -File D:\AI\boethos\boethos-outlook-ui.ps1 -Action diagnose -OutFile D:\AI\boethos\shots\outlook-diag.json
```

`status` 应能看到「收件箱 - 你的账户名 - Outlook」这类窗口。
`diagnose` 导出窗口树；如果 `send` 找不到「发送」按钮，就是靠它来改选择器。

## 让 boethos 发信（她会自己走工具链）

```powershell
cd D:\AI\boethos
.\boethos.cmd "从 your-account@outlook.com 发送邮件到 recipient@example.com，主题 <主题>，正文 <正文>" --allow-act
```

安全性：
1. 只有目标里出现"发送/发邮件"且地址与目标一致，护栏才放行；
2. 大脑把地址打错 1–2 个字符时，护栏会用**目标里的地址**纠正；
3. 脚本本身还要 `-AllowSend` + `-ConfirmText SEND` 两道闸；
4. 发送前会先打开写信窗口、尽量校验收件人/主题/正文，再点「发送」。

## 已知限制
- **发件人账户**：新版 Outlook 用默认发件账户。发送前请确认写信窗口的"发件人"是 `your-account@outlook.com`；如果默认不是，需要再加一步 UI 切换（下一步做）。
- 新版 Outlook 的 UIA 结构可能随版本变化；找不到按钮时先跑 `diagnose`。
- 发送是不可逆动作：脚本会汇报 `sendButton`、`invoked`、`composeClosed`，失败会明确报错，不会静默。

## 读信
```powershell
powershell -File D:\AI\boethos\boethos-outlook-ui.ps1 -Action read -OutFile D:\AI\boethos\shots\outlook-read.json
```
读当前阅读窗格的文字；WebView2 若未暴露 TextPattern，会返回空并说明原因。

## 不做的事
- 不自动发送用户没明确要求的邮件；
- 不往未知地址发信；
- 不在 DSH 沙箱里假装发送成功。
