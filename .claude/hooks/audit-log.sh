#!/usr/bin/env bash
# PostToolUse hook: appends every tool call to .claude/logs/audit.jsonl for traceability.
# Never blocks. Large fields are truncated, and obvious secret patterns are redacted.
# Requires: jq
set -uo pipefail

LOG_DIR="${CLAUDE_PROJECT_DIR:-.}/.claude/logs"
mkdir -p "$LOG_DIR" 2>/dev/null || exit 0

jq -c '{
  ts: (now | todate),
  session: .session_id,
  tool: .tool_name,
  input: (.tool_input | tostring | .[0:500]
          | gsub("(?<k>(?i)api[_-]?key|token|secret|password|passwd)(?<s>[^A-Za-z0-9]{1,4})[A-Za-z0-9_./+=-]{6,}"; "\(.k)\(.s)***")
          | gsub("sk-ant-[A-Za-z0-9_-]+"; "sk-ant-***")
          | gsub("gh[pousr]_[A-Za-z0-9]{20,}"; "gh_***"))
}' >> "$LOG_DIR/audit.jsonl" 2>/dev/null || true

exit 0
