@echo off
chcp 65001 >nul
echo ============================================
echo  Hermes Agent - LAN Server Launcher
echo ============================================
echo.
echo  Access from phone: http://192.168.88.34:9119/
echo  Mobile chat:      http://192.168.88.34:9119/m
echo.
echo  Username: admin
echo  Password: hermes123
echo.
echo ============================================
echo.
cd /d "%~dp0"

:: Find your LAN IP with: ipconfig | findstr IPv4

.venv\Scripts\hermes.exe dashboard --host 0.0.0.0 --port 9119 --no-open

echo.
echo Server stopped.
pause
