#!/usr/bin/env bash
# PreToolUse hook for Edit/Write: blocks writing to secret files and to the agent's own guardrails.
# Exit 2 = block (stderr is shown to Claude).
# Requires: jq
set -uo pipefail

INPUT="$(cat)"
FILE="$(printf '%s' "$INPUT" | jq -r '.tool_input.file_path // .tool_input.notebook_path // ""' 2>/dev/null)" || {
  echo "protect-files: could not parse hook input; blocking to be safe." >&2
  exit 2
}
[ -z "$FILE" ] && exit 0

# Make the path relative to the project for readable messages.
REL="${FILE#"${CLAUDE_PROJECT_DIR:-}"/}"
BASE="$(basename "$FILE")"

block() {
  echo "BLOCKED by protect-files: $REL ($1). Ask the human to change this file." >&2
  exit 2
}

# Secrets (allow the .env.example template).
case "$BASE" in
  .env.example|.env.sample|.env.template) ;;
  .env|.env.*) block "secret env file" ;;
  *.pem|*.key|*.p12|*.pfx|id_rsa*|id_ed25519*) block "private key / certificate" ;;
esac
case "$REL" in
  secrets/*|*/secrets/*) block "secrets directory" ;;
esac

# The agent must not weaken its own guardrails.
case "$REL" in
  .claude/settings.json|.claude/settings.local.json|.claude/hooks/*) block "agent guardrail config" ;;
  .github/workflows/deploy.yml) block "production deploy workflow (human-owned)" ;;
  .github/CODEOWNERS) block "code ownership rules" ;;
esac

# Lock files are only changed by package managers, never hand-edited.
case "$BASE" in
  package-lock.json|pnpm-lock.yaml|yarn.lock|poetry.lock|uv.lock|go.sum) block "lock file - use the package manager instead" ;;
esac

exit 0
