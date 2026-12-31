param(
    [string]$CsvPath = "D:\Soft\tra-cuu-dvhc\data_dvhc.csv",
    [string]$OutPath = (Join-Path $PSScriptRoot "dvhc_map.json")
)

$ErrorActionPreference = "Stop"

function Normalize-Vi([string]$s) {
    if (-not $s) { return "" }
    $s = $s.Trim().ToLowerInvariant()
    $s = $s -replace 'đ', 'd'
    $norm = $s.Normalize([System.Text.NormalizationForm]::FormD)
    $sb = New-Object System.Text.StringBuilder
    foreach ($ch in $norm.ToCharArray()) {
        if ([System.Globalization.CharUnicodeInfo]::GetUnicodeCategory($ch) -ne [System.Globalization.UnicodeCategory]::NonSpacingMark) {
            [void]$sb.Append($ch)
        }
    }
    $res = $sb.ToString().Normalize([System.Text.NormalizationForm]::FormC)
    $res = $res -replace '[^a-z0-9\s]', ' '
    $res = ($res -replace '\s+', ' ').Trim()
    return $res
}

function Strip-Prefix([string]$norm) {
    return ($norm -replace '^(thanh pho|tp|tinh|t|quan|q|huyen|h|thi xa|tx|phuong|p|xa|x|thi tran|tt|dac khu)\s+', '').Trim()
}

# 1. Load active 2-tier units from SQL Server DM_DVHC
$conn = New-Object System.Data.SqlClient.SqlConnection("Server=.\SQLEXPRESS;Database=GPLX_CDB_CSDT;Integrated Security=True;")
$conn.Open()
$units = New-Object System.Collections.Generic.List[object]
$unitByProvAndName = @{}
$unitByProvAndCore = @{}
try {
    $cmd = $conn.CreateCommand()
    $cmd.CommandText = @"
SELECT MaDvhc, MaDVQL, TenDvhc, TenDayDu, LoaiDvhc
FROM dbo.DM_DVHC
WHERE TrangThai = 1 AND LEN(MaDvhc) > 2 AND MaDvhc <> '00'
ORDER BY CASE WHEN MaDVQL = '96' THEN 0 ELSE 1 END, MaDvhc
"@
    $rd = $cmd.ExecuteReader()
    while ($rd.Read()) {
        $code = $rd.GetString(0).Trim()
        $prov = $rd.GetString(1).Trim()
        $name = $rd.GetString(2).Trim()
        $full = $rd.GetString(3).Trim()
        $units.Add([ordered]@{
            code = $code
            prov = $prov
            name = $name
            full = $full
        })
        $nName = Normalize-Vi $name
        $core  = Strip-Prefix $nName
        $k1 = "$prov|$nName"
        if (-not $unitByProvAndName.ContainsKey($k1)) { $unitByProvAndName[$k1] = $code }
        $k2 = "$prov|$core"
        if (-not $unitByProvAndCore.ContainsKey($k2)) { $unitByProvAndCore[$k2] = $code }
    }
    $rd.Close()
} finally {
    $conn.Close()
}

# 2. Complete 63 old provinces -> 34 new MaDVQL codes
$provinceAlias = [ordered]@{
    "ha noi" = "01"; "tp ha noi" = "01"; "thanh pho ha noi" = "01"
    "cao bang" = "04"
    "tuyen quang" = "08"; "ha giang" = "08"
    "dien bien" = "11"
    "lai chau" = "12"
    "son la" = "14"
    "lao cai" = "15"; "yen bai" = "15"
    "thai nguyen" = "19"; "bac kan" = "19"; "bac can" = "19"
    "lang son" = "20"
    "quang ninh" = "22"
    "bac ninh" = "24"; "bac giang" = "24"
    "phu tho" = "25"; "vinh phuc" = "25"; "hoa binh" = "25"
    "hai phong" = "31"; "hai duong" = "31"
    "hung yen" = "33"; "thai binh" = "33"
    "ninh binh" = "37"; "ha nam" = "37"; "nam dinh" = "37"
    "thanh hoa" = "38"
    "nghe an" = "40"
    "ha tinh" = "42"
    "quang tri" = "44"; "quang binh" = "44"
    "hue" = "46"; "thua thien hue" = "46"; "tp hue" = "46"; "thanh pho hue" = "46"
    "da nang" = "48"; "quang nam" = "48"
    "quang ngai" = "51"; "kon tum" = "51"
    "gia lai" = "52"; "binh dinh" = "52"
    "khanh hoa" = "56"; "ninh thuan" = "56"
    "dak lak" = "66"; "dac lac" = "66"; "phu yen" = "66"
    "lam dong" = "68"; "dak nong" = "68"; "binh thuan" = "68"
    "dong nai" = "75"; "binh phuoc" = "75"
    "ho chi minh" = "79"; "tp ho chi minh" = "79"; "tphcm" = "79"; "hcm" = "79"; "binh duong" = "79"; "ba ria vung tau" = "79"; "ba ria" = "79"; "vung tau" = "79"
    "tay ninh" = "80"; "long an" = "80"
    "dong thap" = "82"; "tien giang" = "82"
    "vinh long" = "86"; "ben tre" = "86"; "tra vinh" = "86"
    "an giang" = "91"; "kien giang" = "91"
    "can tho" = "92"; "soc trang" = "92"; "hau giang" = "92"
    "ca mau" = "96"; "bac lieu" = "96"
}

# 3. Parse data_dvhc.csv and match to exact DM_DVHC codes
$csvRows = Import-Csv $CsvPath -Encoding UTF8
$mappings = New-Object System.Collections.Generic.List[object]
$matchedRows = 0
$unmatchedRows = 0
$unmatchedSamples = New-Object System.Collections.Generic.List[string]

foreach ($row in $csvRows) {
    $provRaw = $row.'Tỉnh / Thành phố'
    $newRaw  = $row.'Chuyển thành ĐVHC MỚI'
    $oldListRaw = $row.'Địa chỉ / Đơn vị CŨ'

    $pNorm = Strip-Prefix (Normalize-Vi $provRaw)
    $provCode = $provinceAlias[$pNorm]
    if (-not $provCode) { $provCode = $provinceAlias[(Normalize-Vi $provRaw)] }
    if (-not $provCode) { $unmatchedRows++; continue }

    $newFixed = $newRaw -replace '^.*tên\s*gọi\s*là\s*', ''
    $newFixed = $newFixed -replace '^(xã|phường|đặc khu|thị trấn|Xã|Phường|Đặc khu|Thị trấn)(?=\S)', '$1 '
    $nNew = Normalize-Vi $newFixed
    $cNew = Strip-Prefix $nNew
    $targetCode = $unitByProvAndName["$provCode|$nNew"]
    if (-not $targetCode) { $targetCode = $unitByProvAndCore["$provCode|$cNew"] }
    if (-not $targetCode) {
        $unmatchedRows++
        if ($unmatchedSamples.Count -lt 15) { $unmatchedSamples.Add("$provRaw ($provCode) -> $newRaw") }
        continue
    }
    $matchedRows++

    if (-not $oldListRaw) { continue }
    $parts = $oldListRaw -split ';'
    foreach ($part in $parts) {
        $p = $part.Trim()
        if (-not $p) { continue }
        $isPartial = ($p -match 'Một phần|một phần|phần còn lại')
        # Remove partial notes first
        $clean = $p -replace '\((?:Một phần|một phần)[^)]*(?:\([^)]*\)[^)]*)?\)', ''
        $clean = $clean.Trim()
        $dist = ""
        if ($clean -match '\(([^)]+)\)\s*$') {
            $dist = Strip-Prefix (Normalize-Vi $Matches[1])
            $clean = ($clean -replace '\([^)]+\)\s*$', '').Trim()
        }
        $oldNorm = Normalize-Vi $clean
        if (-not $oldNorm) { continue }
        $mappings.Add([ordered]@{
            p = $provCode
            o = $oldNorm
            d = $dist
            c = $targetCode
            m = if ($isPartial) { 1 } else { 0 }
        })
    }
}

$outObj = [ordered]@{
    provinceAlias = $provinceAlias
    units = $units
    mappings = $mappings
    custom = @{}
}

$json = $outObj | ConvertTo-Json -Depth 5 -Compress
[System.IO.File]::WriteAllText($OutPath, $json, [System.Text.Encoding]::UTF8)

"Active DM_DVHC 2-tier units: $($units.Count)"
"CSV rows matched: $matchedRows / $($csvRows.Count) (unmatched: $unmatchedRows)"
"Total old->new unit mappings: $($mappings.Count)"
"Output file: $OutPath ($([Math]::Round((Get-Item $OutPath).Length / 1KB, 1)) KB)"
if ($unmatchedSamples.Count -gt 0) {
    "Unmatched samples:"
    $unmatchedSamples | ForEach-Object { "  $_" }
}
