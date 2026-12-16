@echo off
setlocal
set "LLAMA=D:\AI\tools\llama.cpp\dist-b12722\llama-cli.exe"
set "MODEL=%~dp0Qwen3.5-0.8B-Q4_K_M.gguf"
set "VISION=%~dp0mmproj-F16.gguf"
if not exist "%LLAMA%" (echo Missing llama-cli: %LLAMA% & pause & exit /b 1)
if not exist "%MODEL%" (echo Missing language model: %MODEL% & pause & exit /b 1)
if not exist "%VISION%" (echo Missing vision component: %VISION% & pause & exit /b 1)
"%LLAMA%" -m "%MODEL%" --mmproj "%VISION%" -ngl 99 -c 4096 --reasoning off --temp 0.1
pause
