#!/usr/bin/env bash
# Tests for the scripts inside the Claude review, fork guard and restart workflows, with a stub gh. Run: .github/scripts/claude-review.test.sh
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
json() { jq -e "$2" "$1" > /dev/null; } # json <file> <filter>

# Prints the run: | block of the step with this name.
run_block() { # run_block <workflow file> <step name>
  awk -v step="      - name: $2" '
    /^      - / || /^  [^ ]/ { in_step = ($0 == step); in_run = 0 }
    in_run { sub(/^ {10}/, ""); print }
    in_step && /^        run: \|$/ { in_run = 1 }
  ' "$workflows/$1"
}
for script in "prepare:Prepare the read check" "coverage:Count the changed files Claude read" "post:Post the report" \
  "credentials:Check that git has no stored credentials"; do
  run_block security.yml "${script#*:}" > "$tmp/${script%%:*}.sh"
  run_block claude-code-review.yml "${script#*:}" > "$tmp/other.sh"
  check "${script%%:*} script: found" [ -s "$tmp/${script%%:*}.sh" ]
  check "${script%%:*} script: same in both workflows" cmp -s "$tmp/${script%%:*}.sh" "$tmp/other.sh"
done

mkdir "$tmp/bin"
cat > "$tmp/bin/gh" <<'STUB'
#!/usr/bin/env bash
# Answers only the calls the workflows make. Anything else is an error.
case "$*" in
  "pr comment 7 --body-file "*)
    cp "$5" "$POSTED"
    exit "${GH_EXIT:-0}" ;;
  "api repos/o/r/pulls/7 --jq "*)
    [ -z "${API_EXIT:-}" ] || exit "$API_EXIT"
    # PR_LATER answers every call after the first.
    if [ -n "${PR_LATER:-}" ]; then
      [ ! -f "$RUNS/pr.calls" ] || PR="$PR_LATER"
      touch "$RUNS/pr.calls"
    fi
    jq -r "$4" <<< "$PR" ;;
  "api repos/o/r/actions/workflows/"*"/runs?event=pull_request&head_sha=${SHA:-}&per_page=100")
    workflow="${2#*/workflows/}"
    workflow="${workflow%%/*}"
    echo x >> "$RUNS/$workflow.calls"
    # <workflow>.1 answers the first call, and so on. Without one: <workflow>.
    file="$RUNS/$workflow.$(wc -l < "$RUNS/$workflow.calls" | tr -d ' ')"
    [ -f "$file" ] || file="$RUNS/$workflow"
    cat "$file" ;;
  "api --silent -X POST repos/o/r/actions/runs/"*"/rerun")
    echo "$5" >> "$RUNS/restarted"
    exit "${RERUN_EXIT:-0}" ;;
  *) exit 2 ;;
esac
STUB
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH" POSTED="$tmp/posted"
export GH_REPO=o/r PR='{"base":{"ref":"main"}}' REVIEWED_BASE=main REQUIRED_BASE="" CHECK_VERDICT=""
export REVIEW_NAME="Test review" PR_NUMBER=7 HEAD_SHA=abc123 RUN_URL=https://example.invalid/run

# The required files are all read unless a test sets these.
export REQUIRED_READ=2 REQUIRED_TOTAL=2 UNREAD_REQUIRED='[]'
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
check "long report: says it was cut" has "Report cut at 45000" posted

# Required files.
good='{"status":"completed","report":"All good"}'
REQUIRED_READ=0 REQUIRED_TOTAL=0 run_post "$good" 1 1
check "no required files: passes" [ "$code" -eq 0 ]
# shellcheck disable=SC2016 # literal text
REQUIRED_READ=1 REQUIRED_TOTAL=3 UNREAD_REQUIRED='["apps/api/src/a.ts","deploy/x` @someone\n# b"]' run_post "$good" 3 5
check "required file unread: fails" [ "$code" -ne 0 ]
check "required file unread: says so in the log" has "::error::Test review: read 1 of 3 required files" log
check "required file unread: still posts the report" has "All good" posted
# shellcheck disable=SC2016
check "required file unread: lists it" has '- `apps/api/src/a.ts`' posted
# shellcheck disable=SC2016
check "required file unread: odd name can't leave its code span" has '- `deploy/x? @someone?# b`' posted
REQUIRED_READ='' REQUIRED_TOTAL='' UNREAD_REQUIRED='' run_post "$good" 3 3
check "required counts missing: fails" [ "$code" -ne 0 ]
REQUIRED_READ=$'1\n::error::fake' REQUIRED_TOTAL=2 run_post "$good" 3 3
check "required counts malformed: fails" [ "$code" -ne 0 ]
check "required counts malformed: not printed" lacks "fake" log

# The read check, against a small repo.
repo="$tmp/repo"
git init -q -b main "$repo"
repo="$(cd "$repo" && pwd -P)"
git -C "$repo" config user.email test@example.invalid
git -C "$repo" config user.name test
cd "$repo" || exit 1
mkdir -p apps/api/src && touch apps/api/src/gone.ts && git add . && git commit -qm base
git update-ref refs/remotes/origin/main HEAD
git rm -q apps/api/src/gone.ts
for file in apps/api/src/a.ts "apps/api/src/[b] c.ts" apps/api/prisma/m.sql packages/shared/src/c.ts .github/workflows/w.yml \
  .github/scripts/s.sh .claude/settings.json deploy/d.yml \
  apps/web/app/page.tsx apps/web/lib/l.ts apps/web/components/b.tsx apps/web/public/logo.svg packages/shared/i.png \
  apps/web/public/i.png apps/web/app/f.woff2 apps/api/prisma/migrations/migration_lock.toml \
  README.md pnpm-lock.yaml src/x.ts docs/apps/api/src/y.ts CLAUDE.md; do
  mkdir -p "$(dirname "$file")" && echo 1 > "$file"
done
git add . && git commit -qm head
HEAD_SHA="$(git rev-parse HEAD)"
export HEAD_SHA BASE_REF=main GITHUB_WORKSPACE="$repo" RUNNER_TEMP="$tmp/runner" EXECUTION_FILE="$tmp/execution.json"
prepare() { # runs the prepare step afresh for HEAD; sets $code
  HEAD_SHA="$(git rev-parse HEAD)"
  rm -rf "$RUNNER_TEMP" && mkdir "$RUNNER_TEMP"
  GITHUB_OUTPUT="$tmp/prepared" bash -e "$tmp/prepare.sh" > "$tmp/log" 2>&1
  code=$?
  CHECKSUM="$(sed -n 's/^checksum=//p' "$tmp/prepared" | tail -1)"
  export CHECKSUM
}
prepare
check "prepare: passes" [ "$code" -eq 0 ]
files="$RUNNER_TEMP/read-check/files.json"
jq -r '.[] | select(.required) | .path' "$files" | LC_ALL=C sort > "$tmp/required"
check "required: exactly the files under the required folders, minus the exceptions" cmp -s "$tmp/required" <(printf '%s\n' .claude/settings.json \
  .github/scripts/s.sh .github/workflows/w.yml apps/api/prisma/m.sql "apps/api/src/[b] c.ts" apps/api/src/a.ts \
  apps/web/app/page.tsx apps/web/components/b.tsx apps/web/lib/l.ts apps/web/public/logo.svg deploy/d.yml \
  packages/shared/i.png packages/shared/src/c.ts)
required() { jq -e --arg path "$1" 'any(.[]; .path == $path and .required)' "$files" > /dev/null; }
exempt() { jq -e --arg path "$1" 'any(.[]; .path == $path and (.required | not))' "$files" > /dev/null; }
check "apps/web/app: required" required apps/web/app/page.tsx
check "apps/web/lib: required" required apps/web/lib/l.ts
check "a new folder, apps/web/components: required" required apps/web/components/b.tsx
check "SVG: required" required apps/web/public/logo.svg
check "exception: font under apps" exempt apps/web/app/f.woff2
check "exception: image under apps" exempt apps/web/public/i.png
check "exception: migration_lock.toml" exempt apps/api/prisma/migrations/migration_lock.toml
check "changed files: the others are counted, deleted files aren't" [ "$(jq length "$files")" -eq 21 ]

# Writes one Read call and its result as log lines.
id=0
read_text() { # read_text <path> <start> <lines> <total> [parent tool id]
  id=$((id + 1))
  jq -nc --arg id "t$id" --arg path "$repo/$1" --argjson start "$2" --argjson lines "$3" --argjson total "$4" --arg parent "${5:-}" '
    ($parent | if . == "" then null else . end) as $parent
    | {type: "assistant", parent_tool_use_id: $parent, message: {content: [{type: "tool_use", id: $id, name: "Read", input: {file_path: $path}}]}},
      {type: "user", parent_tool_use_id: $parent, message: {content: [{type: "tool_result", tool_use_id: $id}]},
       tool_use_result: {type: "text", file: {filePath: $path, startLine: $start, numLines: $lines, totalLines: $total}}}'
}
read_other() { # read_other <path> <is_error> <tool_use_result as JSON>
  id=$((id + 1))
  jq -nc --arg id "t$id" --arg path "$repo/$1" --argjson error "$2" --argjson result "$3" '
    {type: "assistant", message: {content: [{type: "tool_use", id: $id, name: "Read", input: {file_path: $path}}]}},
    {type: "user", message: {content: [{type: "tool_result", tool_use_id: $id, is_error: $error}]}, tool_use_result: $result}'
}
count() { # count < log lines; fills $tmp/output
  jq -s . > "$EXECUTION_FILE"
  : > "$tmp/output"
  GITHUB_OUTPUT="$tmp/output" bash -e "$tmp/coverage.sh" > "$tmp/log" 2>&1
}
unread() { grep '^unread_required=' "$tmp/output" | cut -d= -f2- | jq -e --arg path "$1" 'index([$path]) != null' > /dev/null; }
was_read() { ! unread "$1"; }

{
  echo '{"type":"system","subtype":"init"}'
  read_text apps/api/src/a.ts 1 10 30
  read_text apps/api/src/a.ts 21 10 30
  read_text apps/api/src/a.ts 11 10 30
  read_text "apps/api/src/[b] c.ts" 1 1 1
  read_text apps/api/prisma/m.sql 1 10 30
  read_text apps/api/prisma/m.sql 12 19 30
  read_text packages/shared/src/c.ts 1 1 1 parent-task
  read_text .claude/settings.json 1 1 1
  read_other .github/workflows/w.yml true '"Error: denied"'
  read_other packages/shared/i.png false '{"type":"image","file":{"type":"image/png"}}'
  read_text README.md 1 1 1
  read_text not/changed.ts 1 1 1
  echo '{"type":"assistant","message":{"content":[{"type":"text","text":"I read deploy/d.yml"}]}}'
} > "$tmp/lines"
count < "$tmp/lines"
check "read in parts that cover the file: read" was_read apps/api/src/a.ts
check "name with a space and brackets: read" was_read "apps/api/src/[b] c.ts"
check "image: read" was_read packages/shared/i.png
check "read with a gap: unread" unread apps/api/prisma/m.sql
check "read by a subagent: unread" unread packages/shared/src/c.ts
check "failed read: unread" unread .github/workflows/w.yml
check "only claimed: unread" unread deploy/d.yml
check "the base branch's copy of .claude: unread" unread .claude/settings.json
check "counts: changed files" grep -qx "read=4" "$tmp/output"
check "counts: total" grep -qx "total=21" "$tmp/output"
check "counts: required read" grep -qx "required_read=3" "$tmp/output"
check "counts: required total" grep -qx "required_total=13" "$tmp/output"

# The hook reads the session transcript, which uses other key names.
gate() { # gate < log lines; fills $tmp/decision
  jq -c 'if has("tool_use_result") then .toolUseResult = .tool_use_result | del(.tool_use_result) else . end' > "$tmp/transcript.jsonl"
  jq -nc --arg path "$tmp/transcript.jsonl" '{transcript_path: $path}' | bash "$RUNNER_TEMP/read-check/gate.sh" > "$tmp/decision"
}
gate < "$tmp/lines"
check "hook: refuses the report while files are unread" \
  json "$tmp/decision" '.hookSpecificOutput.permissionDecision == "deny" and (.hookSpecificOutput.permissionDecisionReason | contains("deploy/d.yml") and contains(".claude-pr/.claude/settings.json") and (contains("a.ts") | not))'
gate < "$tmp/lines" && gate < "$tmp/lines"
check "hook: refuses a third time" [ -s "$tmp/decision" ]
gate < "$tmp/lines"
check "hook: then lets the report through" [ ! -s "$tmp/decision" ]
rm "$RUNNER_TEMP/read-check/refused"

while IFS= read -r path; do read_text "$path" 1 1 1; done < <(jq -r '.[] | select(.required) | .open' "$files") > "$tmp/lines"
count < "$tmp/lines"
check "all required files read: none unread" grep -qx 'unread_required=\[\]' "$tmp/output"
gate < "$tmp/lines"
check "all required files read: the hook accepts the report" [ ! -s "$tmp/decision" ]

echo "[]" > "$files"
count < "$tmp/lines"
check "read check changed while Claude ran: fails" [ $? -ne 0 ]

prepare
mv "$RUNNER_TEMP/read-check/gate.sh" "$tmp/gate" && echo >> "$RUNNER_TEMP/read-check/unread.jq" && tail -n +2 "$tmp/gate" > "$RUNNER_TEMP/read-check/gate.sh"
count < "$tmp/lines"
check "hook changed while Claude ran: fails" [ $? -ne 0 ]
check "hook changed while Claude ran: says so" has "files changed while Claude ran" log

# Ways to hide a file from the read check.
prepare
git tag v1
count < "$tmp/lines"
check "a tag appears while Claude runs: fails" [ $? -ne 0 ]
check "a tag appears while Claude runs: says so" has "A git tag appeared" log
git tag origin/main && git tag origin/HEAD
prepare
check "tags named like the base branch: the files are still required" required deploy/d.yml
check "tags named like the base branch: removed" [ -z "$(git tag -l)" ]
attempt() { # attempt: commits the working tree, runs prepare, and goes back
  git add -A && git commit -qm attempt && prepare
  git reset -q --hard HEAD~1
}
mkdir lib && git mv apps/api/src lib/api && ln -s ../../lib/api apps/api/src && git mv deploy lib/deploy && ln -s lib/deploy deploy
attempt
check "directories turned into links: fails" [ "$code" -ne 0 ]
check "directories turned into links: names them" has 'submodules: ["apps/api/src","deploy"]' log
mkdir -p lib && git mv apps/api lib/app && ln -s ../lib/app apps/api
attempt
check "a link above a required path: fails" [ "$code" -ne 0 ]
ln -s ../CLAUDE.md deploy/run.sh
attempt
check "a link to a file: fails" [ "$code" -ne 0 ]
printf '[submodule "x"]\n\tpath = packages/shared/src/x\n\turl = https://example.invalid/x\n\tignore = all\n' > .gitmodules
git update-index --add --cacheinfo "160000,$(git rev-parse HEAD),packages/shared/src/x" && mkdir -p packages/shared/src/x
git add .gitmodules && git commit -qm attempt && prepare && git reset -q --hard HEAD~1
check "a submodule that .gitmodules hides: fails" [ "$code" -ne 0 ]
check "a submodule that .gitmodules hides: names it" has 'submodules: ["packages/shared/src/x"]' log
echo 1 > .github/scripts/run.pdf && echo 1 > deploy/run.ICO
attempt
check "a script with a document's extension: required" required .github/scripts/run.pdf
check "a deploy file with an icon's extension: required" required deploy/run.ICO
for name in "s.sh " $'s.sh\n' $'s\t.sh' "s é.sh" $'s\n::error::x' 's`.sh'; do
  echo 1 > "deploy/$name"
  attempt
  check "odd name $(printf %q "$name"): fails" [ "$code" -ne 0 ]
  check "odd name $(printf %q "$name"): one log line" [ "$(grep -c . "$tmp/log")" -eq 1 ]
done

# Credentials check, in the same repo. Global and system config are left out.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
credentials() { # sets $code
  REPO=o/r bash -e "$tmp/credentials.sh" > "$tmp/log" 2>&1
  code=$?
}
git config remote.origin.url https://github.com/o/r.git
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

# shellcheck disable=SC2016 # jq and literal text
for workflow in security.yml claude-code-review.yml; do
  # The settings block is JSON.
  awk '/^          settings: \|$/ { on = 1; next } on && !/^            / { exit } on' "$workflows/$workflow" > "$tmp/settings"
  check "$workflow: blanks the GitHub token for Claude" json "$tmp/settings" '.env == {GH_TOKEN: "", GITHUB_TOKEN: ""}'
  check "$workflow: runs the hook before the report" \
    json "$tmp/settings" '.hooks.PreToolUse[0] | .matcher == "StructuredOutput" and .hooks[0].command == "bash \"$RUNNER_TEMP/read-check/gate.sh\""'
done

# The verdict.
verdict() { # verdict <verdict JSON> <findings JSON>; sets $code
  CHECK_VERDICT=true run_post '{"status":"completed","report":"The report","verdict":'"$1"',"findings":'"$2"'}' 3 3
}
# shellcheck disable=SC2016 # literal backticks
finding() { echo '{"severity":"'"$1"'","title":"A `title`","location":"a.ts:1"}'; }
verdict '"PASS"' '[]'
check "verdict PASS: passes" [ "$code" -eq 0 ]
verdict '"PASS_WITH_NOTES"' "[$(finding MEDIUM),$(finding LOW),$(finding INFO)]"
check "lesser findings: pass" [ "$code" -eq 0 ]
for severity in HIGH CRITICAL; do
  verdict '"PASS"' "[$(finding LOW),$(finding "$severity")]"
  check "$severity finding with verdict PASS: fails" [ "$code" -ne 0 ]
  for file in log posted; do
    check "$severity finding: says what to do ($file)" \
      has "Read the report, then fix the problem or explain the false positive in a new commit. Do not just re-run this check." "$file"
  done
  check "$severity finding: is listed" has "- $severity: \`A ?title? (a.ts:1)\`" posted
  check "$severity finding: still posts the report" has "The report" posted
done
verdict '"BLOCK"' '[]'
check "verdict BLOCK without findings: fails" [ "$code" -ne 0 ]
for bad in 'null|[]' '"pass"|[]' '"PASS"|null' '"PASS"|{}' '"PASS"|["HIGH"]' '"PASS"|[{"title":"x"}]' '"PASS"|[{"severity":"high"}]'; do
  verdict "${bad%%|*}" "${bad#*|}"
  check "invalid verdict $bad: fails" [ "$code" -ne 0 ]
  check "invalid verdict $bad: says so" has "no valid verdict" log
done
CHECK_VERDICT=true run_post '{"status":"completed","report":"x"}' 3 3
check "no verdict at all: fails" [ "$code" -ne 0 ]
two='{"status":"completed","report":"x","verdict":"PASS","findings":[]}'
CHECK_VERDICT=true run_post "$two ${two/PASS/BLOCK}" 3 3
check "two outputs: fails" [ "$code" -ne 0 ]
run_post '{"status":"completed","report":"x"}' 3 3
check "code review, no verdict: passes" [ "$code" -eq 0 ]

# The base branch.
ok='{"status":"completed","report":"The report"}'
REVIEWED_BASE=other run_post "$ok" 3 3
check "base changed during the review: fails" [ "$code" -ne 0 ]
check "base changed during the review: still posts the report" has "The report" posted
REVIEWED_BASE="" PR='{"base":{"ref":""}}' run_post "$ok" 3 3
check "base unknown: fails" [ "$code" -ne 0 ]
API_EXIT=1 run_post "$ok" 3 3
check "base lookup fails: fails" [ "$code" -ne 0 ]
REVIEWED_BASE=other PR='{"base":{"ref":"other"}}' REQUIRED_BASE=main run_post "$ok" 3 3
check "PR to another branch, security review: fails" [ "$code" -ne 0 ]
REVIEWED_BASE=other PR='{"base":{"ref":"other"}}' run_post "$ok" 3 3
check "PR to another branch, code review: passes" [ "$code" -eq 0 ]
REQUIRED_BASE=main run_post "$ok" 3 3
check "PR to main, security review: passes" [ "$code" -eq 0 ]

# Fork guard.
run_block fork-guard.yml "Check where the PR comes from" > "$tmp/guard.sh"
check "fork guard: found" [ -s "$tmp/guard.sh" ]
guard() { # guard <PR JSON>; sets $code
  PR="$1" REPO=o/r REPO_ID="${REPO_ID-12}" bash -e "$tmp/guard.sh" > "$tmp/log" 2>&1
  code=$?
}
guard '{"head":{"repo":{"id":12}}}'
check "fork guard, PR from this repo: passes" [ "$code" -eq 0 ]
guard '{"head":{"repo":{"id":123}}}'
check "fork guard, PR from a fork: fails" [ "$code" -ne 0 ]
check "fork guard, PR from a fork: says why" has "external PR: needs manual review" log
guard '{"head":{"repo":null}}'
check "fork guard, deleted fork: fails" [ "$code" -ne 0 ]
REPO_ID="" guard '{"head":{"repo":null}}'
check "fork guard, no ids at all: fails" [ "$code" -ne 0 ]
API_EXIT=1 guard '{"head":{"repo":{"id":12}}}'
check "fork guard, lookup fails: fails" [ "$code" -ne 0 ]

# Restarting the reviews.
run_block restart-reviews.yml "Re-run the reviews of the current commit" > "$tmp/restart.sh"
check "restart: found" [ -s "$tmp/restart.sh" ]
export RUNS="$tmp/runs" SHA=1111111111111111111111111111111111111111
other_sha=2222222222222222222222222222222222222222
runs() { # runs <file> <id:run_number:status:sha:PR numbers[:head repo id]>...
  local file="$1"
  shift
  jq -n '{workflow_runs: [$ARGS.positional[] | split(":") | {id: (.[0] | tonumber), run_number: (.[1] | tonumber),
    status: .[2], head_sha: .[3], event: "pull_request", head_repository: {id: (.[5] // "12" | tonumber)}, pull_requests: (.[4] | split(",") | map({number: tonumber}))}]}' --args "$@" > "$RUNS/$file"
}
restart() { # sets $code; $RUNS/restarted has the re-run calls
  rm -f "$RUNS"/*.calls "$RUNS/restarted"
  touch "$RUNS/restarted"
  PR="${PR_HEAD-"{\"head\":{\"sha\":\"$SHA\"}}"}" REPO=o/r REPO_ID=12 POLL_SECONDS=0 bash -e "$tmp/restart.sh" > "$tmp/log" 2>&1
  code=$?
}
restarted() { [ "$(tr '\n' ' ' < "$RUNS/restarted")" = "$1" ]; }
both="repos/o/r/actions/runs/12/rerun repos/o/r/actions/runs/22/rerun "
mkdir "$RUNS"
runs security.yml "11:1:completed:$SHA:7" "12:2:completed:$SHA:7" "13:3:completed:$other_sha:7"
runs claude-code-review.yml "22:5:completed:$SHA:7"
restart
check "restart: passes" [ "$code" -eq 0 ]
check "restart: only the newest run of each review, for this commit" restarted "$both"
runs security.yml.1 "12:2:in_progress:$SHA:7"
restart
check "restart: waits for a run that is still going" restarted "$both"
rm "$RUNS/security.yml.1"
runs security.yml "12:2:completed:$SHA:7" "14:4:completed:$SHA::99" "15:5:completed:$SHA:7:99"
restart
check "restart: leaves out a fork's runs of the same commit" restarted "$both"
PR_LATER="{\"head\":{\"sha\":\"$other_sha\"}}" restart
check "new commit meanwhile: passes" [ "$code" -eq 0 ]
check "new commit meanwhile: restarts nothing" restarted ""
PR_LATER='{"head":{"sha":""}}' restart
check "commit lookup fails meanwhile: fails" [ "$code" -ne 0 ]
check "commit lookup fails meanwhile: restarts nothing" restarted ""
RERUN_EXIT=1 restart
check "restart refused by GitHub: fails" [ "$code" -ne 0 ]
check "restart refused by GitHub: still tries both" restarted "$both"
for prs in 8 7,8 ""; do
  runs security.yml "12:2:completed:$SHA:$prs"
  restart
  check "run of PRs '$prs': fails" [ "$code" -ne 0 ]
  check "run of PRs '$prs': is not restarted" restarted "repos/o/r/actions/runs/22/rerun "
done
runs security.yml "13:3:completed:$other_sha:7"
restart
check "only runs of another commit: fails, not restarted" restarted "repos/o/r/actions/runs/22/rerun "
PR_HEAD='{"head":{"sha":"x/../y"}}' restart
check "odd commit id: fails" [ "$code" -ne 0 ]
check "odd commit id: restarts nothing" restarted ""

# A base change doesn't run these jobs again, so they must not test the merge with the base.
# shellcheck disable=SC2016 # literal text
for workflow in ci.yml security.yml; do
  check "$workflow: every checkout uses the PR's commit" [ "$(grep -c 'actions/checkout@' "$workflows/$workflow")" -eq \
    "$(grep -cE '^          ref: \$\{\{ github\.event\.pull_request\.head\.sha( \|\| github\.sha)? \}\}' "$workflows/$workflow")" ]
done

# What the workflows may do. A re-run on "edited" would let a title edit skip the required check.
for workflow in security.yml claude-code-review.yml; do
  check "$workflow: doesn't run on edited" \
    [ -z "$(awk '/^on:/ { on = 1; next } /^[^ ]/ { on = 0 } on { sub(/#.*/, ""); print }' "$workflows/$workflow" | grep -E 'edited|pull_request_target')" ]
done
check "security.yml: uses the default pull_request types" grep -qE '^  pull_request: #' "$workflows/security.yml"
for workflow in fork-guard.yml restart-reviews.yml; do
  sed 's/#.*//' "$workflows/$workflow" > "$tmp/workflow"
  check "$workflow: no checkout or other action, no secrets" [ -z "$(grep -E 'uses:|secrets[.[]' "$tmp/workflow")" ]
done
check "fork guard: its job is never skipped" [ -z "$(grep -E '^ *if:' "$workflows/fork-guard.yml")" ]
check "fork guard: can't write" [ -z "$(sed 's/#.*//' "$workflows/fork-guard.yml" | grep write)" ]
check "restart: can only write to actions" [ "$(sed 's/#.*//' "$workflows/restart-reviews.yml" | grep -cE ': *write')" -eq 1 ]
check "restart: not on fork PRs" \
  grep -qE '^    if: github.event.changes.base && github.event.pull_request.head.repo.full_name == github.repository$' "$workflows/restart-reviews.yml"

echo
if [ "$failures" -gt 0 ]; then
  echo "$failures failed."
  exit 1
fi
echo "All tests passed."
