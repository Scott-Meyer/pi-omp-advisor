import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PrimarySession } from "./primary-session.ts";

/**
 * A primary session as Pi presents it to an extension: entries on a tree with
 * a current leaf, and `isIdle()` false during a run, a compaction or a /tree.
 */
function fakePi() {
  type Entry = { id: string; parentId: string | null; what: string };
  const entries = new Map<string, Entry>();
  let leaf: string | null = null;
  let next = 0;
  let idle = true;
  const add = (what: string) => {
    const id = `e${++next}`;
    entries.set(id, { id, parentId: leaf, what });
    leaf = id;
    return id;
  };
  const path = () => {
    const out: Entry[] = [];
    for (let id = leaf; id; id = entries.get(id)!.parentId) out.unshift(entries.get(id)!);
    return out;
  };
  const pi = {
    sendMessage: (message: { content: string }) => { add(`message:${message.content}`); },
    appendEntry: (customType: string, data: unknown) => { add(`${customType}:${JSON.stringify(data)}`); },
  } as unknown as ExtensionAPI;
  const ctx = {
    isIdle: () => idle,
    sessionManager: { getLeafId: () => leaf, getBranch: () => path(), getEntries: () => [...entries.values()] },
  } as unknown as ExtensionContext;
  return {
    pi, ctx, add,
    setIdle: (value: boolean) => { idle = value; },
    moveTo: (id: string | null) => { leaf = id; },
    /** What the person's current branch holds, in order. */
    branch: () => path().map(entry => entry.what),
  };
}

const message = (content: string) => ({ customType: "advisor", content, display: true });
const poll = () => new Promise(resolve => setTimeout(resolve, 300));

function session() {
  const host = fakePi();
  const primary = new PrimarySession(host.pi, { reportError: error => { throw error; } });
  primary.attach(host.ctx, false);
  return { host, primary };
}

test("during a manual /compact nothing is written; afterwards waiting entries land in order, the newest snapshot as it then is", async () => {
  const { host, primary } = session();
  host.add("user:hello");
  let inbox = ["a"];

  primary.compactionStarting();
  host.setIdle(false);
  assert.equal(primary.send(message("late advice"), { triggerTurn: true }), false, "a triggered send would start a run mid-compaction");
  primary.append("inbox", () => ({ inbox }), { key: "inbox" });
  primary.append("notebook", () => ({ text: "v1" }), { key: "notebook" });
  inbox = ["a", "b"];
  primary.append("inbox", () => ({ inbox }), { key: "inbox" });
  assert.deepEqual(primary.pending("notebook"), { text: "v1" }, "a reader sees its own waiting write");
  assert.deepEqual(host.branch(), ["user:hello"]);

  host.add("compaction");
  primary.compactionEnded(); // session_compact: Pi is still compacting while its handlers run
  primary.append("notebook", () => ({ text: "v2" }), { key: "notebook" });
  assert.deepEqual(host.branch(), ["user:hello", "compaction"]);
  host.setIdle(true);
  await poll();
  assert.deepEqual(host.branch(), ["user:hello", "compaction", 'inbox:{"inbox":["a","b"]}', 'notebook:{"text":"v2"}']);
  assert.equal(primary.send(message("now")), true);
  primary.detach();
});

test("an automatic compaction inside a run holds steers until the run resumes", async () => {
  const { host, primary } = session();
  host.setIdle(false);
  primary.runStarted();
  assert.equal(primary.send(message("steer")), true);
  primary.compactionStarting();
  assert.equal(primary.send(message("during compaction")), false, "a steer now makes Pi continue on the replaced transcript");
  const released: boolean[] = [];
  primary.whenReady(moved => released.push(moved));
  primary.compactionEnded();
  await poll();
  assert.deepEqual(released, [], "Pi is still finishing the compaction");
  primary.runStarted(); // Pi continues the run
  assert.deepEqual(released, [false]);
  assert.equal(primary.send(message("after")), true);
  primary.detach();
});

test("an automatic compaction between turns of a run holds steers until the next turn starts", () => {
  const { host, primary } = session();
  host.setIdle(false);
  primary.runStarted();
  assert.equal(primary.turnStarted(), false, "an ordinary turn of a steerable run");
  primary.compactionStarting(); // before the next assistant response, mid-run
  assert.equal(primary.send(message("during compaction")), false);
  const released: boolean[] = [];
  primary.whenReady(moved => released.push(moved));
  primary.compactionEnded();
  assert.equal(primary.turnStarted(), true, "the same run goes on, steerable again: no agent_start");
  assert.deepEqual(released, [false]);
  assert.equal(primary.running, true);
  assert.equal(primary.send(message("steer")), true);
  primary.detach();
});

test("held decisions are released once Pi is idle again, in arrival order, without waiting for an event", async () => {
  const { host, primary } = session();
  host.setIdle(false);
  const order: string[] = [];
  primary.whenReady(() => order.push("first"));
  primary.append("entry", () => "second");
  primary.whenReady(() => order.push("third"));
  await poll();
  assert.deepEqual(order, []);
  host.setIdle(true);
  await poll();
  assert.deepEqual(order, ["first", "third"]);
  assert.deepEqual(host.branch(), ['entry:"second"']);
  primary.detach();
});

test("a submitted prompt's preflight is not raced: held work waits for its run to start", async () => {
  const { host, primary } = session();
  host.setIdle(false); // a /compact
  let blocker = 0;
  primary.whenReady(() => blocker++); // would start a turn
  primary.append("inbox", () => "kept", { key: "inbox" });
  host.setIdle(true);
  primary.promptSubmitted(); // Pi stays idle while slow input handlers run
  await poll();
  assert.equal(blocker, 0, "a run started now would make Pi reject the person's prompt");
  assert.equal(primary.send(message("anything")), false);
  host.setIdle(false);
  primary.runStarted();
  assert.equal(blocker, 1, "delivered into the person's run");
  assert.deepEqual(host.branch(), ['inbox:"kept"']);
  primary.detach();
});

test("a prompt that never starts a run (consumed by an input handler) holds automatic work until the person acts, however long", async () => {
  const { host, primary } = session();
  host.setIdle(false);
  let blocker = 0;
  primary.whenReady(() => blocker++);
  host.setIdle(true);
  primary.promptSubmitted();
  await poll();
  assert.equal(blocker, 0, "elapsed time doesn't prove the preflight ended");
  assert.equal(primary.readyForPerson, true, "the person can still deliver");
  primary.personActed();
  assert.equal(blocker, 1);
  primary.detach();
});

test("a release that starts a run leaves later writes waiting until that run starts", async () => {
  const { host, primary } = session();
  host.setIdle(false);
  primary.whenReady(() => { host.setIdle(false); }); // a held blocker starts a turn
  primary.append("inbox", () => "kept", { key: "inbox" });
  host.setIdle(true);
  await poll();
  assert.deepEqual(host.branch(), [], "Pi is preparing the blocker's run");
  primary.runStarted();
  assert.deepEqual(host.branch(), ['inbox:"kept"']);
  primary.detach();
});

test("writes released together are each written once, even when one's callback writes again", async () => {
  const { host, primary } = session();
  host.setIdle(false);
  primary.append("a", () => "A", { written: () => primary.append("c", () => "C") });
  primary.append("b", () => "B");
  host.setIdle(true);
  await poll();
  primary.append("d", () => "D");
  assert.deepEqual(host.branch(), ['a:"A"', 'c:"C"', 'b:"B"', 'd:"D"']);
  primary.detach();
});

test("a /tree move keeps the branch that was left out of the new one", async () => {
  const { host, primary } = session();
  const fork = host.add("user:start");
  host.add("assistant:branch A");

  primary.treeStarting();
  host.setIdle(false); // summarizing branch A
  primary.append("inbox", () => ({ inbox: "A" }), { key: "inbox" });
  primary.append("notebook", () => ({ text: "A" }), { key: "notebook", origin: "advisor" });
  const released: string[] = [];
  primary.whenReady(moved => released.push(`advice during summary moved=${moved}`), "advisor");

  // Pi installs branch B and is idle; session_tree handlers have not run yet.
  host.moveTo(fork);
  host.add("branch_summary");
  host.setIdle(true);
  assert.equal(primary.busy, true);
  assert.equal(primary.pending("inbox"), undefined, "A's waiting state is not read back as B's");
  assert.equal(primary.send(message("now")), false);
  await poll();
  assert.deepEqual(host.branch(), ["user:start", "branch_summary"]);

  // Ours restores B's inbox, then rebuilds the advisors (slowly).
  primary.discard("inbox");
  primary.treeRestored();
  primary.append("inbox", () => ({ inbox: "B, a note dismissed" }), { key: "inbox" }); // the person, on B
  primary.whenReady(moved => released.push(`advice from an advisor not yet rebuilt moved=${moved}`), "advisor");
  primary.append("notebook", () => ({ text: "A, late" }), { key: "notebook", origin: "advisor" });
  assert.equal(primary.pending("notebook"), undefined, "a rebuilt advisor's handover doesn't see A's note");
  host.setIdle(false);
  primary.runStarted(); // a peer message starts a run on B meanwhile
  assert.equal(primary.busy, true, "still rebuilding");
  assert.deepEqual(released, []);

  primary.treeFinished();
  assert.deepEqual(released, [
    "advice during summary moved=true",
    "advice from an advisor not yet rebuilt moved=true",
  ]);
  assert.deepEqual(host.branch(), ["user:start", "branch_summary", 'inbox:{"inbox":"B, a note dismissed"}']);
  assert.equal(primary.send(message("now")), true, "B's run takes writes once B is ready");
  primary.detach();
});

test("a /tree move forward onto an existing entry, or from the root, counts as a move", async () => {
  for (const fromRoot of [false, true]) {
    const { host, primary } = session();
    const start = host.add("user:start");
    const later = host.add("assistant:later");
    host.moveTo(fromRoot ? null : start);
    primary.treeStarting();
    host.setIdle(false);
    primary.whenReady(moved => assert.equal(moved, true, `fromRoot=${fromRoot}`), "advisor");
    host.moveTo(later);
    host.setIdle(true);
    assert.equal(primary.busy, true);
    primary.treeRestored();
    primary.treeFinished();
    assert.equal(primary.busy, false);
    primary.detach();
  }
});

test("a cancelled /tree releases what it held, even if another extension adds an entry meanwhile", async () => {
  const { host, primary } = session();
  host.add("user:start");
  primary.treeStarting();
  host.setIdle(false);
  primary.append("inbox", () => "A", { key: "inbox" });
  host.setIdle(true); // cancelled: no session_tree
  host.add("peer metadata");
  await poll();
  assert.equal(primary.busy, false);
  assert.deepEqual(host.branch(), ["user:start", "peer metadata", 'inbox:"A"']);
  // Later, a run and a compaction behave as usual.
  host.setIdle(false);
  primary.runStarted();
  assert.equal(primary.send(message("steer")), true);
  primary.detach();
});

test("a run started by another extension during a /tree summary doesn't end the navigation's hold", async () => {
  const { host, primary } = session();
  const fork = host.add("user:start");
  host.add("assistant:branch A");
  primary.treeStarting();
  host.setIdle(false);
  primary.runStarted();
  assert.equal(primary.send(message("about A")), false);
  host.moveTo(fork); // the summary finishes and Pi moves anyway
  assert.equal(primary.busy, true);
  primary.treeFinished();
  assert.equal(primary.busy, false);
  primary.detach();
});

test("closing the session releases what Pi can take, with the latest snapshot", async () => {
  const { host, primary } = session();
  host.setIdle(false);
  let inbox = "before";
  primary.append("inbox", () => inbox, { key: "inbox" });
  const released: boolean[] = [];
  primary.whenReady(moved => released.push(moved));
  inbox = "latest";
  host.setIdle(true);
  primary.detach(); // before the poll notices
  assert.deepEqual(host.branch(), ['inbox:"latest"']);
  assert.deepEqual(released, [false]);
});

test("on OMP nothing is held; a run is anything not idle", () => {
  const host = fakePi();
  const primary = new PrimarySession(host.pi);
  primary.attach(host.ctx, true);
  host.setIdle(false);
  assert.equal(primary.busy, false);
  assert.equal(primary.running, true);
  assert.equal(primary.send(message("steer")), true);
  primary.detach();
});
