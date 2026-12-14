#!/usr/bin/env bash
# PostToolUse hook for Edit/Write: auto-formats the edited file by language.
# Never blocks. If a formatter isn't installed, it is skipped silently.
# Requires: jq
set -uo pipefail

FILE="$(jq -r '.tool_input.file_path // ""' 2>/dev/null)" || exit 0
[ -z "$FILE" ] || [ ! -f "$FILE" ] && exit 0

has() { command -v "$1" >/dev/null 2>&1; }

case "$FILE" in
  *.ts|*.tsx|*.js|*.jsx|*.mjs|*.cjs|*.json|*.css|*.md|*.yml|*.yaml)
    if [ -x "${CLAUDE_PROJECT_DIR:-.}/node_modules/.bin/prettier" ]; then
      "${CLAUDE_PROJECT_DIR:-.}/node_modules/.bin/prettier" --write --log-level warn "$FILE" >/dev/null 2>&1 || true
    fi
    ;;
  *.py)
    if has ruff; then
      ruff format --quiet "$FILE" >/dev/null 2>&1 || true
      ruff check --fix --quiet "$FILE" >/dev/null 2>&1 || true
    fi
    ;;
  *.go)
    if has goimports; then goimports -w "$FILE" >/dev/null 2>&1 || true
    elif has gofmt; then gofmt -w "$FILE" >/dev/null 2>&1 || true
    fi
    ;;
  *.sh)
    if has shellcheck; then
      # Report shellcheck warnings back to Claude without blocking.
      OUT="$(shellcheck -f gcc "$FILE" 2>&1)" || { echo "shellcheck findings in $FILE:" >&2; echo "$OUT" | head -20 >&2; }
    fi
    ;;
esac

exit 0
