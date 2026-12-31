@echo off
chcp 65001 > nul

net session >nul 2>&1
if errorlevel 1 (
    echo [!] Can chay voi quyen Administrator de xoa rule Block va mo Windows Firewall!
    echo Hay chuot phai vao file nay -^> chon "Run as administrator".
    pause
    exit /b 1
)

echo [1/2] Dang xoa cac rule Block/cu cua cccd_service...
netsh advfirewall firewall delete rule name="cccd_service" >nul 2>&1
netsh advfirewall firewall delete rule name="cccd_server" >nul 2>&1
netsh advfirewall firewall delete rule name="CCCD HTTPS Server 567" >nul 2>&1
netsh advfirewall firewall delete rule name="CCCD_Service ID_Scan" >nul 2>&1

echo [2/2] Dang tao rule Allow sach cho D:\GPLX\ID_Scan\CCCD_Service.exe va cong TCP 567...
netsh advfirewall firewall add rule name="CCCD HTTPS Server 567" dir=in action=allow protocol=TCP localport=567 profile=any
netsh advfirewall firewall add rule name="CCCD_Service ID_Scan" dir=in action=allow program="D:\GPLX\ID_Scan\CCCD_Service.exe" profile=any

echo.
echo Hoan tat! Da xoa rule Block thanh cong.
echo Hay thu tai lai https://192.168.1.152:567/mobile tren dien thoai ngay bay gio!
pause
