# read_xlsx.ps1 — 零依赖读取 xlsx（zip of XML；不装任何包）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File read_xlsx.ps1 -Path <xlsx路径> [-MaxRows 60]
param(
  [Parameter(Mandatory)][string]$Path,
  [int]$MaxRows = 60
)
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($Path)
$strings = @()
$ssEntry = $zip.GetEntry('xl/sharedStrings.xml')
if ($ssEntry) {
  $ssr = New-Object System.IO.StreamReader($ssEntry.Open())
  [xml]$ssDoc = $ssr.ReadToEnd()
  $ssr.Close()
  foreach ($si in $ssDoc.sst.si) {
    if ($si.t) { $strings += "$($si.t)" }
    elseif ($si.r) { $strings += (($si.r | ForEach-Object { "$($_.t)" }) -join '') }
    else { $strings += '' }
  }
}
try {
  $wbStream = $zip.GetEntry('xl/workbook.xml').Open()
  $wbReader = New-Object System.IO.StreamReader($wbStream)
  [xml]$book = $wbReader.ReadToEnd()
  $wbReader.Close()

  $relsStream = $zip.GetEntry('xl/_rels/workbook.xml.rels').Open()
  $relsReader = New-Object System.IO.StreamReader($relsStream)
  [xml]$relDoc = $relsReader.ReadToEnd()
  $relsReader.Close()
  $relMap = @{}
  foreach ($r in $relDoc.Relationships.Relationship) { $relMap[$r.Id] = $r.Target }

  foreach ($sheet in $book.workbook.sheets.sheet) {
    $target = $relMap[$sheet.GetAttribute('r:id')]
    if (-not $target) { continue }
    $target = $target.TrimStart('/')            # 兼容 /xl/... 与 xl/... 两种写法
    if (-not $target.StartsWith('xl/')) { $target = 'xl/' + $target }
    $entry = $zip.GetEntry($target)
    if (-not $entry) { continue }
    Write-Output "===== SHEET: $($sheet.name) ====="
    $sr = New-Object System.IO.StreamReader($entry.Open())
    [xml]$doc = $sr.ReadToEnd()
    $sr.Close()
    $rowCount = 0
    foreach ($row in $doc.worksheet.sheetData.row) {
      $rowCount++
      if ($rowCount -gt $MaxRows) { Write-Output "  ... (truncated at $MaxRows rows)"; break }
      $line = foreach ($c in $row.c) {
        $val = ''
        if ($c.t -eq 'inlineStr' -and $c.is) { $val = "$($c.is.t)" }
        elseif ($c.t -eq 's' -and $c.v -ne $null) { $val = $strings[[int]$c.v] }
        elseif ($c.v) { $val = "$($c.v)" }
        if ($val) { "$($c.r)=$val" }
      }
      if ($line) { Write-Output ($line -join ' | ') }
    }
  }
} finally { $zip.Dispose() }
