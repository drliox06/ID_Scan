@echo off
chcp 65001 > nul

net session >nul 2>&1
if errorlevel 1 (
    echo [!] Can chay voi quyen Administrator de cai goi Windows OCR Tieng Viet!
    echo Hay chuot phai vao file nay -^> chon "Run as administrator".
    pause
    exit /b 1
)

echo [1/2] Dang tim va cai dat goi Windows OCR Tieng Viet (vi-VN)...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$cap = Get-WindowsCapability -Online -Name 'Language.OCR~~~vi*' | Select-Object -First 1; " ^
  "if (-not $cap) { Write-Host 'Khong tim thay goi Language.OCR~~~vi* tren Windows Update.'; exit 1 }; " ^
  "Write-Host ('Tim thay: ' + $cap.Name + ' (Trang thai: ' + $cap.State + ')'); " ^
  "if ($cap.State -ne 'Installed') { Add-WindowsCapability -Online -Name $cap.Name }; " ^
  "Add-Type -AssemblyName System.Runtime.WindowsRuntime; " ^
  "[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime] | Out-Null; " ^
  "Write-Host '=== Danh sach ngon ngu Windows OCR hien co ==='; " ^
  "[Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | Select-Object LanguageTag, DisplayName | Format-Table -AutoSize"

if errorlevel 1 (
    echo.
    echo [!] Cai dat that bai (kiem tra ket noi Internet / Windows Update).
    echo Ban cung co the cai thu cong: Settings -^> Time ^& Language -^> Language -^> Add a language -^> Vietnamese.
) else (
    echo.
    echo [2/2] Hoan tat! Hay bam F5 tren trang https://localhost:567/ de su dung OCR Tieng Viet.
)
pause
