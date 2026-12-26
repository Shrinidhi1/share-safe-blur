# Real-extension check: loads extension/ unpacked into headless Microsoft Edge (branded Chrome ignores
# --load-extension), serves the project over http on 127.0.0.1, and drives the demo, a plain sharing page
# and the popup over the DevTools protocol. Covers what the stubbed test pages can't: background.js,
# real share detection, and whether the browser assigned the keyboard shortcut.
# AI detection runs for real inside the service worker, against a stand-in for the Anthropic API: the test
# loads a copy of extension/ with a dummy key in .env and replaces fetch() in the worker, so no real call
# is made and nothing is billed.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests\extension.ps1
#
# Needs Edge and Python (for the local web server). Prints PASS:/FAIL: lines and exits 1 on any failure.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root 'extension'
$ext = Join-Path $env:TEMP ('ssb-ext-copy-' + [guid]::NewGuid())
Copy-Item -Recurse $src $ext
[IO.File]::WriteAllText((Join-Path $ext '.env'), "# test only`nANTHROPIC_API_KEY=test-key-not-real`n")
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
# The service worker can stop when idle, closing its DevTools socket and dropping the fake fetch():
# reconnect and re-install it before each use.
function Find-Worker {
  foreach ($t in (Invoke-RestMethod "http://127.0.0.1:$port/json/list" | Where-Object { $_.type -eq 'service_worker' })) {
    $ws = Open-Ws $t.webSocketDebuggerUrl
    $name = Eval $ws '(() => { try { return chrome.runtime.getManifest().name; } catch (_) { return null; } })()'
    if ($name -eq 'Share-Safe Blur') { return @{ ws = $ws; id = ([Uri]$t.url).Host } }
    $ws.Dispose()
  }
  return $null
}
function Worker-Eval([string]$expr) {
  for ($try = 0; $try -lt 3; $try++) {
    try {
      if (-not $script:worker -or $script:worker.State -ne 'Open') {
        # Waking the worker: any extension message starts it again.
        if ($script:popupWs) { Eval $script:popupWs "chrome.runtime.sendMessage({ type: 'ai-status' }).then(() => true)" | Out-Null }
        $w = Find-Worker
        if ($w) { $script:worker = $w.ws }
      }
      if ((Eval $script:worker 'typeof self.__fakeCalls') -eq 'undefined') { Eval $script:worker $fakeApi | Out-Null }
      return Eval $script:worker $expr
    } catch {
      $script:worker = $null
      Start-Sleep 1
    }
  }
  throw "service worker unreachable for: $expr"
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
$waitProbe = "(() => { const h = CSS.highlights.get('share-safe-blur-wait'); return h ? h.size : 0; })()"
# Waits until the page has nothing left for the model to check, then probes it.
function Probe-Settled($ws) {
  for ($i = 0; $i -lt 60; $i++) {
    if ((Eval $ws $waitProbe) -eq 0) { break }
    Start-Sleep -Milliseconds 250
  }
  Probe $ws
}

# The stand-in for the Anthropic API: it streams back, in the Messages API's SSE format, whichever of
# these strings appear in the page text it is sent.
$fakeApi = @'
(() => {
  const FIND = ['\u20b91,24,560.00', 'Project Bluebird', 'Rohan Mehta', 'Kavya Reddy', 'grafana.internal', 'Arjun Iyer'];
  self.__fakeCalls = 0;
  const real = self.fetch;
  self.fetch = async (url, init) => {
    if (!String(url).startsWith('https://api.anthropic.com/')) return real(url, init);
    self.__fakeCalls++;
    const body = JSON.parse(init.body);
    if (body.tools) {
      // The share-prep agent: a scripted model that lists tabs, reads the demo, blurs two names,
      // turns blur on and sums up. Each request must carry the whole conversation so far.
      self.__agentCalls = (self.__agentCalls || 0) + 1;
      const turns = body.messages.filter((m) => m.role === 'assistant').length;
      const lastResult = () => {
        const m = body.messages[body.messages.length - 1];
        return JSON.parse(m.content[0].content);
      };
      let content;
      if (turns === 0) content = [{ type: 'text', text: 'Listing the tabs first.' }, { type: 'tool_use', id: 'tu1', name: 'list_open_tabs', input: {} }];
      else if (turns === 1) {
        const demo = lastResult().tabs.find((t) => /live demo/.test(t.title));
        self.__agentDemo = demo && demo.tabId;
        content = [{ type: 'text', text: 'Reading the demo tab.' }, { type: 'tool_use', id: 'tu2', name: 'read_tab_text', input: { tabId: self.__agentDemo } }];
      } else if (turns === 2) {
        const page = lastResult().text || '';
        const texts = ['Kavya Reddy', 'Deepa Menon'].filter((t) => page.includes(t));
        content = [{ type: 'text', text: 'Blurring the names.' }, { type: 'tool_use', id: 'tu3', name: 'blur_on_tab', input: { tabId: self.__agentDemo, texts } }];
      } else if (turns === 3) content = [{ type: 'text', text: 'Turning blur on.' }, { type: 'tool_use', id: 'tu4', name: 'turn_on_blur', input: {} }];
      else content = [{ type: 'text', text: 'You are ready to share: 2 names blurred on the demo, and blur is on.' }];
      self.__agentTurns = body.messages.length;
      const reply = { content, stop_reason: content.some((c) => c.type === 'tool_use') ? 'tool_use' : 'end_turn', usage: { input_tokens: 900, output_tokens: 40 } };
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const text = (m) => (typeof m.content === 'string' ? m.content : m.content.map((c) => c.text || '').join(''));
    const page = body.messages.map(text).join('\n');
    const items = FIND.map((f) => JSON.parse('"' + f + '"')).filter((f) => page.includes(f)).map((t) => ({ text: t, category: 'other', reason: 'test' }));
    const reply = JSON.stringify({ items });
    const ev = (o) => 'event: ' + o.type + '\ndata: ' + JSON.stringify(o) + '\n\n';
    let sse = ev({ type: 'message_start', message: { usage: { input_tokens: 500, output_tokens: 1 } } });
    sse += ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    for (let i = 0; i < reply.length; i += 40) sse += ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.slice(i, i + 40) } });
    sse += ev({ type: 'content_block_stop', index: 0 });
    sse += ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 60 } });
    sse += ev({ type: 'message_stop' });
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  return true;
})()
'@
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
  if (-not $worker) { throw 'Share-Safe Blur did not load (a dot file such as .env may block loading)' }
  $script:worker = $worker
  Worker-Eval 'true' | Out-Null
  $c = Worker-Eval "Promise.all([aiConfig('claude'), aiConfig('gemini')]).then(([c, g]) => JSON.stringify({ c: c.ready, g: g.ready }))" | ConvertFrom-Json
  Check 'the key in .env turns on that provider only' (($c.c -eq $true) -and ($c.g -eq $false)) ($c | ConvertTo-Json -Compress)

  $cmds = Worker-Eval "chrome.commands.getAll().then((c) => JSON.stringify(c.find((x) => x.name === 'toggle-blur')))" | ConvertFrom-Json
  Check 'browser assigned the blur shortcut' ([bool]$cmds.shortcut) 'shortcut is empty: the suggested key clashes with a browser shortcut'

  $demo = Open-Tab "http://127.0.0.1:$web/test.html"
  $p = Probe $demo
  Check 'demo starts unblurred' (-not $p.on) "on=$($p.on)"

  # 1. A share started from the demo blurs the demo itself; the model finds the balance.
  Worker-Eval 'true' | Out-Null
  Click $demo 'share'
  $p = Probe-Settled $demo
  Check 'demo share blurs the demo tab' ($p.on -like 'on*') "on=$($p.on)"
  Check 'the model was asked about the page' ((Worker-Eval 'self.__fakeCalls') -ge 1) 'no API call'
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
  $script:popupWs = $popup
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

  # 4. AI detection on the Notes screen while Blur now is on, then a scan by hand from the popup.
  $status = Eval $popup "chrome.runtime.sendMessage({ type: 'ai-status' }).then((s) => JSON.stringify(s))" | ConvertFrom-Json
  Check 'ai-status reports the key' ($status.claude.ready -and -not $status.gemini.ready) ($status | ConvertTo-Json -Compress)
  Eval $demo "document.querySelector('[data-tab=notes]').click(); true" | Out-Null
  $demoId = Eval $popup "chrome.tabs.query({}).then((ts) => ts.find((t) => (t.url || '').includes('/test.html')).id)"
  Eval $popup "document.getElementById('manual').click(); true" | Out-Null
  $aiProbe = "(() => { const h = CSS.highlights.get('share-safe-blur'); return JSON.stringify(h ? [...h].map((r) => r.toString()) : []); })()"
  function AiTexts($ws) { @(Eval $ws $aiProbe | ConvertFrom-Json) }
  function Wait-AiText($ws, [string]$want) {
    for ($i = 0; $i -lt 160; $i++) {
      if ((AiTexts $ws) -contains $want) { return $true }
      Start-Sleep -Milliseconds 250
    }
    return $false
  }
  Check 'automatic detection blurs the codename' (Wait-AiText $demo 'Project Bluebird') ((AiTexts $demo) -join ' | ')
  $found = AiTexts $demo
  Check 'AI findings include unlabelled names and hosts' (($found -contains 'Rohan Mehta') -and ($found -contains 'grafana.internal')) ($found -join ' | ')
  Check 'nothing is left waiting' ((Eval $demo $waitProbe) -eq 0) 'text still waiting'
  $scan = Open-Tab "chrome-extension://$extId/popup.html?tab=$demoId"
  $auto = Eval $scan "document.getElementById('ai-auto').textContent"
  Check 'popup shows the automatic scans and cost' ($auto -match 'scans? with claude-haiku-5-5, \$') $auto
  $before = Worker-Eval 'self.__fakeCalls'
  Eval $scan "document.getElementById('ai-scan').click(); true" | Out-Null
  for ($i = 0; $i -lt 160; $i++) {
    $note = Eval $scan "document.getElementById('ai-note').textContent"
    if ($note -match 'blurred while blur is on') { break }
    Start-Sleep -Milliseconds 250
  }
  Check 'Scan this page now reports the findings and the cost' ($note -match 'findings?, blurred' -and $note -match '\$') $note

  # The popup closes right after Scan: the scan carries on in the service worker.
  $t2 = Invoke-RestMethod -Method Put "http://127.0.0.1:$port/json/new?chrome-extension://$extId/popup.html?tab=$demoId"
  $ws2 = Open-Ws $t2.webSocketDebuggerUrl
  Start-Sleep -Milliseconds 1500
  $mid = Worker-Eval 'self.__fakeCalls'
  Eval $ws2 "document.getElementById('ai-scan').click(); true" | Out-Null
  Invoke-RestMethod "http://127.0.0.1:$port/json/close/$($t2.id)" | Out-Null
  Start-Sleep 2
  Check 'a scan runs after the popup closes' ((Worker-Eval 'self.__fakeCalls') -gt $mid) "calls $before -> $mid"
  Eval $popup "document.getElementById('manual').click(); true" | Out-Null
  Start-Sleep 2
  Check 'Blur now off removes the AI blur' ((AiTexts $demo).Count -eq 0) ((AiTexts $demo) -join ' | ')

  # The share-prep agent: real tools in the worker, a scripted stand-in for the Claude API.
  $agent = Open-Tab "chrome-extension://$extId/agent.html"
  Eval $agent "document.getElementById('run').click(); true" | Out-Null
  for ($i = 0; $i -lt 240; $i++) {
    Start-Sleep -Milliseconds 500
    if ((Eval $agent "/Done|stopped/.test(document.getElementById('status').textContent) || !!document.querySelector('.agent-error')")) { break }
  }
  $chain = Eval $agent "[...document.querySelectorAll('#chain li')].map((li) => li.className).join(' ')"
  $status = Eval $agent "document.getElementById('status').textContent"
  Check 'the agent finishes with tokens and cost' ($status -match '^Done in 5 steps.*tokens.*\$') $status
  Check 'the agent shows each tool call and result' ((([regex]::Matches($chain, 'agent-call')).Count -eq 4) -and (([regex]::Matches($chain, 'agent-result')).Count -eq 4)) $chain
  Check 'each agent call carries the whole conversation' ((Worker-Eval 'self.__agentTurns') -eq 9) "messages in the last call: $(Worker-Eval 'self.__agentTurns')"
  Check 'the agent blurs what the model asked for' (Wait-AiText $demo 'Kavya Reddy') ((AiTexts $demo) -join ' | ')
  $p = Probe $demo
  Check 'the agent turns blur on' ($p.on -like 'on*') "on=$($p.on)"
  Eval $popup "document.getElementById('manual').click(); true" | Out-Null
  Start-Sleep 2

  # A web page can't use the AI port (it would spend the user's API credit).
  $sneaky = Eval $demo "typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.connect ? 'has-connect' : 'no-connect'"
  Check 'web pages have no way to start a scan' ($sneaky -eq 'no-connect') $sneaky
} catch {
  $script:failed++
  "FAIL: $_ (line $($_.InvocationInfo.ScriptLineNumber))"
} finally {
  Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
  Start-Sleep 1
  Remove-Item -Recurse -Force $prof -ErrorAction SilentlyContinue
}

Remove-Item -Recurse -Force $ext -ErrorAction SilentlyContinue
if ($script:failed) { "RESULT: FAIL $script:failed"; exit 1 } else { 'RESULT: PASS' }
