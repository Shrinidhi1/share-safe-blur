#!/usr/bin/env bash
# Runs the headless test pages in tests/ and reports PASS/FAIL. Usage: bash tests/run.sh [page.html ...]
CHROME="${CHROME:-/c/Program Files/Google/Chrome/Application/chrome.exe}"
DIR="$(cd "$(dirname "$0")" && pwd)"
PROFILE="$(mktemp -d)"
trap 'rm -rf "$PROFILE"' EXIT
if [ "$#" -eq 0 ]; then set -- "$DIR"/*.html; fi
status=0
for page in "$@"; do
  abs="$(cd "$(dirname "$page")" && pwd)/$(basename "$page")"
  url="file:///$(cygpath -m "$abs" 2>/dev/null || echo "$abs")"
  url="${url// /%20}"
  out="$(timeout 120 "$CHROME" --headless=new --disable-gpu --no-first-run --user-data-dir="$(cygpath -m "$PROFILE" 2>/dev/null || echo "$PROFILE")" \
    --allow-file-access-from-files --virtual-time-budget=180000 --dump-dom "$url" 2>/dev/null)"
  lines="$(printf '%s' "$out" | sed 's/<[^>]*>/\n/g' | grep -E '^(FAIL|RESULT):')"
  echo "== $(basename "$page")"
  if [ -z "$lines" ]; then echo "RESULT: MISSING (page did not finish)"; status=1; continue; fi
  echo "$lines"
  if printf '%s' "$lines" | grep -q '^FAIL\|RESULT: FAIL'; then status=1; fi
done
exit $status
