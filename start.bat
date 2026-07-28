@echo off
chcp 65001 >nul
echo.
echo ========================================
echo   大麦演唱会余票监控
echo ========================================
echo.
cd /d "%~dp0"
"C:\Users\Administrator\.workbuddy\binaries\node\versions\22.22.2\node.exe" proxy.js
pause
