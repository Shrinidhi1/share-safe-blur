# Scan with AI benchmark

No results yet. The repo version has no simulated model, so this table needs real API calls.

Put a key in `extension/.env` (see `extension/.env.example`), reload the extension, then run
`powershell -NoProfile -ExecutionPolicy Bypass -File tests\ai-bench.ps1`. It runs the 12 tasks in
`extension/bench/tasks.js` on each provider that has a key and rewrites this file with success, valid-JSON rate,
latency and cost. **It costs money.**
