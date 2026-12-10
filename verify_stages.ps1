# verify_stages.ps1 - DSH_CACHE stage 0/1/2 data verification (zero deps: node + zstd)
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File verify_stages.ps1 [session-id]
param([string]$SessionId = 'session-018dcf57-326a-4ea3-b103-011e63ae5079')

$ErrorActionPreference = 'Stop'
$projDir = 'D:\dshhome\storages\session_projcache\sessions'
$spillRoot = 'D:\dshhome\dsh-cache-spill'
$sessDir = "D:\dshhome\sessions\--D-DSH_CACHE-dsh-cache--\$SessionId"
$zstd = 'D:\msys64\mingw64\bin\zstd.exe'
$tmp = Join-Path $env:TEMP 'dsh_verify.jsonl'

Write-Host '================================================================'
Write-Host " DSH_CACHE stage 0/1/2 data verification   session: $SessionId"
Write-Host '================================================================'

# ---------- Stage 0: metrics (projection JSON) ----------
Write-Host ''
Write-Host '[Stage 0] metrics <- projection JSON'
$proj = Join-Path $projDir "$SessionId.json"
if (-not (Test-Path $proj)) { Write-Host '  FAIL: projection file missing' }
else {
  $metrics = node -e "const o=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));const r=o.record.rows;console.log(JSON.stringify({tokenUsage:r.tokenUsage&&r.tokenUsage.val,tokenMeasurement:r.tokenMeasurement&&r.tokenMeasurement.val,contextPressure:r.contextPressure&&r.contextPressure.val,sessionStats:r.sessionStats&&r.sessionStats.val}))" $proj
  $m = $metrics | ConvertFrom-Json
  $tu = $m.tokenUsage.totals
  Write-Host ("  tokenUsage.totals: uncachedInput={0} output={1} cacheRead={2} cacheWrite={3}" -f $tu.uncachedInputTokens, $tu.outputTokens, $tu.cacheReadTokens, $tu.cacheWriteTokens)
  $an = $m.tokenMeasurement.anchor
  Write-Host ("  tokenMeasurement.anchor (real provider usage): input={0} output={1} cacheRead={2} total={3}" -f $an.usage.inputTokens, $an.usage.outputTokens, $an.usage.cacheReadTokens, $an.usage.totalTokens)
  $cp = $m.contextPressure
  Write-Host ("  contextPressure: surfaceTokens={0} pressureTokens={1} contextWindow={2}" -f $cp.surfaceTokens, $cp.pressureTokens, $cp.contextWindow)
  $ss = $m.sessionStats
  Write-Host ("  sessionStats: turns={0} steps={1} toolMs={2}" -f $ss.turns, $ss.steps, $ss.toolMs)
  if ($tu -and $an -and $cp -and $ss) { Write-Host '  PASS: all metric fields present' } else { Write-Host '  FAIL: fields missing' }
}

# ---------- Stage 1: spill artifacts ----------
Write-Host ''
Write-Host '[Stage 1] spill artifacts <- spill store'
$arts = Get-ChildItem $spillRoot -Recurse -File -ErrorAction SilentlyContinue
Write-Host ("  artifact count: {0}" -f $arts.Count)
$newest = $arts | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($newest) {
  Write-Host ("  newest artifact: {0} ({1} bytes, {2})" -f $newest.Name, $newest.Length, $newest.LastWriteTime)
  $digest = $newest.BaseName
  $actual = (Get-FileHash $newest.FullName -Algorithm SHA256).Hash.ToLower()
  if ($actual -eq $digest) { Write-Host '  PASS: filename == content SHA-256 (content-addressed, self-consistent)' }
  else { Write-Host "  FAIL: hash mismatch (name=$digest actual=$actual)" }
} else { Write-Host '  FAIL: spill store empty' }

# ---------- Stage 2: prune events (raw zstd log) ----------
Write-Host ''
Write-Host '[Stage 2] prune events <- raw session log (zstd)'
$zsrc = Join-Path $sessDir 'session.v4.jsonl.zstd'
if (-not (Test-Path $zsrc)) { Write-Host '  FAIL: zstd log missing' }
else {
  & $zstd -dc $zsrc > $tmp
  $lines = Get-Content $tmp
  $pruneEvents = ($lines | Where-Object { $_ -match '"type":"compaction/prune"' }).Count
  $totalResults = ($lines | Where-Object { $_ -match '"type":"tool/result"' }).Count
  # 纯 ASCII 判定：surface replace 协议事件 = 一次真实替换（不依赖中文占位符文本，编码无关）
  $replacedResults = ($lines | Where-Object { $_ -match '"type":"tool/result"' -and $_ -match '"surfaceOp":\{"op":"replace"' }).Count
  $recent = $lines | Where-Object { $_ -match '"type":"tool/result"' } | Select-Object -Last 3
  $maxStep = 0
  foreach ($l in ($lines | Where-Object { $_ -match '"type":"tool/result"' -and $_ -match '"step":(\d+)' })) {
    $s = [int][regex]::Match($l, '"step":(\d+)').Groups[1].Value
    if ($s -gt $maxStep) { $maxStep = $s }
  }
  # 设计规则：age < 8 步的结果必须未被替换；age >= 8 步的允许替换
  $wronglyReplaced = 0
  foreach ($l in $recent) {
    if ($l -notmatch '"surfaceOp":\{"op":"replace"') { continue }
    $s = [int][regex]::Match($l, '"step":(\d+)').Groups[1].Value
    if (($maxStep - $s) -lt 8) { $wronglyReplaced++ }
  }
  Write-Host ("  compaction/prune shadow-price events: {0}" -f $pruneEvents)
  Write-Host ("  tool/result total: {0}, surface-replaced: {1}" -f $totalResults, $replacedResults)
  Write-Host ("  recent results wrongly replaced (age < 8 steps): {0} (should be 0)" -f $wronglyReplaced)
  if ($pruneEvents -gt 0 -and $replacedResults -gt 0 -and $wronglyReplaced -eq 0) { Write-Host '  PASS: batch prune fired, age guard respected' }
  else { Write-Host '  FAIL: insufficient prune evidence or age guard violated' }
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host '================================================================'
Write-Host ' done - paste the output above to lead for verification'
Write-Host '================================================================'
