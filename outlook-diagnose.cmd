@echo off
rem 在普通窗口（非 DSH 沙箱）里运行：导出 Outlook 的 UIA 树，用来校准选择器。
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0boethos-outlook-ui.ps1" -Action diagnose -OutFile "%~dp0shots\outlook-diag.json" %*
echo.
echo wrote: %~dp0shots\outlook-diag.json
pause
