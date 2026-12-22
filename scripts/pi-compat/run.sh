#!/usr/bin/env bash
# Inbox delivery through the real, installed `pi` binary with an isolated
# agent dir and a deterministic local provider. Never touches ~/.pi.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
failures=0

check() { # scenario expected-json-predicate description
  local scenario=$1 predicate=$2 description=$3
  [ -z "${ONLY:-}" ] || [ "$ONLY" = "$scenario" ] || return 0 # ONLY=<scenario> runs one
  local W; W=$(mktemp -d "${TMPDIR:-/tmp}/pi-compat.XXXX")
  # Run as a person's session even when launched from a subagent.
  unset PI_SUBAGENT_CHILD PI_ADVISOR_SUBAGENTS
  export HOME=$W/home PI_CODING_AGENT_DIR=$W/home/.pi/agent
  mkdir -p "$PI_CODING_AGENT_DIR" "$W/proj"
  export PORT=$((40000 + RANDOM % 4000)) REQUEST_LOG=$W/requests.jsonl
  : > "$REQUEST_LOG"
  node "$HERE/fake-openai-server.mjs" & local server=$!
  sleep 0.5
  printf '{"providers":{"fake":{"baseUrl":"http://127.0.0.1:%s/v1","api":"openai-completions","apiKey":"x","models":[{"id":"fake","contextWindow":40000,"compat":{"supportsMidConvoSystemMessages":true}}]}}}\n' "$PORT" > "$PI_CODING_AGENT_DIR/models.json"
  # auto-compact: review each turn shortly after it ends, not at settlement, so
  # the advice lands while Pi compacts inside the run.
  case $scenario in auto-compact|midrun-compact) printf 'maxBehind: 1\nflushOnSettled: false\nflushTimeoutMs: 150\n' > "$W/proj/WATCHDOG.yml" ;; esac
  printf '{"defaultProvider":"fake","defaultModel":"fake","packages":["%s"],"compaction":{"keepRecentTokens":1}}\n' "$REPO" > "$PI_CODING_AGENT_DIR/settings.json"
  ( cd "$W/proj" && pi -p --provider fake --model fake "hello" > "$W/first.out" 2>&1 )
  local session; session=$(ls "$PI_CODING_AGENT_DIR"/sessions/*/*.jsonl | head -1)
  # One held advisory, persisted exactly as the extension stores it at rest.
  case $scenario in compact|tree|auto-compact|midrun-compact|prompt-cache|advisor-instructions) ;; *) node -e '
    const fs = require("fs"); const [file, paused] = process.argv.slice(1);
    const parentId = JSON.parse(fs.readFileSync(file, "utf8").trim().split("\n").at(-1)).id;
    fs.appendFileSync(file, JSON.stringify({ type: "custom", customType: "pi-omp-advisor-inbox", id: "seed0001", parentId,
      timestamp: new Date().toISOString(),
      data: { version: 1, paused: paused === "1", items: [{ id: 1, adviceId: "a1", note: "HELD-NOTE: check the retry path", severity: "concern" }] } }) + "\n");
  ' "$session" "$([ "$scenario" = paused-resume ] && echo 1 || echo 0)" ;;
  esac
  : > "$REQUEST_LOG"
  local result
  case $scenario in
    prompt-cache|advisor-instructions) result=$(cd "$W/proj" && node "$HERE/prompt-cache-probe.mjs" "$W" "$REQUEST_LOG" 2>"$W/pi.err") ;;
    *) result=$(cd "$W/proj" && node "$HERE/inbox-probe.mjs" "$session" "$scenario" "$REQUEST_LOG" 2>"$W/pi.err") ;;
  esac
  kill "$server" 2>/dev/null || true
  if node -e "const r=JSON.parse(process.argv[1]); process.exit(($predicate)(r) ? 0 : 1)" "$result"; then
    echo "ok   $scenario: $description"
  else
    echo "FAIL $scenario: $description"; echo "     $result"; echo "     work dir: $W"; failures=$((failures + 1))
  fi
}

# Each predicate inspects what the primary model was sent and the inbox at exit.
check wake 'r => r.inboxAtExit === 0 && r.requests[0]?.join() .endsWith("PEER,NOTE")' \
  "a run started by a peer message gets the held note before its first response"
PRIMARY_DELAY_MS=2500 check paused-resume 'r => r.inboxAtExit === 0 && !r.requests[0].includes("NOTE") && r.requests.length === 2 && r.requests[1].filter(l => l === "NOTE").length === 1' \
  "resuming mid-run delivers the note into that same run"
check prompt 'r => r.inboxAtExit === 0 && r.requests.length === 1 && r.requests[0].join().endsWith("NOTE,PROMPT")' \
  "a person's prompt gets the held note above it, once"
check manual 'r => r.inboxAtExit === 0 && r.requests.length === 1 && r.requests[0].filter(l => l === "NOTE").length === 1' \
  "Deliver all from the inbox starts one turn with the note exactly once"
# A note that waited for Pi never starts a turn of its own: the person sees it in the inbox.
ADVISOR_ADVISE=blocker ADVISOR_DELAY_MS=1000 SUMMARY_DELAY_MS=2500 PROBE_MS=12000 \
  check compact 'r => r.adviceDuringSummary && r.compacted && r.inboxHasNote && !r.requests.some(q => q.includes("NOTE"))' \
  "a blocker that arrives during the person's /compact waits in the inbox, starting nothing"
ADVISOR_ADVISE=blocker ADVISOR_DELAY_MS=1000 SUMMARY_DELAY_MS=2500 PROBE_MS=12000 \
  check tree 'r => r.adviceDuringSummary && r.branchSummarized && !r.inboxHasNote && r.advisoryCards === 0 && !r.requests.some(q => q.includes("NOTE"))' \
  "a blocker about the conversation the person leaves in /tree is dropped, starting nothing"
ADVISOR_ADVISE=blocker ADVISOR_DELAY_MS=1500 SUMMARY_DELAY_MS=2500 PRIMARY_PROMPT_TOKENS=30000 PROBE_MS=14000 \
  check auto-compact 'r => r.adviceDuringSummary && r.compacted && r.inboxHasNote && !r.requests.some(q => q.includes("NOTE"))' \
  "a blocker that arrives while Pi auto-compacts at the end of a run waits in the inbox, starting nothing"
MIDRUN_TOOL=1 ADVISOR_ADVISE=blocker ADVISOR_DELAY_MS=1500 SUMMARY_DELAY_MS=2500 PRIMARY_PROMPT_TOKENS=30000 PROBE_MS=14000 \
  check midrun-compact 'r => r.adviceDuringSummary && r.compacted && !r.inboxHasNote && r.requests.find(q => q.includes("NOTE"))?.[0] === "SUMMARY"' \
  "a blocker that arrives while Pi compacts between turns of a run goes into that run once it continues"
check prompt-cache 'r => r.primaryRequests === 3 && r.advisorExplained && r.extendsPrevious.every(Boolean)' \
  "with the advisor on, a system prompt change keeps the provider's cached conversation"
ADVISOR_ADVISE=nit check advisor-instructions 'r => r.advisorRequests > 3 && r.advisorInstructed && r.advisorExtendsPrevious.every(Boolean)' \
  "every advisor request opens with its instructions and extends the one before"

if [ "${RUN_TUI:-}" = 1 ]; then # needs Python with pexpect
  if python3 "$HERE/tui-error-probe.py" "$REPO" "$HERE"; then :; else failures=$((failures + 1)); fi
fi

echo "pi $(pi --version)"
exit $failures
