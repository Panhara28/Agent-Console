#!/usr/bin/env bash
# Posts a Claude review report as one PR comment. Exits non-zero, which fails the job, when
# the report is missing or empty, or when posting fails.
#
# The report is untrusted: it can quote PR content. It only ever travels through env vars and
# files, is never evaluated, and this script never prints it.
#
# Env: REVIEW_NAME, PR_NUMBER, HEAD_SHA, RUN_URL, GH_REPO, GH_TOKEN
#      STRUCTURED_OUTPUT  {"status": "completed"|"incomplete", "report": "<markdown>"}
#      FILES_READ, FILES_TOTAL  from claude-review-coverage.sh
set -euo pipefail

# GitHub rejects comments over 65536 characters.
MAX_REPORT_CHARS=60000
ZERO_WIDTH_SPACE=$'​'

body="$(mktemp)"
trap 'rm -f "$body"' EXIT

post() {
  if ! gh pr comment "$PR_NUMBER" --body-file "$body"; then
    echo "::error::${REVIEW_NAME}: could not post the comment."
    exit 1
  fi
}

# Anything that is not an object with a non-blank string report counts as missing.
report="$(jq -r --argjson max "$MAX_REPORT_CHARS" '
  .report | strings | select(test("\\S"))
  | if length > $max then .[:$max] + "\n\n_(Report cut at \($max) characters.)_" else . end
' <<< "${STRUCTURED_OUTPUT:-}" 2> /dev/null)" || report=""

if [ -z "$report" ]; then
  {
    echo "## ${REVIEW_NAME}: no report"
    echo
    echo "Claude returned no report for commit ${HEAD_SHA}, so this commit has **not** been reviewed. This check fails. See the [workflow run](${RUN_URL})."
  } > "$body"
  echo "::error::${REVIEW_NAME}: the report is missing or empty."
  post
  exit 1
fi

status="$(jq -r '.status | strings' <<< "$STRUCTURED_OUTPUT")"
[[ "${FILES_READ:-}" =~ ^[0-9]+$ ]] || FILES_READ="?"
[[ "${FILES_TOTAL:-}" =~ ^[0-9]+$ ]] || FILES_TOTAL="?"
coverage="read ${FILES_READ} of ${FILES_TOTAL} changed files"

incomplete=""
if [ "$status" != "completed" ] || [ "$FILES_READ" = "?" ] || [ "$FILES_READ" != "$FILES_TOTAL" ]; then
  incomplete=1
  echo "::warning::${REVIEW_NAME}: incomplete, ${coverage}."
fi

{
  echo "## ${REVIEW_NAME}"
  echo
  echo "Reviewed commit ${HEAD_SHA}: ${coverage}. ([workflow run](${RUN_URL}))"
  echo
  if [ -n "$incomplete" ]; then
    echo "> [!WARNING]"
    echo "> This review is incomplete. Files that were not read have not been fully reviewed."
    echo
  fi
  # A zero-width space after "@" keeps quoted PR content from notifying people.
  printf '%s\n' "${report//@/@${ZERO_WIDTH_SPACE}}"
} > "$body"
post
