@echo off
chcp 65001 > nul
cd /d "%~dp0"

echo [1/3] Kiem tra chung chi HTTPS noi bo...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0ensure_cert.ps1"
if errorlevel 1 (
    echo Loi khi tao chung chi HTTPS!
    pause
    exit /b 1
)

echo [2/3] Kiem tra bien dich CCCD_Service.exe...
set CSC=C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
set NEED_BUILD=False
if not exist "%~dp0CCCD_Service.exe" set NEED_BUILD=True
if "%NEED_BUILD%"=="False" (
    for /f %%i in ('powershell -NoProfile -Command "(Get-Item '%~dp0server.cs').LastWriteTime -gt (Get-Item '%~dp0CCCD_Service.exe').LastWriteTime"') do set NEED_BUILD=%%i
)
set WINMD=/reference:System.Runtime.dll /reference:System.Runtime.WindowsRuntime.dll /reference:C:\Windows\System32\WinMetadata\Windows.Foundation.winmd /reference:C:\Windows\System32\WinMetadata\Windows.Storage.winmd /reference:C:\Windows\System32\WinMetadata\Windows.Graphics.winmd /reference:C:\Windows\System32\WinMetadata\Windows.Media.winmd /reference:C:\Windows\System32\WinMetadata\Windows.Globalization.winmd
if "%NEED_BUILD%"=="True" (
    "%CSC%" /nologo /optimize /target:winexe /define:TRAY_APP /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Data.dll /reference:System.Web.Extensions.dll %WINMD% /out:"%~dp0CCCD_Service.exe" "%~dp0server.cs"
    if errorlevel 1 (
        echo Loi bien dich CCCD_Service.exe!
        pause
        exit /b 1
    )
    "%CSC%" /nologo /optimize /reference:System.Data.dll /reference:System.Web.Extensions.dll %WINMD% /out:"%~dp0CCCD_Server.exe" "%~dp0server.cs"
)

echo [3/3] Khoi dong CCCD HTTPS Service cong 567 (duoi khay he thong)...
start "" "%~dp0CCCD_Service.exe" 567
timeout /t 1 /nobreak > nul
start "" https://localhost:567/
