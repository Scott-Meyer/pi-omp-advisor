import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type SendMessage = ExtensionAPI["sendMessage"];
type Message = Parameters<SendMessage>[0];
type SendOptions = Parameters<SendMessage>[1];

/**
 * Who produced a write, which decides when it starts belonging to a branch
 * after a /tree move: this extension's own state is the new branch's once
 * restored; the advisors' output is only once they have been rebuilt for it.
 */
export type WriteOrigin = "state" | "advisor";

type Queued =
  | { kind: "append"; key?: string; customType: string; data: () => unknown; written?: (data: unknown) => void; origin: WriteOrigin; branch: number }
  | { kind: "waiter"; deliver: (branchMoved: boolean) => void; origin: WriteOrigin; branch: number };

/**
 * The only writer into the primary session. Everything this extension puts in
 * the person's conversation (advisory messages, inbox snapshots, notebook and
 * stop records) goes through here; nothing else calls `pi.sendMessage` or
 * `pi.appendEntry` (`scripts/session-writes.test.mjs` checks this).
 *
 * Pi can't safely take a write while it compacts (a manual /compact, or an
 * automatic one inside a run), summarizes a /tree branch, or prepares a run
 * that hasn't started. A write then races that work: a triggered message
 * starts a run on the transcript being replaced, a steer makes the compaction
 * continue the run on that stale transcript, and anything else lands on
 * whichever branch is current, including the one being left. After a /tree
 * move, this extension's own state still belongs to the branch that was left
 * until its session_tree handler restores the new branch's, so writes wait
 * for that too.
 *
 * While Pi is busy, or anything is already waiting, nothing is written:
 *
 * - `send` refuses and says so; the caller keeps the content.
 * - `append` waits and is written once Pi can take it, in order. A newer
 *   append with the same key replaces a waiting one.
 * - `whenReady` holds a caller's decision until then, saying whether the
 *   session moved to another branch meanwhile, so it can decide afresh.
 *
 * Waiting work is released, in the order it arrived, on the events that end
 * those windows, and by a short poll for the ones that end silently (a
 * cancelled /tree, a run that fails before it starts). Anything queued for
 * the branch that was left is not written to the new one.
 *
 * On OMP, only the earlier idle-only reading applies: OMP's windows outside a
 * run are unverified, so it is never treated as busy.
 */
export class PrimarySession {
  readonly #pi: ExtensionAPI;
  readonly #reportError: (error: unknown) => void;
  #ctx: ExtensionContext | undefined;
  #omp = false;
  /** Between agent_start and the run's settlement. */
  #runActive = false;
  /** A /tree navigation from session_before_tree until treeFinished. */
  #tree: { startLeaf: string | null | undefined; existing: Set<string>; restored: boolean; moved: boolean } | undefined;
  /** Which branch queued work belongs to, per origin; advanced as a /tree move is restored, then finished. */
  #branch: Record<WriteOrigin, number> = { state: 0, advisor: 0 };
  /** A submitted prompt may still be in Pi's preflight (input handlers, auth). */
  #promptPending = false;
  #queue: Queued[] = [];
  #releasing = false;
  #poll: ReturnType<typeof setInterval> | undefined;

  constructor(pi: ExtensionAPI, options?: { reportError?: (error: unknown) => void }) {
    this.#pi = pi;
    this.#reportError = options?.reportError ?? (error => console.error("[pi-omp-advisor]", error));
  }

  /** A session (new, resumed, or replaced) is now the primary. */
  attach(ctx: ExtensionContext, omp: boolean): void {
    this.#reset();
    this.#ctx = ctx;
    this.#omp = omp;
  }

  /**
   * Releases what Pi can still take, then forgets the session. Call after
   * retiring anything whose held decisions could start a turn: closing is not
   * a moment to start one.
   */
  detach(): void {
    this.#promptPending = false; // a prompt can't be pending as the session closes
    this.#release();
    this.#reset();
    this.#ctx = undefined;
  }

  runStarted(): void {
    this.#runActive = true;
    this.#promptPending = false;
    this.#release();
  }

  /**
   * Each turn of a run, including one that follows a compaction between
   * turns. Returns true when the run just became steerable again.
   */
  turnStarted(): boolean {
    if (this.#runActive) return false;
    this.runStarted();
    return true;
  }

  runSettled(): void {
    this.#runActive = false;
    this.#promptPending = false;
    this.#release();
  }

  /**
   * A compaction, manual or automatic, is starting. Inside a run, the run is
   * not steerable until the compaction is done: at the next turn_start (a
   * compaction between turns) or agent_start (one after the run's last turn
   * that Pi continues); settling ends it.
   */
  compactionStarting(): void {
    this.#runActive = false;
    this.#promptPending = false; // a prompt's preflight compaction is followed by its run
  }

  /** session_compact or session_compact_failed. Pi clears its compaction state after its handlers; the poll notices. */
  compactionEnded(): void {
    this.#schedule();
  }

  treeStarting(): void {
    let existing: Set<string>;
    try {
      existing = new Set(this.#ctx?.sessionManager.getEntries().map(entry => entry.id));
    } catch {
      existing = new Set();
    }
    this.#tree = { startLeaf: this.#leafId(), existing, restored: false, moved: false };
    this.#promptPending = false; // Pi refuses /tree while a prompt is in preflight
    this.#schedule(); // a cancelled navigation ends with no event
  }

  /**
   * In session_tree, right after this extension restored the new branch's
   * state. Work queued before belongs to the branch that was left; work
   * queued after belongs to the new one. Writes still wait for treeFinished.
   */
  treeRestored(): void {
    if (!this.#tree || this.#tree.restored) return;
    this.#tree.moved = this.#treeMoved();
    if (this.#tree.moved) this.#branch.state++;
    this.#tree.restored = true;
  }

  /** After session_tree's handlers have restored that branch and rebuilt the advisors for it. */
  treeFinished(): void {
    this.treeRestored();
    if (this.#tree?.moved) this.#branch.advisor++;
    this.#tree = undefined;
    this.#release();
  }

  /**
   * A prompt was submitted while no run is active (call after anything meant
   * to precede it was written). Pi stays idle through its async preflight,
   * which can wait on a dialog or the network, and a run started then makes
   * Pi reject that prompt. Nothing that could start one is released until a
   * run starts, a compaction or /tree begins, or the person acts (personActed).
   * A prompt consumed by an input handler starts no run, so held advice then
   * waits for the person's next prompt or action rather than being guessed at.
   */
  promptSubmitted(): void {
    this.#treeHolding(this.#notIdle()); // Pi is idle: an unfinished /tree was cancelled
    this.#promptPending = true;
  }

  /** The person asked for something directly (delivering queued notes): no prompt of theirs is pending. */
  personActed(): void {
    if (!this.#promptPending) return;
    this.#promptPending = false;
    this.#release();
  }

  /** A run is in progress and can take a steer. */
  get running(): boolean {
    return this.#notIdle() && (this.#runActive || this.#omp);
  }

  /** Pi can't take a write now; see the class comment. */
  get busy(): boolean {
    if (this.#omp) return false;
    return this.#hostBusy() || this.#promptPending;
  }

  /** Whether Pi itself could take a write if the person acted now (see personActed). */
  get readyForPerson(): boolean {
    return this.#omp || !this.#hostBusy();
  }

  #hostBusy(): boolean {
    const notIdle = this.#notIdle();
    return (!this.#runActive && notIdle) || this.#treeHolding(notIdle);
  }

  /** A write now would be written now: Pi isn't busy and nothing is waiting ahead of it. */
  get ready(): boolean {
    return !this.busy && (this.#releasing || this.#queue.length === 0);
  }

  /** Sends now, or returns false and sends nothing. */
  send(message: Message, options?: SendOptions): boolean {
    if (!this.ready) return false;
    this.#pi.sendMessage(message, options);
    return true;
  }

  /** Appends to the current branch now, or once Pi can take it. `written` runs when it is written. */
  append(customType: string, data: () => unknown, options?: { key?: string; written?: (data: unknown) => void; origin?: WriteOrigin }): void {
    const key = options?.key;
    if (key !== undefined) this.#queue = this.#queue.filter(item => item.kind !== "append" || item.key !== key);
    const origin = options?.origin ?? "state";
    const item: Queued = { kind: "append", key, customType, data, written: options?.written, origin, branch: this.#branch[origin] };
    if (this.ready) {
      this.#write(item);
      return;
    }
    this.#queue.push(item);
    this.#schedule();
  }

  /** The data a waiting keyed append will write, for readers that must see their own writes. */
  pending(key: string): unknown {
    const item = this.#queue.find(candidate => candidate.kind === "append" && candidate.key === key);
    if (!item || item.kind !== "append" || item.branch !== this.#branch[item.origin]) return undefined;
    // During a move, until that origin's work belongs to the new branch, it is the old branch's.
    if (this.#tree && (item.origin === "advisor" || !this.#tree.restored) && (this.#tree.moved || this.#treeMoved())) return undefined;
    return item.data();
  }

  /** Drop a waiting keyed append. */
  discard(key: string): void {
    this.#queue = this.#queue.filter(item => item.kind !== "append" || item.key !== key);
  }

  /**
   * Returns false when a write now would be written now. Otherwise holds
   * `deliver` and calls it once Pi can take one, saying whether the session
   * moved to another branch meanwhile.
   */
  whenReady(deliver: (branchMoved: boolean) => void, origin: WriteOrigin = "state"): boolean {
    if (this.ready) return false;
    this.#queue.push({ kind: "waiter", deliver, origin, branch: this.#branch[origin] });
    this.#schedule();
    return true;
  }

  #treeHolding(notIdle: boolean): boolean {
    if (!this.#tree) return false;
    if (this.#tree.restored || this.#treeMoved()) return true; // until treeFinished
    // Unmoved: still summarizing while Pi is busy, cancelled once it is idle.
    if (notIdle) return true;
    this.#tree = undefined;
    return false;
  }

  /**
   * Whether the session left the branch it was on when the navigation began.
   * Entries appended since then (a peer's metadata, Pi's own pending entries)
   * only extend that branch; a move puts the session on entries that already
   * existed beyond the starting leaf, or off its path entirely.
   */
  #treeMoved(): boolean {
    const tree = this.#tree;
    if (!tree) return false;
    try {
      const branch = this.#ctx?.sessionManager.getBranch();
      if (!branch) return false;
      const start = tree.startLeaf ? branch.findIndex(entry => entry.id === tree.startLeaf) : -1;
      if (tree.startLeaf && start < 0) return true;
      return branch.slice(start + 1).some(entry => tree.existing.has(entry.id));
    } catch {
      return false;
    }
  }

  #notIdle(): boolean {
    if (!this.#ctx) return false;
    try {
      return !this.#ctx.isIdle();
    } catch {
      return false; // a replaced session's context; nothing left to race
    }
  }

  #leafId(): string | null | undefined {
    try {
      return this.#ctx?.sessionManager.getLeafId?.();
    } catch {
      return undefined;
    }
  }

  #schedule(): void {
    if (this.#poll) return;
    this.#poll = setInterval(() => this.#release(), 250);
    this.#poll.unref?.();
  }

  #release(): void {
    if (this.#releasing) return;
    const busy = this.busy; // also notices a cancelled navigation
    if (this.#queue.length === 0 || busy) {
      if (this.#queue.length === 0 && !this.#tree) this.#stopPoll();
      return;
    }
    this.#releasing = true;
    try {
      // In arrival order. A callback can write (directly, as it is part of
      // this release) or start a run, so readiness is rechecked each step.
      while (this.#queue.length > 0 && !this.busy) {
        const item = this.#queue.shift()!;
        const moved = item.branch !== this.#branch[item.origin];
        try {
          if (item.kind === "waiter") item.deliver(moved);
          else if (!moved) this.#write(item);
        } catch (error) {
          this.#reportError(error);
        }
      }
    } finally {
      this.#releasing = false;
    }
    if (this.#queue.length === 0 && !this.#tree) this.#stopPoll();
  }

  #write(item: Extract<Queued, { kind: "append" }>): void {
    const value = item.data();
    this.#pi.appendEntry(item.customType, value);
    item.written?.(value);
  }

  #stopPoll(): void {
    clearInterval(this.#poll);
    this.#poll = undefined;
  }

  #reset(): void {
    this.#queue = [];
    this.#stopPoll();
    this.#runActive = false;
    this.#promptPending = false;
    this.#tree = undefined;
  }
}
