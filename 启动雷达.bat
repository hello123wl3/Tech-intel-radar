@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 海外科技一手情报雷达 - 本地服务

echo ========================================================
echo   正在启动「海外科技一手情报雷达」...
echo   启动后将自动在浏览器打开 http://127.0.0.1:8765
echo   提示：使用期间请不要关闭本窗口，关闭窗口即停止服务。
echo ========================================================
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:8765"
python server.py

if errorlevel 1 (
    echo.
    echo [错误] 启动失败，请确认本机已安装 Python 3 并已加入环境变量 PATH。
    pause
)
