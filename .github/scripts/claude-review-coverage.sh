#!/usr/bin/env bash
# Counts how many of the PR's changed files Claude opened with its Read tool, and writes
# read=<X> and total=<Y> to $GITHUB_OUTPUT.
# The count comes from the action's execution log, not from what Claude says it read.
# Deleted files are left out of the total: there is nothing to open.
#
# Env: EXECUTION_FILE, BASE_REF, HEAD_SHA, GITHUB_WORKSPACE, GITHUB_OUTPUT
set -euo pipefail

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git diff -z --name-only --diff-filter=d "origin/${BASE_REF}...${HEAD_SHA}" > "$work/changed"

# The log is a JSON array of messages. Subagent messages are in it too.
jq -n --rawfile changed "$work/changed" --arg root "${GITHUB_WORKSPACE%/}/" --slurpfile log "$EXECUTION_FILE" -r '
  ($changed | split("\u0000") | map(select(length > 0))) as $files
  | [ $log | flatten | .[]
      | select(.type == "assistant")
      | .message.content[]?
      | select(.type == "tool_use" and .name == "Read")
      | .input.file_path | strings | ltrimstr($root) ]
    | unique as $opened
  | ($files - ($files - $opened)) as $read
  | "read=\($read | length)\ntotal=\($files | length)"
' >> "$GITHUB_OUTPUT"
