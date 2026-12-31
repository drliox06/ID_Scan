param(
    [string]$CertDir = (Join-Path $PSScriptRoot "certs")
)

$ErrorActionPreference = "Stop"
if (-not (Test-Path $CertDir)) {
    New-Item -ItemType Directory -Path $CertDir -Force | Out-Null
}

function Get-LanIPv4 {
    for ($try = 0; $try -lt 6; $try++) {
        $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object {
                $_.IPAddress -notlike "127.*" -and
                $_.IPAddress -notlike "169.254.*" -and
                $_.AddressState -eq "Preferred"
            } |
            Sort-Object -Property InterfaceMetric

        $lan = $ips | Where-Object { $_.IPAddress -match "^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)" } | Select-Object -First 1
        if ($lan) { return $lan.IPAddress }
        $first = $ips | Select-Object -First 1
        if ($first) { return $first.IPAddress }
        Start-Sleep -Milliseconds 500
    }
    return "127.0.0.1"
}

$lanIp = Get-LanIPv4
$pfxPath = Join-Path $CertDir "server.pfx"
$cerPath = Join-Path $CertDir "server.cer"
$ipPath  = Join-Path $CertDir "ip.txt"

$needNew = $true
if ((Test-Path $pfxPath) -and (Test-Path $cerPath) -and (Test-Path $ipPath)) {
    $savedIp = (Get-Content $ipPath -Raw).Trim()
    if ($savedIp -eq $lanIp) {
        $needNew = $false
    }
}

if ($needNew) {
    Write-Host "Tao chung chi HTTPS cho IP: $lanIp ..."
    $sanExt = "2.5.29.17={text}DNS=localhost&IPAddress=127.0.0.1&IPAddress=$lanIp"
    $cert = New-SelfSignedCertificate `
        -Subject "CN=$lanIp" `
        -TextExtension @($sanExt) `
        -CertStoreLocation "Cert:\CurrentUser\My" `
        -NotAfter (Get-Date).AddYears(5) `
        -FriendlyName "CCCD_Local_HTTPS" `
        -KeyExportPolicy Exportable

    $pwd = ConvertTo-SecureString -String "cccd1234" -Force -AsPlainText
    Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $pwd | Out-Null
    Export-Certificate -Cert $cert -FilePath $cerPath | Out-Null
    Set-Content -Path $ipPath -Value $lanIp -Encoding ASCII
    Write-Host "Da tao chung chi HTTPS thanh cong: $pfxPath"
} else {
    Write-Host "Chung chi HTTPS da san sang cho IP: $lanIp"
}
