# Real-extension check: loads extension/ unpacked into headless Microsoft Edge (branded Chrome ignores
# --load-extension), serves the project over http on 127.0.0.1, and drives the demo, a plain sharing page
# and the popup over the DevTools protocol. Covers what the stubbed test pages can't: background.js,
# real share detection, and whether the browser assigned the keyboard shortcut.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests\extension.ps1
#
# Needs Edge and Python (for the local web server). Prints PASS:/FAIL: lines and exits 1 on any failure.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$ext = Join-Path $root 'extension'
$edge = if ($env:EDGE) { $env:EDGE } else { "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe" }
$port = 9336
$web = 8766
$prof = Join-Path $env:TEMP ('ssb-ext-' + [guid]::NewGuid())
$script:failed = 0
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
function Open-Tab([string]$url) {
  $t = Invoke-RestMethod -Method Put "http://127.0.0.1:$port/json/new?$url"
  $ws = Open-Ws $t.webSocketDebuggerUrl
  Start-Sleep -Milliseconds 2500
  return $ws
}
function Check([string]$name, [bool]$ok, [string]$detail) {
  if ($ok) { "PASS: $name" } else { $script:failed++; "FAIL: $name -- $detail" }
}

# What the extension did to a page: blur on/off and the blurred texts.
$probe = @'
(() => {
  const h = CSS.highlights.get('share-safe-blur');
  return JSON.stringify({
    on: document.documentElement.getAttribute('data-share-safe-blur'),
    texts: h ? [...h].map((r) => r.toString()) : [],
  });
})()
'@
function Probe($ws) { Eval $ws $probe | ConvertFrom-Json }
function Click($ws, [string]$id) { Eval $ws "document.getElementById('$id').click(); true" | Out-Null; Start-Sleep -Milliseconds 2500 }

$server = Start-Process python -PassThru -WindowStyle Hidden -ArgumentList @(
  '-m', 'http.server', "$web", '--bind', '127.0.0.1', '--directory', "`"$root`"")
$proc = Start-Process $edge -PassThru -ArgumentList @(
  '--headless=new', '--no-first-run', "--remote-debugging-port=$port", "--user-data-dir=`"$prof`"",
  "--load-extension=`"$ext`"", "--disable-extensions-except=`"$ext`"",
  # Accept getDisplayMedia without a picker.
  '--use-fake-ui-for-media-stream', '"--auto-select-desktop-capture-source=Entire screen"', 'about:blank')
try {
  for ($i = 0; $i -lt 50; $i++) {
    try { Invoke-RestMethod "http://127.0.0.1:$port/json/version" | Out-Null; break } catch { Start-Sleep -Milliseconds 300 }
  }
  $worker = $null
  $extId = $null
  for ($try = 0; $try -lt 10 -and -not $worker; $try++) {
    Start-Sleep 1
    foreach ($t in (Invoke-RestMethod "http://127.0.0.1:$port/json/list" | Where-Object { $_.type -eq 'service_worker' })) {
      $ws = Open-Ws $t.webSocketDebuggerUrl
      $name = Eval $ws '(() => { try { return chrome.runtime.getManifest().name; } catch (_) { return null; } })()'
      if ($name -eq 'Share-Safe Blur') {
        $worker = $ws
        $extId = ([Uri]$t.url).Host
        break
      }
      $ws.Dispose()
    }
  }
  if (-not $worker) { throw 'Share-Safe Blur did not load (no service worker found)' }

  $cmds = Eval $worker "chrome.commands.getAll().then((c) => JSON.stringify(c.find((x) => x.name === 'toggle-blur')))" | ConvertFrom-Json
  Check 'browser assigned the blur shortcut' ([bool]$cmds.shortcut) 'shortcut is empty: the suggested key clashes with a browser shortcut'

  $demo = Open-Tab "http://127.0.0.1:$web/test.html"
  $p = Probe $demo
  Check 'demo starts unblurred' (-not $p.on) "on=$($p.on)"

  # 1. A share started from the demo blurs the demo itself, balance included.
  Click $demo 'share'
  $p = Probe $demo
  Check 'demo share blurs the demo tab' ($p.on -like 'on*') "on=$($p.on)"
  Check 'demo share blurs the available balance' (@($p.texts | Where-Object { $_ -like '*1,24,560.00' }).Count -gt 0) ($p.texts -join ' | ')
  Check 'demo share leaves transaction amounts readable' (@($p.texts | Where-Object { $_ -like '*95,000.00*' }).Count -eq 0) ($p.texts -join ' | ')
  Click $demo 'stop'
  $p = Probe $demo
  Check 'stopping the demo share unblurs' (-not $p.on) "on=$($p.on)"

  # 2. A share from an ordinary page (like a meeting app) blurs other tabs but not itself.
  $plain = Open-Tab "http://127.0.0.1:$web/tests/fixtures/share-page.html"
  Click $plain 'share'
  $p = Probe $demo
  Check 'share from another tab blurs the demo' ($p.on -like 'on*') "on=$($p.on)"
  $q = Probe $plain
  Check 'the tab that shares stays readable' (-not $q.on) "on=$($q.on)"
  Click $plain 'stop'
  Start-Sleep 1
  $p = Probe $demo
  Check 'stopping that share unblurs' (-not $p.on) "on=$($p.on)"

  # 3. The popup's "Blur now" switch, the same toggle the shortcut flips.
  $popup = Open-Tab "chrome-extension://$extId/popup.html"
  Eval $popup "document.getElementById('manual').click(); true" | Out-Null
  Start-Sleep -Milliseconds 2000
  $p = Probe $demo
  Check 'popup Blur now blurs open tabs' ($p.on -like 'on*') "on=$($p.on)"
  $q = Probe $plain
  Check 'Blur now covers every tab' ($q.on -like 'on*') "on=$($q.on)"
  Eval $popup "document.getElementById('manual').click(); true" | Out-Null
  Start-Sleep -Milliseconds 2000
  $p = Probe $demo
  Check 'popup switch off unblurs' (-not $p.on) "on=$($p.on)"

  # 4. Scan with AI. No extension/.env here, so both providers run simulated.
  $status = Eval $popup "chrome.runtime.sendMessage({ type: 'ai-status' }).then((s) => JSON.stringify(s))" | ConvertFrom-Json
  Check 'ai-status reports simulated without a .env' ($status.claude.simulated -and $status.gemini.simulated) ($status | ConvertTo-Json -Compress)
  Eval $demo "document.querySelector('[data-tab=notes]').click(); true" | Out-Null
  $demoId = Eval $popup "chrome.tabs.query({}).then((ts) => ts.find((t) => (t.url || '').includes('/test.html')).id)"
  $aiProbe = "(() => { const h = CSS.highlights.get('share-safe-blur-ai'); return JSON.stringify(h ? [...h].map((r) => r.toString()) : []); })()"
  function AiTexts($ws) { @(Eval $ws $aiProbe | ConvertFrom-Json) }
  function Wait-AiText($ws, [string]$want) {
    for ($i = 0; $i -lt 160; $i++) {
      if ((AiTexts $ws) -contains $want) { return $true }
      Start-Sleep -Milliseconds 250
    }
    return $false
  }
  $scan = Open-Tab "chrome-extension://$extId/popup.html?tab=$demoId"
  Eval $scan "document.getElementById('ai-scan').click(); true" | Out-Null
  Check 'popup scan blurs AI findings on the page' (Wait-AiText $demo 'Project Bluebird') ((AiTexts $demo) -join ' | ')
  # Wait for the scan to finish (the note then reports the findings), so Clear isn't undone by the final set.
  for ($i = 0; $i -lt 160; $i++) {
    $note = Eval $scan "document.getElementById('ai-note').textContent"
    if ($note -match 'blurred on the page') { break }
    Start-Sleep -Milliseconds 250
  }
  $found = AiTexts $demo
  Check 'AI findings include unlabelled names and hosts' (($found -contains 'Rohan Mehta') -and ($found -contains 'grafana.internal')) ($found -join ' | ')
  Check 'popup reports the findings and the cost' ($note -match 'findings?, blurred' -and $note -match '\$') $note
  Eval $scan "document.getElementById('ai-clear').click(); true" | Out-Null
  Start-Sleep -Milliseconds 800
  Check 'Clear AI blur removes the findings' ((AiTexts $demo).Count -eq 0) ((AiTexts $demo) -join ' | ')

  # The popup closes right after Scan: the scan carries on and the page still gets the findings.
  $t2 = Invoke-RestMethod -Method Put "http://127.0.0.1:$port/json/new?chrome-extension://$extId/popup.html?tab=$demoId"
  $ws2 = Open-Ws $t2.webSocketDebuggerUrl
  Start-Sleep -Milliseconds 1500
  Eval $ws2 "document.getElementById('ai-scan').click(); true" | Out-Null
  Invoke-RestMethod "http://127.0.0.1:$port/json/close/$($t2.id)" | Out-Null
  Check 'a scan finishes after the popup closes' (Wait-AiText $demo 'Project Bluebird') ((AiTexts $demo) -join ' | ')

  # A web page can't use the AI port (it would spend the user's API credit).
  $sneaky = Eval $demo "typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.connect ? 'has-connect' : 'no-connect'"
  Check 'web pages have no way to start a scan' ($sneaky -eq 'no-connect') $sneaky
} catch {
  $script:failed++
  "FAIL: $_"
} finally {
  Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
  Start-Sleep 1
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

# 5. A copy of the extension with a dummy extension/.env: the worker reads the key (no real call is made).
$copy = Join-Path $env:TEMP ('ssb-ext-copy-' + [guid]::NewGuid())
$prof2 = Join-Path $env:TEMP ('ssb-ext-' + [guid]::NewGuid())
Copy-Item -Recurse $ext $copy
[IO.File]::WriteAllText((Join-Path $copy '.env'), "# test only`nANTHROPIC_API_KEY=test-key-not-real`n")
$proc2 = Start-Process $edge -PassThru -ArgumentList @(
  '--headless=new', '--no-first-run', "--remote-debugging-port=$port", "--user-data-dir=`"$prof2`"",
  "--load-extension=`"$copy`"", "--disable-extensions-except=`"$copy`"", 'about:blank')
try {
  for ($i = 0; $i -lt 50; $i++) {
    try { Invoke-RestMethod "http://127.0.0.1:$port/json/version" | Out-Null; break } catch { Start-Sleep -Milliseconds 300 }
  }
  $worker2 = $null
  for ($try = 0; $try -lt 10 -and -not $worker2; $try++) {
    Start-Sleep 1
    foreach ($t in (Invoke-RestMethod "http://127.0.0.1:$port/json/list" | Where-Object { $_.type -eq 'service_worker' })) {
      $ws = Open-Ws $t.webSocketDebuggerUrl
      $name = Eval $ws '(() => { try { return chrome.runtime.getManifest().name; } catch (_) { return null; } })()'
      if ($name -eq 'Share-Safe Blur') { $worker2 = $ws; break }
      $ws.Dispose()
    }
  }
  if (-not $worker2) { throw 'the copy with a .env did not load (a dot file may block loading)' }
  $c = Eval $worker2 "Promise.all([aiConfig('claude'), aiConfig('gemini')]).then(([c, g]) => JSON.stringify({ c: c.simulated, g: g.simulated }))" | ConvertFrom-Json
  Check 'extension loads with a .env present' $true ''
  Check 'a key in .env switches that provider to the real API' (($c.c -eq $false) -and ($c.g -eq $true)) ($c | ConvertTo-Json -Compress)
} catch {
  $script:failed++
  "FAIL: $_"
} finally {
  Stop-Process -Id $proc2.Id -Force -ErrorAction SilentlyContinue
  Start-Sleep 1
  Remove-Item -Recurse -Force $prof2 -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $copy -ErrorAction SilentlyContinue
}
if ($script:failed) { "RESULT: FAIL $script:failed"; exit 1 } else { 'RESULT: PASS' }
