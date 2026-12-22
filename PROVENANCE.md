# Provenance

`pi-omp-advisor` is a from-scratch reimplementation, on pi's own `@earendil-works/pi-coding-agent`
SDK, of the advisor/watchdog system in [oh-my-pi](https://github.com/can1357/oh-my-pi)
(package `@oh-my-pi/pi-coding-agent`), pinned at **npm version `17.4.1`**
(upstream repo: `git+https://github.com/can1357/oh-my-pi.git`; upstream has no
public git tags checked for this version — pinned by the exact npm package
version installed at port time). License: MIT, Copyright (c) 2025 Mario
Zechner, (c) 2025-2026 Can Bölük, (c) 2026 Stencil Labs, Inc. — see `LICENSE`.

The prompt files in `src/prompts/` originally derived from upstream.
`system.md` and `advise-tool.md` have been rewritten for pi-omp-advisor to
replace upstream's RFC-2119 all-caps prohibitions with human-to-human
conceptual framing (`ai-writing` principles), ambient queue snapshots in tool
returns, and a streamlined `advise` + `update_advice` tool contract.
The historical upstream baselines are preserved for comparison in
`src/prompts/system.backup.md` and `src/prompts/advise-tool.backup.md`.
`active-repo-watchdog.md` and `context-files.md` retain their upstream
structure with small explicit clarifications. See `src/prompts/ATTRIBUTION.md`
for copyright attribution.

- `src/prompts/system.ts` ← `src/prompts/advisor/system.md`
- `src/prompts/advise-tool.ts` ← `src/prompts/advisor/advise-tool.md`
- `src/prompts/active-repo-watchdog.ts` ← `src/prompts/advisor/active-repo-watchdog.md`
- `src/prompts/context-files.ts` ← `src/prompts/advisor/context-files.md`

The following files are ports, with the deviations below, rewritten against
pi's SDK types and primitives (`@earendil-works/pi-coding-agent`,
`@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`) instead of omp's
internal packages (`@oh-my-pi/omptype`, `@oh-my-pi/pi-agent-core`,
`@oh-my-pi/pi-utils`, `@oh-my-pi/pi-wire`), which don't exist outside omp.
Each file's header comment cites its upstream source file(s):

- `src/advisor/emission-guard.ts` ← `src/advisor/emission-guard.ts`
- `src/advisor/advise-logic.ts` ← `src/advisor/advise-tool.ts` (pure functions)
- `src/advisor/advise-tool.ts` ← `src/advisor/advise-tool.ts` (pi `defineTool` wrapper)
- `src/advisor/session-history-format.ts` ← `src/session/session-history-format.ts`
- `src/advisor/watchdog-config.ts` ← `src/advisor/config.ts` + `src/advisor/watchdog.ts`
- `src/advisor/orchestrator.ts` ← `src/session/session-advisors.ts` (orchestration
  layer) + `src/advisor/runtime.ts` (per-advisor delta cursor, backlog, catch-up).
  This is a genuine reimplementation against pi's SDK rather than a line-for-line
  port, since upstream's version wires into omp-internal session/telemetry/store
  plumbing with no pi equivalent — verify against upstream before relying on
  line-level behavior beyond what this port's own comments document.
- `src/advisor/delta-render.ts` ← `src/advisor/delta-split.ts`
- `src/advisor/advisor-message.ts` ← `src/modes/components/advisor-message.ts`
  (`createAdvisorMessageCard`), rebuilt against pi's `registerMessageRenderer`
  hook and narrower `Theme` API
- `src/advisor/system-prompt.ts` ← `src/advisor/watchdog.ts`
  (`formatActiveRepoWatchdogPrompt` / `formatAdvisorContextPrompt`)
- `src/index.ts` ← wiring equivalent to omp's `agent-session.ts` advisor call sites

The following are original to this project, with no upstream counterpart —
copyright Scott Meyer, MIT (see `LICENSE`):

- subagent-process gating (`main:` / `subagents:` config fields,
  `PI_ADVISOR_SUBAGENTS`, the `/advisor` command surface) — see deviation 6
- advisor-session resource isolation (`ADVISOR_RESOURCE_ISOLATION`) — deviation 8
- default-on activation with optional config (`main:` / `DiscoveredAdvisors.configFound`) — deviation 9
- the pi extension host bridge in `src/index.ts` (`pi.sendMessage`,
  `pi.registerMessageRenderer`, lifecycle wiring, headless drain)
- the visible, cancellable preserved-advice queue and session-scoped
  pause/clear controls in `src/advisor/advisor-inbox.ts`,
  `src/advisor/serialized-transition.ts`, and `src/index.ts`
- `src/advisor-command.test.ts`, `src/advisor/config-roundtrip.test.ts`,
  `src/advisor/advisor-inbox.test.ts`, `src/advisor/advisor-message.test.ts`,
  `src/advisor/serialized-transition.test.ts`, `src/advisor/pending-advice.test.ts`,
  `src/advisor/orchestrator.test.ts`, and `src/advisor/system-prompt.test.ts`
  (not shipped in the npm tarball)

## Known deviations from upstream (documented, not silent)

1. **Tool name translation**: omp's `ADVISOR_DEFAULT_TOOL_NAMES` is
   `{read, grep, glob}`. pi's built-in glob-pattern file finder is named
   `find`, not `glob` — this is the same relationship omp's own
   `normalizeToolNames` legacy-aliases (`find` → `glob`) for omp's *own*
   history, i.e. `find`/`glob` name the same tool concept across the two
   projects. `pi-omp-advisor` maps `glob` (in `WATCHDOG.yml` `tools:` lists and the
   default set) to pi's `find` tool. `read` and `grep` names match directly.
   `ls` is included as pi has no bare equivalent bundled into `read`/`find`.
2. **`Agent.steer()` exact mid-turn injection semantics** were taken from pi's
   own docs (`docs/extensions.md`, `docs/sdk.md`), not independently
   re-verified against `pi-agent-core` source in this port, since the omp-side
   spec was produced by reading omp source, not pi source. Documented mapping:
   omp `"steer"` channel → `pi.sendMessage(msg, { deliverAs: "steer", triggerTurn: true })`;
   omp `"aside"` channel → `pi.sendMessage(msg, { deliverAs: "steer" })` (no
   `triggerTurn`, so it queues at the next step boundary without forcing a
   turn when the primary is idle). The `"preserve"` channel originally mapped
   directly to `pi.sendMessage(msg, { deliverAs: "nextTurn" })`, but pi keeps
   that queue private: extensions cannot enumerate or cancel it, and the TUI
   does not display it. Preserved advice therefore stays in pi-omp-advisor's
   own session-scoped inbox until the primary next starts a run: the next
   normal user `input` event, or `agent_start` for runs started any other way
   (Parley, background-task and subagent notifications), which never pass
   through `input`. Those are steered into the active run with no
   `triggerTurn`; Pi defers an explicit `triggerTurn: false` custom message to
   the end of an active run. Delivery claims the notes before calling
   `sendMessage`, because a triggered send starts the run (and its
   `agent_start`) synchronously. The
   extension shows the inbox above the editor and lets the user deliver or dismiss notes;
   its latest state, including session-scoped pause state, is stored in a
   non-context session entry so reloads do not discard it. Uncancelled notes are
   appended immediately during `input`, before
   pi records the submitted user message, preserving card-above-prompt ordering
   without forcing a turn. Late ordinary notes, including nits, take this inbox
   path before aside routing. A queued aside is checked again before handoff in
   case the primary has completed or been stopped in the meantime.
3. **Card-shaped batches** differ from omp's `delta-split.ts`. One update per
   batch is sent through `Agent.prompt()`, as a heading block and a body block
   per item, so budgeting can shorten bodies while keeping who said what. The
   visibility rules match the upstream digest: one line per tool call (primary
   argument, status, size, first error line, bounded edit/write diffs).
   Successful result bodies and ordinary read-file contents stay out. A call's
   card updates in place when its result arrives with only other tool activity
   in between; after intervening conversation, or in a later batch,
   the completion appears where it arrived. Custom messages hidden in the UI are
   skipped, and visible ones are labeled previews (peer name for Parley). The
   turn/settlement/timer wake cadence is unchanged.
4. **Session-file transcript recording** (omp's `AdvisorTranscriptRecorder`,
   `__advisor.jsonl`, its own stats/usage system) has no pi equivalent and is
   not ported. Advisor sessions are in-memory; their full transcript and tool
   log are not exposed or persisted by this extension.
5. **Cursor-specific exec-channel tool bridging** (`CursorExecHandlers`,
   `bridgeToolMap`) is omp/Cursor-specific plumbing with no pi analog and is
   not ported.
6. **Subagent-process gating** (`main:`/`subagents:` top-level fields in
   `WATCHDOG.yml`, `PI_ADVISOR_SUBAGENTS` env override, `/advisor on|off`,
   `/advisor main on|off`, `/advisor subagents on|off`) has no upstream
   equivalent — omp has no notion of a separate subagent process to gate,
   it IS the whole product. This is a pi-omp-advisor-specific extension of the
   config schema (additive; every field upstream's own `WATCHDOG.yml`
   schema defines is untouched), not a fidelity deviation from the advisor
   system itself.
7. **`PRIMARY_CONTEXT_CUSTOM_TYPES`** (omp's `plan-mode-context` /
   `plan-mode-reference` verbatim-expansion allowlist) is left as an empty
   set pending confirmation of pi's own plan-mode custom message type names;
   every other custom message still renders as a one-liner, matching
   upstream's default (non-allowlisted) path.
8. **Advisor session resource isolation** (`ADVISOR_RESOURCE_ISOLATION` in
   `src/advisor/orchestrator.ts`) has no upstream analog: pi's
   `DefaultResourceLoader` defaults every `no*` discovery flag to `false`,
   and `createAgentSession` feeds `resourceLoader.getExtensions()` into the
   session it builds, so an advisor's throwaway session would otherwise boot
   the user's entire globally installed extension stack. Upstream has no
   equivalent exposure because its advisor runtime is internal to omp rather
   than built on a public session-construction API. Also why `preserveOnly`
   is armed from `ctx.mode` at orchestrator start (and for `json` as well as
   `print`) rather than only from the `input` event.

9. **Default-on activation with optional config.** A normal Pi or OMP session
   starts one implicit unnamed `default` advisor even when no `WATCHDOG.yml`
   exists, matching the installed extension's purpose rather than requiring a
   second opt-in after installation. `WATCHDOG.yml` customizes or replaces that
   roster and `main: false` persists an opt-out. Subagent processes remain off by
   default through the separate gate in deviation 6.
10. **Primary-message provenance and presentation.** Upstream marks advisor custom
   messages with `attribution: "agent"`; its message conversion then sends custom
   messages to the model as `developer`. Pi's extension API has no attribution
   field and pi converts every custom message to provider-level `user`, dropping
   `customType`. This port keeps pi's supported custom-message channel (the same
   channel used by asynchronous pi-intercom messages) and adds primary-system
   context identifying `<advisory>` messages as AI-advisor output, not
   user-authored text. It also describes the condensed, potentially delayed
   view and late-completion placement: a response triggered after a completed
   answer should stand alone because it may scroll that unread answer out of
   view. This does not dictate whether to accept the
   advisor's technical claim. The TUI presentation also now diverges from
   upstream's collapsing rail: it is a full-width bordered card that never hides
   notes.
11. **Editable pending advice.** `pending_advice`, `revise_advice`, and
   `withdraw_advice` operate on this advisor's deferred notes and extension-held
   queues only. Stable receipts and timestamps follow preserved notes into the
   inbox; revision keeps urgency unchanged. Deferred notes flush after successful
   review completion, not before the model completes that review. Errors/aborts do
   not flush them. Within-session context rebuilds retain the state and pending
   IDs; a full reload retains only the persisted inbox. Tool feedback distinguishes
   queued advice from a rejected new submission without inventing delivery.
   Successful revisions register replacement text in duplicate tracking without
   consuming the new-note allowance, and withdrawn notes or previous revision drafts
   forget their text in the emission guard so retracted ideas are not permanently blackholed.
   No new investigative tools or fuller primary transcript are granted.
12. **Prompt assembly and history-gap cues.** Dynamic template substitutions use
   callbacks so literal `$&`, `$$`, and similar text in project instructions are
   preserved. Brief startup/reset/resume cues describe missing history rather
   than replaying it. The primary is told the advisor's digest may lag reality.
13. **Explicit emergency-stop grant.** A `request_stop` tool grant adds
   `current_tool` and `request_stop`, backed by the primary's supported
   `ctx.abort()`. Because Pi cancels a whole active turn, the controller accepts
   only a sole foreground call with an exact per-execution target token and a
   recorded reason. It does not control detached jobs, roll back effects, or
   restart the primary. Tool events only update host-side state. A scheduled
   advisor review samples that state immediately before prompting, while the
   oldest-message deadline can expose a still-running long call without waking
   the model on every tool start.
   `src/advisor/primary-stop.ts`, `stop-tools.ts`, and `primary-stop.test.ts`
   are original to this project (Scott Meyer, MIT), not OMP features.
14. **Bounded advisor model context.** `contextTokens` defaults to 48,000
   estimated input tokens per advisor; `includePrimaryThinking` defaults to false.
   A public `Agent.transformContext` hook applies the bound before every model
   request, including investigative tool follow-ups. The prefix grows unchanged
   for cache reuse until an update would overflow, then all pre-update history
   expires in one reset. Retained Agent history is trimmed after a review settles.
   Older context expires without a summary;
   pending-note state remains separate. Originals and their shortened forms share
   expiration state. Tool-call/result groups are evicted together, oversized
   user/tool text is explicitly shortened, and an exchange
   that cannot fit without altering assistant calls fails the review. Fixed
   system/tool overhead and model headroom reduce the available history budget.
   The character-based estimate is not an exact model-token guarantee.
   `src/advisor/context-window.ts` and its tests are original to this project
   (Scott Meyer, MIT); this deliberately changes OMP's observation-retention policy.
15. **Primary-run interruption latch.** The public `agent_start` event supplies
   `ctx.signal`, the primary Agent's AbortSignal. Observing its abort catches the
   streaming-run Escape path without intercepting keys. A primary-owned latch
   survives signal cleanup and advisor reconstruction, preventing late advice
   from restarting the stopped run. Normal interactive/RPC prompts clear it;
   extension-generated inputs do not. This does not observe separate retry or
   compaction cancellation signals. `src/advisor/primary-interruption.ts` and
   its tests are original to this project (Scott Meyer, MIT).

16. **History-independent usage accounting.** Finalized child-Agent responses
   supply cumulative SDK-normalized token and tool-request totals; Agent turn starts
   count model attempts, not provider-internal HTTP retries. Runtime totals survive
   context expiry/rebuilds and appear only in human status, with explicit missing
   usage/pricing coverage and non-invoice cost estimates. Review settlement follows
   those finalized events too, rather than slicing a potentially shortened history.
   `src/advisor/usage.ts` and its tests are original to this project (Scott Meyer, MIT).

17. **One writer into the primary session.** Pi can't safely take a write
   while it compacts (manually or inside a run), summarizes a `/tree` branch,
   prepares a run, or runs a submitted prompt's preflight, though `isIdle()`
   is true in that last window and no run is active in most of the others. A
   write then races that work: a triggered message starts a run mid-compaction
   or on the branch being left, or makes Pi reject the person's prompt; any
   other message or entry lands on whichever branch is current.
   `src/primary-session.ts` is the extension's only caller of
   `pi.sendMessage`/`pi.appendEntry` (`scripts/session-writes.test.mjs` checks
   this textually). While Pi is busy, or anything is already waiting, nothing
   is written: messages are refused, entries and held decisions wait and are
   released in arrival order once Pi can take them. After a `/tree` move,
   this extension's state belongs to the new branch once restored, and the
   advisors' output once they are rebuilt; anything earlier is not written to
   the new branch, and held advice about the conversation left is dropped.
   After a prompt that never starts a run, held automatic work waits for the
   person's next prompt or delivery rather than a timeout. The orchestrator
   holds accepted advice while the primary is busy (still revisable and
   withdrawable). Held advice never starts a turn of its own: it goes into a
   run that is going once Pi can take it (the one an automatic compaction
   continues, or the person's prompt), and otherwise to the inbox.
   **Known gap:** the prompt-preflight hold starts when this extension's
   `input` handler runs. Pi runs input handlers in turn and doesn't expose
   its preflight to extensions, so a slow handler of an extension loaded
   before this one still leaves a window where a run started by held work
   makes Pi reject the prompt. Closing it needs a preflight-aware idle signal
   from Pi.
   **OMP is not covered:** it keeps the earlier idle-only reading (OMP's
   `isIdle` is `!isStreaming`), so advice during an OMP compaction still has
   this race. The Parley project found this (pi-parley 1.9.0); the fix is
   original to this project (Scott Meyer, MIT).

18. **Confirming before sending.** Upstream's `advise` delivers directly. Here it
    drafts, and `confirm_advice` sends. The reply in between shows what sending
    would do, what became of this advisor's earlier notes, and what the primary
    did during the review. Follow-ups on delivered notes and escalations to
    `blocker` are confirmed too, and count toward the per-review limit.

## Corrections made after the initial port

Bugs in this port's own wiring, found by running it (the port was written but
never executed before this):

- **The advisor had no `advise` tool at all.** Each advisor session was built
  with `tools: [...investigative tool names]` plus `customTools: [adviseTool]`,
  on the assumption those merge. They do not: pi treats `tools` as an allowlist
  (`allowedToolNames`) and activates only registry entries named in it, custom
  tools included. `advise` was filtered out of every advisor session, so the
  advisor read the primary's transcript and could never speak — the port had
  never delivered a single advisory in any mode. Fixed by `withAdviseTool()`,
  which keeps the tool name in the allowlist alongside the investigative set.
- **Headless sessions were not drained at exit.** Upstream's `runPrintMode`
  awaits `waitForAdvisorCatchup` (10 minutes on the normal path, 30s on the
  error path) so an in-flight advisor's note still lands; this port exited as
  soon as the primary's turn resolved, tearing the advisor down mid-turn.
  Reproduced here as `drainForExit()`, awaited from `session_shutdown` for
  `print`/`json` modes only.
- **Two upstream defaults were wrong.** `advisor.syncBacklog` defaults to `off`
  upstream (never gate the primary on a lagging advisor); this port hardcoded a
  threshold of 3 with no way to disable, and additionally logged a
  `falling behind…` line to stderr — into the user's session — for a
  `waitForCatchup()` that was never actually called. `advisor.immuneTurns`
  defaults to 3 upstream; this port hardcoded 1. Both are now `WATCHDOG.yml`
  fields (`syncBacklog`, `immuneTurns`) with upstream's defaults, since pi has
  no settings-schema surface to register into.
- **No transcript renderer.** This port initially registered nothing, so pi fell
  back to generic custom-message rendering and printed the raw `<advisory …>` XML
  inline. It first ported upstream's compact severity-rail renderer, then moved to
  a deliberately clearer pi-specific presentation: a full-width bordered card,
  severity-colored frame and labels, and no collapsed/hidden notes. Implemented
  in `src/advisor/advisor-message.ts` via
  `pi.registerMessageRenderer("advisor", …)`.
- **An unresolvable explicit `model:` silently downgraded the advisor.** Upstream
  resolves an explicit `model` via `resolveModelOverride`, and on failure marks
  that advisor `no_model` and builds no runtime for it. This port logged a line
  and continued into `createAgentSession` with `model: undefined`, which means
  "session default" — handing the advisor the primary's own model and latency,
  the opposite of what pinning a fast advisor model asks for. Now skipped and
  reported as `no_model` in `/advisor status`.
- **Advisor `model:` accepts upstream's `:level` suffix, carefully.** Upstream
  documents the field as a model selector with an optional thinking-level suffix
  (`x-ai/grok-code-fast:high`). Model ids legitimately contain colons
  (OpenRouter `:free`/`:exacto`, and ids such as `glm-4.7:max` where the suffix
  collides with a level name), so resolution tries the verbatim selector first
  and only then strips a suffix that is a level pi actually knows
  (`ModelThinkingLevel`). The level is then **applied**, via
  `createAgentSession`'s `thinkingLevel` option, at both the initial build and
  the context-reset rebuild. Two wrong turns preceded this: stripping any
  trailing `:token` unconditionally (which would have mis-resolved or broken
  those ids), and then documenting the level as un-appliable on the false claim
  that pi has no per-advisor thinking override — `CreateAgentSessionOptions`
  exposes exactly that. A third: briefly special-casing `:off` as unforwardable,
  after reading `ThinkingLevel` from `@earendil-works/pi-ai` (which omits `off`)
  instead of `@earendil-works/pi-agent-core`, which is the type
  `CreateAgentSessionOptions.thinkingLevel` actually uses and does include `off`.
  All seven levels including `off` are forwarded.
- **Rejected: a `roles:` map for advisor models.** An earlier attempt added one,
  on the belief that omp configs name models by role (`model: smol`). They do
  not: upstream's `AdvisorConfig.model` is always a concrete selector, and the
  global `advisor` role applies only when `model` is *omitted*. The map was
  reverted as invented, incompatible schema. pi has no role registry, so an
  omitted `model` inherits the active chat model and thinking level. On Pi the
  child also reuses the live host `ModelRuntime` behind `ModelRegistry`, preserving
  runtime-only credentials and extension-registered providers; OMP receives its
  live model registry through the host-specific child contract.
- **`yaml` was an undeclared dependency.** It is not in pi's host-provided set
  (`@earendil-works/*` plus `typebox`), so a bare static import resolved only
  where it happened to be hoisted — and threw at extension load elsewhere,
  which takes down the entire pi session rather than just the advisor. Now
  declared in `dependencies` and loaded through a guarded dynamic import that
  degrades to "ignore `WATCHDOG.yml`, keep `WATCHDOG.md`".

- **Emission-guard placement.** The guard was invoked inside the orchestrator's
  `routeAdvice`, i.e. downstream of `AdviseState`. Because `AdviseState.#deliver`
  records a note's severity rank *before* calling `onAdvice`, any note the guard
  then refused was permanently marked delivered and dedupe-blocked from being
  re-raised — and a deferred-note flush pushed N notes through a budget of one,
  marking all N delivered while routing one. The guard now gates at the
  `advise` tool-call boundary (`src/advisor/advise-tool.ts`), which is what
  `emission-guard.ts`'s own docs describe as upstream's `enqueueAdvice`
  boundary. Filtered submissions now return a short no-new-advice acknowledgment
  without a receipt ID, rather than claiming an editable record exists.
- **Per-update budget reset ordering.** `emissionGuard.beginUpdate()` ran
  *after* `adviseState.beginUpdate(wip)`, whose WIP→final transition originally
  flushed deferred notes — so the flush was judged against the previous update's
  already-spent budget. Guard resets first; flushing now occurs after review.
- **Retry reopening the budget.** Both `beginUpdate` calls sat inside
  `#sendBatch`'s `attempt` closure, which runs a second time on the
  thinking-stripped retry, granting one batch two accepted notes. Now latched
  to once per batch.
