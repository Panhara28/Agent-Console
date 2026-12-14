#!/usr/bin/env bash
# PreToolUse hook for Bash: blocks dangerous commands even when permissions would allow them.
# Exit 2 = block (stderr is shown to Claude). Exit 0 = no decision (normal permission flow).
# Requires: jq
set -uo pipefail

INPUT="$(cat)"
CMD="$(printf '%s' "$INPUT" | jq -r '.tool_input.command // ""' 2>/dev/null)" || {
  echo "guard-bash: could not parse hook input; blocking to be safe." >&2
  exit 2
}

block() {
  echo "BLOCKED by guard-bash: $1" >&2
  echo "If this is genuinely needed, ask the human to run it manually." >&2
  exit 2
}

# Normalize whitespace for matching.
C="$(printf '%s' "$CMD" | tr -s '[:space:]' ' ')"

# --- Destructive filesystem operations ---
echo "$C" | grep -Eq 'rm +(-[a-zA-Z]*[rf][a-zA-Z]* +)+(/|~|\$HOME|\*|\.)( |$)' && block "recursive delete of root, home, or the whole project"
echo "$C" | grep -Eq '(^| )(mkfs|dd +if=|shred )' && block "disk-level destructive command"
echo "$C" | grep -Eq 'chmod +(-R +)?777' && block "chmod 777"

# --- Remote code execution / piping the internet into a shell ---
echo "$C" | grep -Eq '(curl|wget)[^|]*\| *(sudo +)?(ba|z)?sh' && block "piping a download into a shell"

# --- Git safety ---
echo "$C" | grep -Eq 'git +push.*(--force|-f( |$)|--force-with-lease)' && block "force push"
echo "$C" | grep -Eq 'git +push +[^ ]+ +(main|master|production)( |$)' && block "direct push to a protected branch"
echo "$C" | grep -Eq 'git +reset +--hard +origin' && block "hard reset to remote"
echo "$C" | grep -Eq 'git +(filter-branch|filter-repo)' && block "history rewrite"
echo "$C" | grep -Eq 'git +commit.*--no-verify' && block "skipping commit hooks"

# --- Production / remote infrastructure ---
echo "$C" | grep -Eq '(^| |;|&&)(ssh|scp|rsync|sftp) ' && block "remote server access (deploys go through GitHub Actions)"
echo "$C" | grep -Eq 'terraform +(apply|destroy)' && block "terraform apply/destroy"
echo "$C" | grep -Eq 'kubectl +(delete|apply|edit|scale)' && block "kubectl mutation"
echo "$C" | grep -Eq 'docker +(push|system +prune|volume +rm|volume +prune)' && block "docker push/prune"
echo "$C" | grep -Eq 'docker +compose.*down +.*-v' && block "docker compose down with volumes"
echo "$C" | grep -Eq '(^| )(sudo|su) ' && block "privilege escalation"

# --- Secrets ---
echo "$C" | grep -Eq '(cat|less|more|head|tail|grep|bat|cp|base64)[^;|&]*(\.env($|[^.a-z])|\.env\.[a-z]+|\.pem|id_rsa|id_ed25519|\.ssh/|\.aws/credentials)' \
  && ! echo "$C" | grep -q '\.env\.example' && block "reading secret files"
echo "$C" | grep -Eq '(^| )(printenv|env)( *$| *\|)' && block "dumping environment variables"

# --- Database destruction ---
echo "$C" | grep -Eiq '(drop +(database|table|schema)|truncate +table)' && block "destructive SQL"

exit 0
