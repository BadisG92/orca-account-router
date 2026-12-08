#!/bin/bash
# PostToolUse: format the file Claude just edited. Silent, never blocks.
f=$(jq -r '.tool_input.file_path // empty')
[ -f "$f" ] || exit 0
case "$f" in
  *.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs|*.json|*.jsonc|*.css)
    command -v biome >/dev/null && biome format --write "$f" >/dev/null 2>&1 ;;
  *.py)    command -v ruff >/dev/null && { ruff format -q "$f"; ruff check -q --fix "$f"; } >/dev/null 2>&1 ;;
  *.swift) command -v swiftformat >/dev/null && swiftformat --quiet "$f" >/dev/null 2>&1 ;;
  *.go)    command -v gofmt >/dev/null && gofmt -w "$f" >/dev/null 2>&1 ;;
  *.rs)    command -v rustfmt >/dev/null && rustfmt --edition 2021 "$f" >/dev/null 2>&1 ;;
esac
exit 0
