# Live-site check: opens real public web pages in headless Chrome, injects the extension's own
# content scripts (with tests/chrome-stub.js standing in for chrome.*, blur forced on), and reports
# what was blurred. Needs internet access. Not part of tests/run.sh because live sites change.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests\live.ps1 [url ...]
param([string[]]$Urls)
$ErrorActionPreference = 'Stop'

if (-not $Urls -or $Urls.Count -eq 0) {
  $Urls = @(
    'https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_access-keys.html',
    'https://en.wikipedia.org/wiki/Email_address',
    'https://github.com/torvalds/linux/blob/master/MAINTAINERS',
    'https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-files.html',
    'https://en.wikipedia.org/wiki/National_Insurance_number'
  )
}

$tests = $PSScriptRoot
$ext = Join-Path (Split-Path -Parent $tests) 'extension'
$chrome = if ($env:CHROME) { $env:CHROME } else { 'C:\Program Files\Google\Chrome\Application\chrome.exe' }
$port = 9333
$profileDir = Join-Path $env:TEMP ('ssb-live-' + [guid]::NewGuid())

function Read-Utf8($path) { [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8) }

$bundle = (Read-Utf8 (Join-Path $tests 'chrome-stub.js')) +
  "`n__stub.helloState = { active: true, blurPage: true, mask: false, reason: 'manual' };`n" +
  "window.__ssbStart = performance.now();`n" +
  ((@('hook.js', 'settings.js', 'state.js', 'siteRules.js', 'content.js') | ForEach-Object { Read-Utf8 (Join-Path $ext $_) }) -join "`n")

$report = @'
(() => {
  const h = CSS.highlights.get('share-safe-blur');
  const texts = h ? [...h].map((r) => r.toString()) : [];
  return JSON.stringify({
    title: document.title,
    scriptLoaded: !!window.__shareSafeBlur,
    rootTokens: document.documentElement.getAttribute('data-share-safe-blur'),
    blurredCount: texts.length,
    sample: [...new Set(texts)].slice(0, 12),
    areas: document.querySelectorAll('[data-ssb-area]').length,
    fields: document.querySelectorAll('[data-ssb-field]').length,
    textNodes: document.evaluate('count(//text())', document, null, XPathResult.NUMBER_TYPE, null).numberValue,
  });
})()
'@

function Invoke-Cdp($ws, [int]$id, [string]$method, $params) {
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
      if (-not $task.Wait(60000)) { throw "Timed out waiting for $method" }
      $ms.Write($buffer, 0, $task.Result.Count)
    } while (-not $task.Result.EndOfMessage)
    $text = [System.Text.Encoding]::UTF8.GetString($ms.ToArray())
    $obj = $text | ConvertFrom-Json
    if ($obj.id -eq $id) { return $obj }
  }
}

$proc = Start-Process -FilePath $chrome -PassThru -ArgumentList @(
  '--headless=new', '--disable-gpu', '--no-first-run', "--remote-debugging-port=$port",
  "--user-data-dir=$profileDir", '--window-size=1366,900', 'about:blank')
try {
  for ($i = 0; $i -lt 50; $i++) {
    try { Invoke-RestMethod "http://127.0.0.1:$port/json/version" | Out-Null; break } catch { Start-Sleep -Milliseconds 200 }
  }
  $failed = 0
  foreach ($url in $Urls) {
    $target = Invoke-RestMethod -Method Put "http://127.0.0.1:$port/json/new?about:blank"
    $ws = New-Object System.Net.WebSockets.ClientWebSocket
    $ws.Options.KeepAliveInterval = [TimeSpan]::FromSeconds(20)
    $ws.ConnectAsync([Uri]$target.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
    try {
      Invoke-Cdp $ws 1 'Page.enable' @{} | Out-Null
      Invoke-Cdp $ws 2 'Page.addScriptToEvaluateOnNewDocument' @{ source = $bundle } | Out-Null
      Invoke-Cdp $ws 3 'Page.navigate' @{ url = $url } | Out-Null
      Start-Sleep -Seconds 12
      $res = Invoke-Cdp $ws 4 'Runtime.evaluate' @{ expression = $report; returnByValue = $true }
      if ($res.result.exceptionDetails) { throw $res.result.exceptionDetails.exception.description }
      $r = $res.result.result.value | ConvertFrom-Json
      $ok = $r.scriptLoaded -and $r.rootTokens -and $r.blurredCount -gt 0
      if (-not $ok) { $failed++ }
      Write-Output ("== {0}" -f $url)
      Write-Output ("   {0} | script loaded: {1} | blurred ranges: {2} | areas: {3} | fields: {4} | text nodes: {5}" -f `
        ($(if ($ok) { 'OK  ' } else { 'FAIL' })), $r.scriptLoaded, $r.blurredCount, $r.areas, $r.fields, $r.textNodes)
      Write-Output ('   sample: ' + (($r.sample | ForEach-Object { '"' + $_ + '"' }) -join ', '))
    } catch {
      $failed++
      Write-Output ("== {0}`n   ERROR: {1}" -f $url, $_)
    } finally {
      $ws.Dispose()
    }
  }
  if ($failed) { exit 1 }
} finally {
  & taskkill /PID $proc.Id /T /F | Out-Null
  Start-Sleep -Milliseconds 500
  Remove-Item -Recurse -Force $profileDir -ErrorAction SilentlyContinue
}
