#!/usr/bin/env bash
# Tests for the scripts inside the two Claude review workflows, with a stub gh. Run: .github/scripts/claude-review.test.sh
set -uo pipefail

workflows="$(cd "$(dirname "${BASH_SOURCE[0]}")/../workflows" && pwd)"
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

# Prints the run: | block of the step with this name.
run_block() { # run_block <workflow file> <step name>
  awk -v step="      - name: $2" '
    /^      - / || /^  [^ ]/ { in_step = ($0 == step); in_run = 0 }
    in_run { sub(/^ {10}/, ""); print }
    in_step && /^        run: \|$/ { in_run = 1 }
  ' "$workflows/$1"
}
for script in "coverage:Count the changed files Claude read" "post:Post the report" \
  "credentials:Check that git has no stored credentials"; do
  run_block security.yml "${script#*:}" > "$tmp/${script%%:*}.sh"
  run_block claude-code-review.yml "${script#*:}" > "$tmp/other.sh"
  check "${script%%:*} script: found" [ -s "$tmp/${script%%:*}.sh" ]
  check "${script%%:*} script: same in both workflows" cmp -s "$tmp/${script%%:*}.sh" "$tmp/other.sh"
done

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

run_post() { # run_post <structured output> <read> <total> [analysis result]; sets $code
  : > "$POSTED"
  STRUCTURED_OUTPUT="$1" FILES_READ="$2" FILES_TOTAL="$3" ANALYSIS_RESULT="${4-success}" \
    bash -e "$tmp/post.sh" > "$tmp/log" 2>&1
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

for result in failure cancelled skipped ''; do
  run_post '{"status":"completed","report":"All good"}' '' '' "$result"
  check "analysis job '$result' with a report: fails" [ "$code" -ne 0 ]
  check "analysis job '$result' with a report: still posts it" has "All good" posted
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

long="$(head -c 70000 /dev/zero | tr '\0' '@')"
run_post "{\"status\":\"completed\",\"report\":\"$long\"}" 3 3
check "long report: passes" [ "$code" -eq 0 ]
check "long report: fits in a comment" [ "$(jq -Rs length "$POSTED")" -lt 65536 ]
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
  GITHUB_OUTPUT="$tmp/output" bash -e "$tmp/coverage.sh"
check "coverage: counts changed files that were opened" has "read=1" output
check "coverage: leaves deleted files out of the total" has "total=2" output

# Credentials check, in the same repo. Global and system config are left out.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
credentials() { # sets $code
  REPO=o/r bash -e "$tmp/credentials.sh" > "$tmp/log" 2>&1
  code=$?
}
git remote add origin https://github.com/o/r.git
credentials
check "credentials: none, passes" [ "$code" -eq 0 ]

git remote set-url origin https://x-access-token:dummy-token@github.com/o/r.git
credentials
check "credentials: token in the remote URL, fails" [ "$code" -ne 0 ]
check "credentials: does not print the token" lacks "dummy-token" log

git remote set-url origin https://dummy-token@github.com/o/r.git
credentials
check "credentials: token as the URL user name, fails" [ "$code" -ne 0 ]

# The action's helper: answers from GH_TOKEN, so it has nothing without one.
git remote set-url origin https://x-access-token@github.com/o/r.git
# shellcheck disable=SC2016 # expanded by the helper
git config credential.https://github.com.helper '!f() { [ -n "$GH_TOKEN" ] || exit 0; echo username=x; echo "password=$GH_TOKEN"; }; f'
(unset GH_TOKEN && credentials && exit "$code")
check "credentials: helper without a token, passes" [ $? -eq 0 ]
GH_TOKEN=dummy-token credentials
check "credentials: helper with a token, fails" [ "$code" -ne 0 ]
git config --unset credential.https://github.com.helper

for scope in https://x-access-token@github.com https://github.com/o/r.git; do
  git config "credential.$scope.helper" '!f() { echo username=x-access-token; echo password=dummy-token; }; f'
  [ "$scope" = https://github.com/o/r.git ] && git config credential.useHttpPath true
  credentials
  check "credentials: helper only for $scope, fails" has "credential-helper" log
  git config --unset "credential.$scope.helper"
done

# actions/checkout v6 keeps its header in a file that the repo config includes.
git config --file "$tmp/included" http.https://github.com/.extraheader "AUTHORIZATION: basic dummy"
git config include.path "$tmp/included"
credentials
check "credentials: checkout header in an included file, fails" [ "$code" -ne 0 ]
git config --unset include.path

credentials
check "credentials: none again, passes" [ "$code" -eq 0 ]
echo "[broken" >> .git/config
credentials
check "credentials: git can't read its config, fails" [ "$code" -ne 0 ]

# shellcheck disable=SC2016 # literal text
for workflow in security.yml claude-code-review.yml; do
  check "$workflow: blanks the GitHub token for Claude" \
    grep -qF 'settings: '"'"'{"env":{"GH_TOKEN":"","GITHUB_TOKEN":""}}'"'" "$workflows/$workflow"
done

echo
if [ "$failures" -gt 0 ]; then
  echo "$failures failed."
  exit 1
fi
echo "All tests passed."
