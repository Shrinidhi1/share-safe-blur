# AI benchmark runner: loads extension/ unpacked into headless Microsoft Edge, opens bench.html, clicks
# Run and writes the resulting Markdown table to docs/ai-benchmark.md.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests\ai-bench.ps1
#
# It uses the keys in extension/.env and costs money. Providers without a key are skipped
# and the table says so. WITH KEYS IT MAKES REAL API CALLS AND COSTS MONEY (24 to 48 calls), which is why
# it is not part of tests/run.sh. Prints RESULT: PASS when a table was produced.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$ext = Join-Path $root 'extension'
$out = Join-Path $root 'docs\ai-benchmark.md'
$edge = if ($env:EDGE) { $env:EDGE } else { "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe" }
$port = 9337
$prof = Join-Path $env:TEMP ('ssb-bench-' + [guid]::NewGuid())
$script:n = 0

function Invoke-Cdp($ws, [string]$method, $params) {
  $script:n++
  $id = $script:n
  $msg = @{ id = $id; method = $method; params = $params } | ConvertTo-Json -Depth 10 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($msg)
  $seg = New-Object System.ArraySegment[byte] -ArgumentList (, $bytes)
  $ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
  $buffer = New-Object byte[] 1048576
  while ($true) {
    $ms = New-Object System.IO.MemoryStream
    do {
      $rseg = New-Object System.ArraySegment[byte] -ArgumentList (, $buffer)
      $task = $ws.ReceiveAsync($rseg, [Threading.CancellationToken]::None)
      if (-not $task.Wait(30000)) { throw "Timed out waiting for $method" }
      $ms.Write($buffer, 0, $task.Result.Count)
    } while (-not $task.Result.EndOfMessage)
    $obj = [System.Text.Encoding]::UTF8.GetString($ms.ToArray()) | ConvertFrom-Json
    if ($obj.id -eq $id) { return $obj }
  }
}
function Open-Ws($url) {
  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ws.ConnectAsync([Uri]$url, [Threading.CancellationToken]::None).Wait()
  return $ws
}
function Eval($ws, [string]$expr) {
  $r = Invoke-Cdp $ws 'Runtime.evaluate' @{ expression = $expr; awaitPromise = $true; returnByValue = $true; userGesture = $true }
  if ($r.result.exceptionDetails) { throw ('page error: ' + ($r.result.exceptionDetails | ConvertTo-Json -Depth 5 -Compress)) }
  return $r.result.result.value
}

$proc = Start-Process $edge -PassThru -ArgumentList @(
  '--headless=new', '--no-first-run', "--remote-debugging-port=$port", "--user-data-dir=`"$prof`"",
  "--load-extension=`"$ext`"", "--disable-extensions-except=`"$ext`"", 'about:blank')
$ok = $false
try {
  for ($i = 0; $i -lt 50; $i++) {
    try { Invoke-RestMethod "http://127.0.0.1:$port/json/version" | Out-Null; break } catch { Start-Sleep -Milliseconds 300 }
  }
  $extId = $null
  for ($try = 0; $try -lt 10 -and -not $extId; $try++) {
    Start-Sleep 1
    foreach ($t in (Invoke-RestMethod "http://127.0.0.1:$port/json/list" | Where-Object { $_.type -eq 'service_worker' })) {
      $ws = Open-Ws $t.webSocketDebuggerUrl
      $name = Eval $ws '(() => { try { return chrome.runtime.getManifest().name; } catch (_) { return null; } })()'
      $ws.Dispose()
      if ($name -eq 'Share-Safe Blur') { $extId = ([Uri]$t.url).Host; break }
    }
  }
  if (-not $extId) { throw 'Share-Safe Blur did not load (no service worker found)' }

  $t = Invoke-RestMethod -Method Put "http://127.0.0.1:$port/json/new?chrome-extension://$extId/bench.html"
  $bench = Open-Ws $t.webSocketDebuggerUrl
  Start-Sleep 2
  "Mode: " + (Eval $bench "document.getElementById('mode').textContent")
  Eval $bench "document.getElementById('run').click(); true" | Out-Null
  $deadline = (Get-Date).AddMinutes(20)
  $md = ''
  $last = ''
  while ((Get-Date) -lt $deadline) {
    Start-Sleep 2
    $md = Eval $bench "document.getElementById('markdown').hidden ? '' : document.getElementById('markdown').textContent"
    if ($md) { break }
    $p = Eval $bench "document.getElementById('progress').textContent"
    if ($p -ne $last) { $p; $last = $p }
    if ($p -like 'The run stopped*') { throw $p }
  }
  if (-not $md) { throw 'No table after 20 minutes' }
  [IO.File]::WriteAllText($out, $md, (New-Object System.Text.UTF8Encoding($false)))
  ''
  $md
  "Wrote $out"
  $ok = $md -match '\| Model \| Success \|'
} catch {
  "FAIL: $_"
} finally {
  Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  Start-Sleep 1
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}
if ($ok) { 'RESULT: PASS' } else { 'RESULT: FAIL'; exit 1 }
