#!/usr/bin/env bash
# Tests for the Claude review scripts, with a stub gh. Run: .github/scripts/claude-review.test.sh
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failures=0

check() { # check <description> <command...>
  local description="$1"
  shift
  if "$@"; then echo "ok   - $description"; else echo "FAIL - $description"; failures=$((failures + 1)); fi
}
has() { grep -qF -- "$1" "$tmp/$2"; }
lacks() { ! has "$@"; }

mkdir "$tmp/bin"
cat > "$tmp/bin/gh" <<'STUB'
#!/usr/bin/env bash
[ "$1 $2 $3 $4" = "pr comment 7 --body-file" ] || exit 2
cp "$5" "$POSTED"
exit "${GH_EXIT:-0}"
STUB
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH" POSTED="$tmp/posted"
export REVIEW_NAME="Test review" PR_NUMBER=7 HEAD_SHA=abc123 RUN_URL=https://example.invalid/run

run_post() { # run_post <structured output> <read> <total>; sets $code
  : > "$POSTED"
  STRUCTURED_OUTPUT="$1" FILES_READ="$2" FILES_TOTAL="$3" "$here/post-claude-review.sh" > "$tmp/log" 2>&1
  code=$?
}

run_post '{"status":"completed","report":"All good"}' 3 3
check "complete report: passes" [ "$code" -eq 0 ]
check "complete report: posts the report" has "All good" posted
check "complete report: names the commit" has "Reviewed commit abc123" posted
check "complete report: shows the coverage" has "read 3 of 3 changed files" posted
check "complete report: no warning" lacks "::warning::" log

run_post '{"status":"completed","report":"Partial"}' 1 3
check "unread files: passes" [ "$code" -eq 0 ]
check "unread files: warns in the log" has "::warning::Test review: incomplete, read 1 of 3" log
check "unread files: warns in the comment" has "This review is incomplete" posted

run_post '{"status":"incomplete","report":"Stopped early"}' 3 3
check "status incomplete: passes with a warning" has "::warning::" log

for bad in '' '{}' 'not json' '[]' '"text"' '{"status":"completed","report":""}' \
  '{"status":"completed","report":" \n\t "}' '{"status":"completed","report":null}'; do
  run_post "$bad" 3 3
  check "no report (${bad:-unset}): fails" [ "$code" -ne 0 ]
  check "no report (${bad:-unset}): says so on the PR" has "has **not** been reviewed" posted
done

GH_EXIT=1 run_post '{"status":"completed","report":"All good"}' 3 3
check "posting fails: fails" [ "$code" -ne 0 ]

# shellcheck disable=SC2016 # the point is that these are not expanded
run_post '{"status":"completed","report":"$(touch pwned) `touch pwned` @someone\n::error::fake"}' 3 3
# shellcheck disable=SC2016
check "untrusted report: posted literally" has '$(touch pwned) `touch pwned`' posted
check "untrusted report: nothing executed" [ ! -e pwned ]
check "untrusted report: no mention" lacks "@someone" posted
check "untrusted report: not in the job log" lacks "fake" log

long="$(head -c 70000 /dev/zero | tr '\0' 'x')"
run_post "{\"status\":\"completed\",\"report\":\"$long\"}" 3 3
check "long report: passes" [ "$code" -eq 0 ]
check "long report: fits in a comment" [ "$(wc -c < "$POSTED")" -lt 65536 ]
check "long report: says it was cut" has "Report cut at 60000" posted

# Coverage, against a small repo: a and b changed, c only read, d deleted.
repo="$tmp/repo"
git init -q -b main "$repo"
git -C "$repo" config user.email test@example.invalid
git -C "$repo" config user.name test
cd "$repo" || exit 1
touch a c d && git add . && git commit -qm base && git update-ref refs/remotes/origin/main HEAD
echo 1 > a && echo 1 > "b é" && git rm -q d && git add . && git commit -qm head
cat > "$tmp/log.json" <<JSON
[{"type":"system","subtype":"init"},
 {"type":"assistant","message":{"content":[
   {"type":"text","text":"I read everything"},
   {"type":"tool_use","name":"Read","input":{"file_path":"$repo/b é"}},
   {"type":"tool_use","name":"Read","input":{"file_path":"$repo/b é"}},
   {"type":"tool_use","name":"Grep","input":{"path":"$repo/a"}},
   {"type":"tool_use","name":"Read","input":{"file_path":"$repo/c"}}]}}]
JSON
: > "$tmp/output"
EXECUTION_FILE="$tmp/log.json" BASE_REF=main HEAD_SHA="$(git rev-parse HEAD)" GITHUB_WORKSPACE="$repo" \
  GITHUB_OUTPUT="$tmp/output" "$here/claude-review-coverage.sh"
check "coverage: counts changed files that were opened" has "read=1" output
check "coverage: leaves deleted files out of the total" has "total=2" output

echo
if [ "$failures" -gt 0 ]; then
  echo "$failures failed."
  exit 1
fi
echo "All tests passed."
