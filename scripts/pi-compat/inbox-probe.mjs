// Drives one scenario through a real `pi --mode rpc` on a session that already
// holds one advisory in the inbox, then reports what the primary model saw.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import readline from "node:readline";
import path from "node:path";

const [session, scenario, requestLog] = process.argv.slice(2);
const here = path.dirname(new URL(import.meta.url).pathname);
const wakes = scenario === "wake" || scenario === "paused-resume";
const child = spawn("pi", ["--mode", "rpc", "--provider", "fake", "--model", "fake", "--session", session, "-e", path.join(here, "wake-extension.ts")], {
  env: { ...process.env, INBOX_PROBE_WAKE: wakes ? "1" : "0" },
  stdio: ["pipe", "pipe", "inherit"],
});
child.stdin.on("error", () => {});
const send = message => child.stdin.write(`${JSON.stringify(message)}\n`);
let settledOnce = false;
let resumed = false;
readline.createInterface({ input: child.stdout }).on("line", line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  // compact/tree: once the prompt's run has settled, while the advisor reviews it.
  if (message.type === "agent_end" && !settledOnce && (scenario === "compact" || scenario === "tree")) {
    settledOnce = true;
    setTimeout(() => send(scenario === "compact" ? { type: "compact" } : { type: "prompt", message: "/probe-tree" }), 100);
  }
  if (message.type === "agent_start" && scenario === "paused-resume" && !resumed) {
    resumed = true;
    setTimeout(() => send({ type: "prompt", message: "/advisor resume" }), 500);
  }
  if (message.type !== "extension_ui_request") return;
  if (message.method === "select") send({ type: "extension_ui_response", id: message.id, value: message.options.find(o => o.startsWith("Deliver all")) });
  else if (["confirm", "input", "editor"].includes(message.method)) send({ type: "extension_ui_response", id: message.id, cancelled: true });
});

if (scenario === "prompt") setTimeout(() => send({ type: "prompt", message: "USER-PROMPT go" }), 1000);
if (scenario === "manual") setTimeout(() => send({ type: "prompt", message: "/advisor inbox" }), 1000);
// paused-resume: resume once the peer's run is under way (its reply is delayed).
// The advisor's answer to this prompt arrives while the person's /compact is
// still summarizing (the fake provider delays both).
if (["compact", "tree", "auto-compact", "midrun-compact"].includes(scenario)) setTimeout(() => send({ type: "prompt", message: "USER-PROMPT go" }), 1000);

await new Promise(resolve => setTimeout(resolve, Number(process.env.PROBE_MS || 8000)));
child.kill();

const text = m => (typeof m.content === "string" ? m.content : JSON.stringify(m.content));
const log = readFileSync(requestLog, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l));
const primary = log.filter(r => r.messages && !r.advisor);
// When the advisor's confirmed note was recorded: its next request carries that tool result.
const adviceAt = log.find(r => r.advisor && r.messages.at(-1)?.role === "tool" && !text(r.messages.at(-1)).includes("Not sent yet"))?.t;
const summaryStarts = log.filter(r => r.summary).map(r => r.t);
const summaryEnds = log.filter(r => r.summaryDone).map(r => r.t);
const label = m => text(m).includes("HELD-NOTE") ? "NOTE" : text(m).includes("summary of the session") ? "SUMMARY" : text(m).includes("PEER-WAKE") ? "PEER" : text(m).includes("USER-PROMPT") ? "PROMPT" : m.role;
const entries = readFileSync(session, "utf8").trim().split("\n").map(l => JSON.parse(l));
// The person's current branch: the last entry and its ancestors.
const byId = new Map(entries.filter(e => e.id).map(e => [e.id, e]));
const branch = [];
for (let e = entries.at(-1); e; e = byId.get(e.parentId)) branch.unshift(e);
const inbox = [...branch].reverse().find(e => e.customType === "pi-omp-advisor-inbox");
console.log(JSON.stringify({
  requests: primary.map(r => [...(r.summary ? ["(compaction)"] : []), ...r.messages.map(label).filter(l => l !== "system")]),
  inboxAtExit: inbox?.data.items.length ?? 0,
  inboxHasNote: JSON.stringify(inbox?.data.items ?? []).includes("HELD-NOTE"),
  // The advice was produced while Pi was summarizing, so the race was exercised.
  adviceDuringSummary: adviceAt !== undefined && summaryStarts.some((start, i) => start <= adviceAt && adviceAt <= (summaryEnds[i] ?? Infinity)),
  compacted: entries.some(e => e.type === "compaction"),
  branchSummarized: entries.some(e => e.type === "branch_summary"),
  // Advisory cards recorded anywhere in the session file, on any branch.
  advisoryCards: entries.filter(e => e.type === "custom_message" && text(e).includes("HELD-NOTE")).length,
}));
