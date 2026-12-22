import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Agent, type AgentEvent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type StopReason } from "@earendil-works/pi-ai";
import { PrimaryInterruptionState } from "./primary-interruption.ts";
import type { createAgentSession, ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { AdvisorOrchestrator, type OrchestratorHost } from "./orchestrator.ts";
import type { AdvisorModelRegistry } from "./host-compat.ts";
import { AdvisorInbox } from "./advisor-inbox.ts";
import { ADVISOR_COMMUNICATION_TOOLS } from "./advise-tool.ts";
import { ADVISOR_STOP_TOOLS } from "./stop-tools.ts";
import type { PrimaryStopAccess } from "./primary-stop.ts";
import { discoverAdvisorConfigs } from "./watchdog-config.ts";
import { formatAdvisorStatusBar } from "../index.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

type Review = (text: string, call: (name: string, args?: Record<string, unknown>) => Promise<any>, signal: AbortSignal) => Promise<void | StopReason>;

// Substitute only the model/session boundary: real batching, tools, state,
// prompt assembly, resource isolation and host inbox remain in the exercise.
async function harness(t: TestContext, review: Review, options?: { stop?: PrimaryStopAccess; contextTokens?: number; includePrimaryThinking?: boolean; syncBacklog?: unknown; maxBehind?: number; flushTimeoutMs?: number; flushOnSettled?: boolean; unsupportedContextOnSession?: number; zeroConfig?: boolean; watchdogLines?: string[]; modelRegistry?: AdvisorModelRegistry; failSetModelOnCall?: number; blockSessionCreationOn?: number; activeModel?: ExtensionContext["model"]; activeThinkingLevel?: ExtensionContext["thinkingLevel"]; primary?: { isStreaming(): boolean; isAborting(): boolean; isAutoResumeSuppressed(): boolean; hasQueuedWork?(): boolean; deferWhileBusy?: OrchestratorHost["deferWhileBusy"]; refuseSend?(): boolean } }) {
  const cwd = await mkdtemp(join(tmpdir(), "advisor-orchestrator-"));
  const agentDir = join(cwd, "agent-config");
  await mkdir(agentDir);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const inbox = new AdvisorInbox();
  const preserved = deferred();
  const sent: { content: string; details: unknown; options: Parameters<OrchestratorHost["sendCustom"]>[2] }[] = [];
  const reviewFailures: unknown[] = [];
  // Production catches model errors. Test assertions inside a model-boundary
  // callback still have to fail the test, not become a harmless advisor error.
  t.after(() => {
    if (reviewFailures.length > 0) throw new AggregateError(reviewFailures, "Model-boundary test assertions failed");
  });
  const host: OrchestratorHost = {
    sendCustom: (content, details, sendOptions) => {
      if (options?.primary?.refuseSend?.()) return false;
      sent.push({ content, details, options: sendOptions });
      return true;
    },
    preserveAdvice: note => { inbox.enqueue(note); preserved.resolve(); },
    pendingAdvice: owner => inbox.pendingFor(owner),
    reviseAdvice: (owner, id, note, shortTitle, severity, model) => inbox.revise(owner, id, note, shortTitle, severity, model),
    withdrawAdvice: (owner, id) => inbox.withdraw(owner, id),
    currentTool: () => options?.stop?.currentTool() ?? { status: "idle", activeCount: 0 },
    requestStop: (_advisor, id, reason) => options?.stop?.requestStop(id, reason) ?? { requested: false, status: "disabled", message: "No stop grant" },
    isStreaming: () => options?.primary?.isStreaming() ?? false,
    isAborting: () => options?.primary?.isAborting() ?? false,
    isAutoResumeSuppressed: () => options?.primary?.isAutoResumeSuppressed() ?? false,
    hasQueuedWork: () => options?.primary?.hasQueuedWork?.() ?? false,
    deferWhileBusy: deliver => options?.primary?.deferWhileBusy?.(deliver) ?? false,
    setStatus: () => {},
  };
  let sessionCount = 0;
  let sessionDisposals = 0;
  let setModelCallCount = 0;
  const failSetModelOnCall = options?.failSetModelOnCall;
  const blockSessionCreationOn = options?.blockSessionCreationOn;
  const blockedSessionCreationStarted = deferred();
  const blockedSessionCreationRelease = deferred();
  const unsupportedContextOnSession = options?.unsupportedContextOnSession;
  const advisorStates: Array<{
    messages: AgentMessage[];
    isStreaming: boolean;
    streamingMessage?: AgentMessage | null;
    streamMessage?: AgentMessage | null;
    model?: unknown;
    thinkingLevel?: unknown;
  }> = [];
  const createdSessionOptions: Parameters<typeof createAgentSession>[0][] = [];
  const createSession: typeof createAgentSession = async options => {
    sessionCount++;
    createdSessionOptions.push(options);
    if (sessionCount === blockSessionCreationOn) {
      blockedSessionCreationStarted.resolve();
      await blockedSessionCreationRelease.promise;
    }
    assert.ok(options?.customTools);
    for (const name of ADVISOR_COMMUNICATION_TOOLS) {
      assert.ok(options.tools?.includes(name), `${name} must survive the tool allowlist`);
      assert.ok(options.customTools.some(tool => tool.name === name));
    }
    for (const name of ADVISOR_STOP_TOOLS) {
      const granted: boolean = options.tools?.includes("request_stop") ?? false;
      assert.equal(options.customTools.some(tool => tool.name === name), granted, `${name} requires the explicit stop grant`);
      if (granted) assert.ok(options.tools?.includes(name));
    }
    const tools = options.customTools;
    const state = {
      messages: [] as AgentMessage[], isStreaming: false,
      streamingMessage: undefined as AgentMessage | undefined,
      systemPrompt: options.resourceLoader?.getSystemPrompt() ?? "",
      tools,
      model: options.model ?? { contextWindow: 128_000 },
      thinkingLevel: options.thinkingLevel,
    };
    advisorStates.push(state);
    let controller = new AbortController();
    let inFlight = Promise.resolve();
    const listeners = new Set<(event: AgentEvent, signal: AbortSignal) => void>();
    const emit = (event: AgentEvent) => { for (const listener of listeners) listener(event, controller.signal); };
    const finishMessage = (message: AgentMessage) => {
      emit({ type: "message_start", message });
      state.messages.push(message);
      emit({ type: "message_end", message });
    };
    const session = {
      // Faithful to AgentSession: its wrapper flag is not set by Agent.prompt.
      get isStreaming() { return false; },
      agent: {
        state,
        transformContext: undefined as Agent["transformContext"],
        subscribe(listener: (event: AgentEvent, signal: AbortSignal) => void) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        abort() { controller.abort(); },
        waitForIdle() { return inFlight; },
        prompt(messages: AgentMessage[]): Promise<void> {
          controller = new AbortController();
          state.isStreaming = true;
          emit({ type: "agent_start" });
          emit({ type: "turn_start" });
          for (const message of messages) finishMessage(message);
          inFlight = (async () => {
            try {
              const view: AgentMessage[] = await session.agent.transformContext?.(state.messages, controller.signal) ?? state.messages;
              const text = view.map(message => JSON.stringify(message)).join("\n");
              const requestModel = state.model as { provider?: string; id?: string };
              const callTool = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
                const tool = tools.find(candidate => candidate.name === name)!;
                assert.ok(tool, `tool ${name} registered`);
                const toolMessage = {
                  role: "assistant", provider: requestModel.provider ?? "fixture", model: requestModel.id ?? "fixture",
                  content: [{ type: "toolCall", id: "test-call", name, arguments: args }], stopReason: "toolUse",
                } as AssistantMessage;
                finishMessage(toolMessage);
                emit({ type: "tool_execution_start", toolCallId: "test-call", toolName: name, args });
                const result = await tool.execute("test-call", args, controller.signal, undefined, {} as ExtensionContext);
                emit({ type: "tool_execution_end", toolCallId: "test-call", toolName: name, result, isError: false });
                const toolResult = { role: "toolResult", toolCallId: "test-call", toolName: name, content: result.content, isError: false, timestamp: Date.now() } as const;
                finishMessage(toolResult);
                emit({ type: "turn_end", message: toolMessage, toolResults: [toolResult] });
                emit({ type: "turn_start" });
                return { ...result.details as object, reply: result.content.map(part => part.type === "text" ? part.text : "").join("\n") };
              };
              // Tests that speak mean it, so confirm straight away; "draft" stops at the question.
              const result = await review(text, async (name, args) => {
                if (name === "draft") return callTool("advise", args);
                const details = await callTool(name, args);
                return details?.confirmKey ? { ...details, ...await callTool("confirm_advice", { key: details.confirmKey }) } : details;
              }, controller.signal).catch(error => {
                reviewFailures.push(error);
                throw error;
              });
              const message = { role: "assistant", content: [], stopReason: controller.signal.aborted ? "aborted" : result ?? "stop" } as unknown as AgentMessage;
              finishMessage(message);
              emit({ type: "turn_end", message, toolResults: [] });
              emit({ type: "agent_end", messages: state.messages });
            } finally {
              state.isStreaming = false;
            }
          })();
          return inFlight;
        },
      },
      // Wrapper idle is already true, so this signals without awaiting the Agent.
      async abort() { controller.abort(); },
      async setModel(model: NonNullable<ExtensionContext["model"]>) {
        setModelCallCount++;
        if (setModelCallCount === failSetModelOnCall) throw new Error("simulated route auth failure");
        state.model = model;
      },
      setThinkingLevel(level: NonNullable<ExtensionContext["thinkingLevel"]>) { state.thinkingLevel = level; },
      dispose() { sessionDisposals++; controller.abort(); assert.equal(listeners.size, 0, "advisor listeners detach before session disposal"); },
    };
    if (sessionCount === unsupportedContextOnSession) delete (session.agent as { transformContext?: unknown }).transformContext;
    return { session } as unknown as Awaited<ReturnType<typeof createAgentSession>>;
  };
  if (!options?.zeroConfig) {
    await writeFile(join(cwd, "WATCHDOG.yml"), (options?.watchdogLines ?? [
      "main: true",
      `maxBehind: ${options?.maxBehind ?? 1}`,
      ...(options?.flushTimeoutMs !== undefined ? [`flushTimeoutMs: ${options.flushTimeoutMs}`] : []),
      ...(options?.flushOnSettled !== undefined ? [`flushOnSettled: ${options.flushOnSettled}`] : []),
      "advisors:", "  - name: reviewer",
      ...(options?.stop ? ["    tools: [read, grep, glob, request_stop]"] : []),
      ...(options?.contextTokens !== undefined ? [`    contextTokens: ${options.contextTokens}`] : []),
      ...(options?.includePrimaryThinking !== undefined ? [`    includePrimaryThinking: ${options.includePrimaryThinking}`] : []),
      ...(options?.syncBacklog !== undefined
        ? [typeof options.syncBacklog === "object" && options.syncBacklog !== null
            ? `syncBacklog:\n  pauseAt: ${(options.syncBacklog as { pauseAt: number }).pauseAt}\n  resumeAt: ${(options.syncBacklog as { resumeAt: number }).resumeAt}`
            : `syncBacklog: ${options.syncBacklog}`]
        : []), "",
    ]).join("\n"));
  }
  const discovered = await discoverAdvisorConfigs(cwd, agentDir);
  assert.equal(discovered.advisors[0]?.tools?.includes("request_stop") ?? false, Boolean(options?.stop), "the explicit YAML grant must survive discovery");
  const orchestrator = new AdvisorOrchestrator(host, createSession);
  await orchestrator.start(discovered, {
    cwd,
    model: options?.activeModel,
    thinkingLevel: options?.activeThinkingLevel,
  } as ExtensionContext, options?.modelRegistry ?? {} as ModelRuntime, agentDir);
  t.after(() => orchestrator.disposeAll());
  return {
    orchestrator,
    inbox,
    sent,
    whenPreserved: preserved.promise,
    sessionCount: () => sessionCount,
    sessionDisposals: () => sessionDisposals,
    advisorStates,
    createdSessionOptions,
    whenSessionCreationBlocked: blockedSessionCreationStarted.promise,
    releaseSessionCreation: blockedSessionCreationRelease.resolve,
  };
}

function update(orchestrator: AdvisorOrchestrator, final: boolean) {
  orchestrator.onMessage({ role: "user", content: "A new observed step", timestamp: Date.now() });
  orchestrator.onTurnEnd();
  if (final) orchestrator.onAgentSettled();
  else orchestrator.onTurnStart();
}

test("the advisor sees who said what under budget pressure, plus its session status", async t => {
  let reviews = 0;
  const { orchestrator } = await harness(t, async request => {
    reviews++;
    const view = request.split("\n").map(line => JSON.parse(line));
    assert.equal(view.length, 2, "one window notice and one batched update");
    const [windowNotice, batch] = view;
    assert.match(windowNotice.content[0].text, /Session status/);
    assert.match(batch.content[0].text, /Watched conversation/);
    assert.match(batch.content[1].text, /### User/);
    assert.match(batch.content[2].text, /Content omitted by the advisor context budget/);
    assert.match(batch.content[3].text, /### Tool · bash · completed/);
    assert.match(batch.content[5].text, /Session status/);
  }, { contextTokens: 8_000 });
  orchestrator.onMessage({ role: "user", content: "Please check the release. " + "context ".repeat(20_000), timestamp: 1 });
  orchestrator.onMessage({ role: "assistant", content: [{ type: "toolCall", id: "c", name: "bash", arguments: { command: "npm test" } }] } as unknown as AgentMessage);
  orchestrator.onMessage({ role: "toolResult", toolName: "bash", toolCallId: "c", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 1 });
  orchestrator.onTurnEnd();
  orchestrator.onAgentSettled();
  assert.equal(await orchestrator.drainForExit(2_000), true);
  assert.equal(reviews, 1);
});

test("a tool that finishes in a later update is shown with the command it ran", async t => {
  const requests: string[] = [];
  const { orchestrator } = await harness(t, async request => { requests.push(request); });
  orchestrator.onMessage({ role: "assistant", content: [{ type: "toolCall", id: "long", name: "bash", arguments: { command: "npm run slow-suite" } }] } as unknown as AgentMessage);
  orchestrator.onTurnEnd();
  orchestrator.onAgentSettled();
  assert.equal(await orchestrator.drainForExit(2_000), true);
  orchestrator.onMessage({ role: "toolResult", toolName: "bash", toolCallId: "long", content: [{ type: "text", text: "SUITE_OUTPUT" }], isError: false, timestamp: 1 });
  orchestrator.onTurnEnd();
  orchestrator.onAgentSettled();
  assert.equal(await orchestrator.drainForExit(2_000), true);
  assert.equal(requests.length, 2);
  assert.match(requests[0]!, /Tool · bash · awaiting result/);
  const latest = requests[1]!.split("\n").at(-1)!;
  assert.match(latest, /Tool · bash · completed · started earlier/);
  assert.match(latest, /npm run slow-suite/);
  assert.doesNotMatch(requests.join("\n"), /SUITE_OUTPUT/);
});

test("a failed review with primary reasoning retries without resending that reasoning", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "advisor-retry-"));
  const agentDir = join(cwd, "agent-config");
  await mkdir(agentDir);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "WATCHDOG.yml"), "main: true\nmaxBehind: 1\nadvisors:\n  - name: reviewer\n    includePrimaryThinking: true\n");
  const requests: string[] = [];
  const host: OrchestratorHost = {
    sendCustom: () => true, preserveAdvice() {}, pendingAdvice: () => [],
    reviseAdvice: () => false, withdrawAdvice: () => false,
    currentTool: () => ({ status: "idle", activeCount: 0 }),
    requestStop: () => ({ requested: false, status: "disabled", message: "Not enabled" }),
    isStreaming: () => false, isAborting: () => false, isAutoResumeSuppressed: () => false, hasQueuedWork: () => false, setStatus() {},
  };
  const model = { id: "fixture", name: "fixture", provider: "fixture", api: "openai-completions", reasoning: false, input: ["text"], contextWindow: 100_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as NonNullable<ExtensionContext["model"]>;
  const createSession: typeof createAgentSession = async options => {
    const agent = new Agent({
      initialState: {
        model, systemPrompt: options?.resourceLoader?.getSystemPrompt() ?? "",
        tools: options!.customTools!.map(tool => ({ ...tool, execute: (id, args, signal, onUpdate) => tool.execute(id, args, signal, onUpdate, {} as ExtensionContext) })),
      },
      streamFn: (_model, context) => {
        requests.push(JSON.stringify(context.messages));
        const number = requests.length;
        const message: AssistantMessage = {
          role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: number,
          content: [{ type: "text", text: number === 1 ? "" : "Reviewed." }],
          stopReason: number === 1 ? "error" : "stop",
          usage: { input: 100 * number, output: 30 * number, reasoning: 20 * number, cacheRead: 50 * number, cacheWrite: 10 * number, totalTokens: 190 * number, cost: { input: 0.01 * number, output: 0.01 * number, cacheRead: 0.01 * number, cacheWrite: 0.01 * number, total: 0.04 * number } },
        };
        const stream = createAssistantMessageEventStream();
        if (message.stopReason === "error") stream.push({ type: "error", reason: "error", error: message });
        else stream.push({ type: "done", reason: "stop", message });
        stream.end();
        return stream;
      },
    });
    // A host can expire retained history as a run settles. Accounting and the
    // success decision must use events, not an index into that mutable history.
    const detach = agent.subscribe(event => { if (event.type === "agent_end") agent.state.messages = []; });
    return { session: { agent, dispose: () => { detach(); agent.abort(); } } } as unknown as Awaited<ReturnType<typeof createAgentSession>>;
  };
  const orchestrator = new AdvisorOrchestrator(host, createSession);
  t.after(() => orchestrator.disposeAll());
  await orchestrator.start(await discoverAdvisorConfigs(cwd, agentDir), { cwd, model } as ExtensionContext, {}, agentDir);
  orchestrator.onMessage({ role: "assistant", content: [
    { type: "thinking", thinking: "PRIVATE_PRIMARY_REASONING" },
    { type: "text", text: "VISIBLE_TEXT" },
  ], stopReason: "stop" } as unknown as AgentMessage);
  orchestrator.onTurnEnd();
  orchestrator.onAgentSettled();
  assert.equal(await orchestrator.drainForExit(2_000), true);
  assert.equal(requests.length, 2, "the failed review, then its retry");
  assert.match(requests[0]!, /PRIVATE_PRIMARY_REASONING/);
  assert.doesNotMatch(requests[1]!, /PRIVATE_PRIMARY_REASONING/, "the failed attempt's history isn't resent");
  assert.match(requests[1]!, /VISIBLE_TEXT/);
  assert.match(requests[1]!, /history cleared after a failed review/);
  assert.equal(orchestrator.statusOverview()[0]?.includePrimaryThinking, false);
  const usage = orchestrator.statusOverview()[0]!.usage!;
  assert.equal(usage.modelRequests, 2, "the failed attempt counts");
  assert.equal(usage.modelResponses, 2);
  assert.equal(usage.toolRequests, 0);
  assert.deepEqual(usage.tokens, { input: 300, output: 90, cacheRead: 150, cacheWrite: 30 });
  assert.equal(usage.responsesWithUsage, 2);
  assert.equal(usage.responsesWithCost, 2);
  assert.ok(Math.abs(usage.estimatedCostUsd - 0.12) < 1e-9);
  assert.deepEqual(orchestrator.statusOverview()[0]!.usage, usage, "status reads never recount retained history");
  await orchestrator.setPaused(true);
  await orchestrator.setPaused(false);
  await orchestrator.resetRuntimesOnly();
  assert.deepEqual(orchestrator.statusOverview()[0]!.usage, usage, "pause and model-context rebuild retain the runtime ledger");
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(2_000), true);
  assert.equal(orchestrator.statusOverview()[0]!.usage!.modelResponses, 3);
  assert.doesNotMatch(requests[2]!, /PRIVATE_PRIMARY_REASONING/);
  assert.equal(orchestrator.statusOverview()[0]!.status, "running");
  await orchestrator.start(await discoverAdvisorConfigs(cwd, agentDir), { cwd, model } as ExtensionContext, {}, agentDir);
  assert.equal(orchestrator.statusOverview()[0]!.usage!.modelResponses, 0, "a fresh runtime starts a new ledger");
});

test("a late review failure marks the footer without writing to the terminal, and recovery clears it", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "advisor-error-"));
  const agentDir = join(cwd, "agent-config");
  await mkdir(agentDir);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "WATCHDOG.yml"), "main: true\nmaxBehind: 1\nadvisors:\n  - name: reviewer\n");
  const reported: string[] = [];
  const footers: (string | undefined)[] = [];
  let orchestrator!: AdvisorOrchestrator;
  // The footer as the extension renders it, sampled only when the orchestrator says status changed.
  const footer = () => formatAdvisorStatusBar({ runtimeEnabled: true, paused: false, advisors: orchestrator.statusOverview() });
  const host: OrchestratorHost = {
    sendCustom: () => true, preserveAdvice() {}, pendingAdvice: () => [],
    reviseAdvice: () => false, withdrawAdvice: () => false,
    currentTool: () => ({ status: "idle", activeCount: 0 }),
    requestStop: () => ({ requested: false, status: "disabled", message: "Not enabled" }),
    isStreaming: () => false, isAborting: () => false, isAutoResumeSuppressed: () => false, hasQueuedWork: () => false, setStatus() {},
    reportError: message => { reported.push(message); },
    statusChanged: () => { footers.push(footer()); },
  };
  const model = { id: "fixture", name: "fixture", provider: "fixture", api: "openai-completions", reasoning: false, input: ["text"], contextWindow: 100_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as NonNullable<ExtensionContext["model"]>;
  let failNext = true;
  const createSession: typeof createAgentSession = async options => {
    const agent = new Agent({
      initialState: { model, systemPrompt: options?.resourceLoader?.getSystemPrompt() ?? "", tools: [] },
      streamFn: () => {
        const failing = failNext;
        failNext = false;
        const message: AssistantMessage = {
          role: "assistant", provider: model.provider, model: model.id, api: model.api, timestamp: Date.now(),
          content: [{ type: "text", text: failing ? "" : "Reviewed." }],
          stopReason: failing ? "error" : "stop",
          ...(failing ? { errorMessage: "429 rate limited by provider" } : {}),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        const stream = createAssistantMessageEventStream();
        if (failing) stream.push({ type: "error", reason: "error", error: message });
        else stream.push({ type: "done", reason: "stop", message });
        stream.end();
        return stream;
      },
    });
    return { session: { agent, dispose: () => agent.abort() } } as unknown as Awaited<ReturnType<typeof createAgentSession>>;
  };
  const stderr: unknown[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { stderr.push(args); };
  t.after(() => { console.error = originalError; });

  orchestrator = new AdvisorOrchestrator(host, createSession);
  t.after(() => orchestrator.disposeAll());
  await orchestrator.start(await discoverAdvisorConfigs(cwd, agentDir), { cwd, model } as ExtensionContext, {}, agentDir);
  assert.equal(footer(), "advisor: reviewer · fixture ON");

  // The primary settles; the review fails afterwards, with no primary event to refresh anything.
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(2_000), true);
  assert.deepEqual(footers, ["advisor: reviewer · fixture ON ⚠"], "the failure itself refreshes the footer");
  assert.equal(reported.length, 1);
  assert.match(reported[0]!, /reviewer.*429 rate limited by provider/);
  assert.deepEqual(stderr, [], "nothing is written over the editor");
  const failed = orchestrator.statusOverview()[0]!;
  assert.equal(failed.status, "error");
  assert.match(failed.lastError?.message ?? "", /429 rate limited/);

  // The next review succeeds; the mark clears on its own, and status still explains what happened.
  update(orchestrator, true);
  // drainForExit does not wait on an advisor in error, so wait for the recovery itself.
  for (let waited = 0; footers.length < 2 && waited < 2_000; waited += 20) await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(footers, ["advisor: reviewer · fixture ON ⚠", "advisor: reviewer · fixture ON"]);
  const recovered = orchestrator.statusOverview()[0]!;
  assert.equal(recovered.status, "running");
  assert.match(recovered.lastError?.message ?? "", /429 rate limited/, "the last error stays visible in status after recovery");
});

test("an advisor that fails to start is reported and listed, not written to the terminal", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "advisor-start-fail-"));
  const agentDir = join(cwd, "agent-config");
  await mkdir(agentDir);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "WATCHDOG.yml"), "main: true\nadvisors:\n  - name: reviewer\n");
  const reported: string[] = [];
  let statusChanges = 0;
  const host: OrchestratorHost = {
    sendCustom: () => true, preserveAdvice() {}, pendingAdvice: () => [],
    reviseAdvice: () => false, withdrawAdvice: () => false,
    currentTool: () => ({ status: "idle", activeCount: 0 }),
    requestStop: () => ({ requested: false, status: "disabled", message: "Not enabled" }),
    isStreaming: () => false, isAborting: () => false, isAutoResumeSuppressed: () => false, hasQueuedWork: () => false, setStatus() {},
    reportError: message => { reported.push(message); },
    statusChanged: () => { statusChanges++; },
  };
  const stderr: unknown[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { stderr.push(args); };
  t.after(() => { console.error = originalError; });
  const orchestrator = new AdvisorOrchestrator(host, async () => { throw new Error("no credentials for fixture"); });
  t.after(() => orchestrator.disposeAll());
  await orchestrator.start(await discoverAdvisorConfigs(cwd, agentDir), { cwd } as ExtensionContext, {}, agentDir);

  const [entry] = orchestrator.statusOverview();
  assert.equal(entry?.status, "start_failed");
  assert.match(entry?.lastError?.message ?? "", /reviewer.*no credentials for fixture/);
  assert.equal(reported.length, 1);
  assert.ok(statusChanges > 0);
  assert.deepEqual(stderr, []);
  assert.equal(formatAdvisorStatusBar({ runtimeEnabled: true, paused: false, advisors: orchestrator.statusOverview() }), "advisor: OFF ⚠");
});

test("a zero-config default advisor inherits the active chat model and thinking level", async t => {
  const activeModel = { provider: "runtime-only", id: "selected-with-cli", contextWindow: 128_000 } as ExtensionContext["model"];
  const result = await harness(t, async () => {}, {
    zeroConfig: true,
    activeModel,
    activeThinkingLevel: "high",
  });

  assert.deepEqual(result.orchestrator.advisorNames, ["default"]);
  assert.deepEqual(result.orchestrator.advisorLabels, ["default · runtime-only/selected-with-cli"]);
  assert.equal(result.orchestrator.statusOverview()[0]?.model, "runtime-only/selected-with-cli");
  assert.equal(result.orchestrator.transcriptSnapshot()[0]?.model, "runtime-only/selected-with-cli");
  assert.equal(result.orchestrator.usesActiveChatModel, true);
  assert.equal(result.createdSessionOptions[0]?.model, activeModel);
  assert.equal(result.createdSessionOptions[0]?.thinkingLevel, "high");

  const switchedModel = { provider: "runtime-only", id: "switched-live", contextWindow: 128_000 } as ExtensionContext["model"];
  await result.orchestrator.followActiveChatModel(switchedModel, "low");
  assert.equal(result.sessionCount(), 1, "a model switch must not rebuild or discard the advisor runtime");
  assert.equal(result.advisorStates[0]?.model, switchedModel);
  assert.equal(result.advisorStates[0]?.thinkingLevel, "low");
  assert.deepEqual(result.orchestrator.advisorLabels, ["default · runtime-only/switched-live"]);

  await result.orchestrator.resetRuntimesOnly();
  assert.equal(result.createdSessionOptions[1]?.model, switchedModel);
  assert.equal(result.createdSessionOptions[1]?.thinkingLevel, "low");
});

test("a failed chat-route change remains retryable without rebuilding advisor state", async t => {
  const initial = { provider: "chat", id: "initial", contextWindow: 128_000 } as ExtensionContext["model"];
  const switched = { provider: "chat", id: "switched", contextWindow: 128_000 } as ExtensionContext["model"];
  const result = await harness(t, async () => {}, {
    zeroConfig: true,
    activeModel: initial,
    failSetModelOnCall: 1,
  });
  const retained = { role: "user", content: "state that must survive a failed route update" } as AgentMessage;
  result.advisorStates[0]?.messages.push(retained);

  await assert.rejects(result.orchestrator.followActiveChatModel(switched, "low"), /simulated route auth failure/);
  assert.equal(result.advisorStates[0]?.model, initial);
  assert.equal(result.sessionCount(), 1);
  assert.equal(result.sessionDisposals(), 0);

  await result.orchestrator.followActiveChatModel(switched, "low");
  assert.equal(result.advisorStates[0]?.model, switched);
  assert.equal(result.advisorStates[0]?.messages.includes(retained), true);
  assert.equal(result.sessionCount(), 1);
});

test("a chat-route change waits for an in-flight transcript reset and retargets the published child", async t => {
  const initial = { provider: "chat", id: "initial", contextWindow: 128_000 } as ExtensionContext["model"];
  const switched = { provider: "chat", id: "switched", contextWindow: 128_000 } as ExtensionContext["model"];
  const result = await harness(t, async () => {}, {
    zeroConfig: true,
    activeModel: initial,
    blockSessionCreationOn: 2,
  });

  const reset = result.orchestrator.resetRuntimesOnly();
  await result.whenSessionCreationBlocked;
  const follow = result.orchestrator.followActiveChatModel(switched, "low");
  result.releaseSessionCreation();
  await Promise.all([reset, follow]);

  assert.equal(result.sessionCount(), 2);
  assert.equal(result.createdSessionOptions[1]?.model, initial, "the reset began on the old route");
  assert.equal(result.advisorStates[1]?.model, switched, "the queued route change must retarget the replacement child");
  assert.equal(result.advisorStates[1]?.thinkingLevel, "low");
});

test("a partially applied multi-advisor route change retries until every follower converges", async t => {
  const initial = { provider: "chat", id: "initial", contextWindow: 128_000 } as ExtensionContext["model"];
  const switched = { provider: "chat", id: "switched", contextWindow: 128_000 } as ExtensionContext["model"];
  const result = await harness(t, async () => {}, {
    activeModel: initial,
    failSetModelOnCall: 2,
    watchdogLines: [
      "main: true",
      "advisors:",
      "  - name: first-follower",
      "  - name: second-follower",
      "",
    ],
  });

  await assert.rejects(result.orchestrator.followActiveChatModel(switched, "low"), /simulated route auth failure/);
  assert.equal(result.advisorStates[0]?.model, switched);
  assert.equal(result.advisorStates[1]?.model, initial);

  await result.orchestrator.followActiveChatModel(initial, "high");
  assert.equal(result.advisorStates[0]?.model, initial, "returning to the cached route must repair a partial switch");
  assert.equal(result.advisorStates[1]?.model, initial);

  await result.orchestrator.followActiveChatModel(switched, "low");
  assert.equal(result.advisorStates[0]?.model, switched);
  assert.equal(result.advisorStates[1]?.model, switched);
  assert.equal(result.sessionCount(), 2);
  assert.equal(result.sessionDisposals(), 0);
});

test("chat-model changes retarget only unpinned advisors without rebuilding a mixed roster", async t => {
  const initial = { provider: "chat", id: "initial", contextWindow: 128_000 } as ExtensionContext["model"];
  const switched = { provider: "chat", id: "switched", contextWindow: 128_000 } as ExtensionContext["model"];
  const pinned = { provider: "review", id: "fixed", contextWindow: 128_000 } as NonNullable<ExtensionContext["model"]>;
  const result = await harness(t, async () => {}, {
    activeModel: initial,
    activeThinkingLevel: "high",
    watchdogLines: [
      "main: true",
      "advisors:",
      "  - name: follows-chat",
      "  - name: pinned",
      "    model: review/fixed",
      "",
    ],
    modelRegistry: {
      find: (provider, id) => provider === "review" && id === "fixed" ? pinned : undefined,
    },
  });

  assert.deepEqual(result.orchestrator.advisorNames, ["follows-chat", "pinned"]);
  assert.equal(result.sessionCount(), 2);
  assert.equal(result.advisorStates[0]?.model, initial);
  assert.equal(result.advisorStates[1]?.model, pinned);
  const retainedFollowerMessage = { role: "user", content: "retained follower review state" } as AgentMessage;
  const retainedPinnedMessage = { role: "user", content: "retained pinned review state" } as AgentMessage;
  result.advisorStates[0]?.messages.push(retainedFollowerMessage);
  result.advisorStates[1]?.messages.push(retainedPinnedMessage);

  await result.orchestrator.followActiveChatModel(switched, "low");
  assert.equal(result.sessionCount(), 2, "route changes must preserve both child sessions");
  assert.equal(result.sessionDisposals(), 0, "route changes must not discard advisor state");
  assert.equal(result.advisorStates[0]?.model, switched);
  assert.equal(result.advisorStates[0]?.thinkingLevel, "low");
  assert.equal(result.advisorStates[1]?.model, pinned);
  assert.equal(result.advisorStates[1]?.thinkingLevel, undefined);
  assert.equal(result.advisorStates[0]?.messages.includes(retainedFollowerMessage), true);
  assert.equal(result.advisorStates[1]?.messages.includes(retainedPinnedMessage), true);
});

test("an OMP child fails closed on stop access and unsupported context hooks", async t => {
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  const cwd = await mkdtemp(join(tmpdir(), "advisor-unsupported-context-"));
  const agentDir = join(cwd, "agent-config");
  await mkdir(agentDir);
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "WATCHDOG.yml"), "main: true\nadvisors:\n  - name: unsafe-stop\n    tools: [read, request_stop]\n");
  const discovered = await discoverAdvisorConfigs(cwd, agentDir);
  let disposed = 0;
  const createSession: typeof createAgentSession = async options => {
    const ompOptions = options as typeof options & { toolNames?: string[] };
    assert.equal(ompOptions.toolNames?.includes("request_stop"), false);
    assert.equal(ompOptions.toolNames?.includes("current_tool"), false);
    assert.equal(options?.customTools?.some(tool => tool.name === "request_stop" || tool.name === "current_tool"), false);
    return ({
    session: {
      agent: {
        state: { messages: [], isStreaming: false, systemPrompt: "", tools: [], model: { contextWindow: 128_000 } },
        subscribe: () => () => {},
        abort: () => {},
        waitForIdle: async () => {},
        prompt: async () => {},
      },
      setAdvisorEnabled: () => {},
      abort: async () => {},
      dispose: () => { disposed++; },
    },
  }) as unknown as Awaited<ReturnType<typeof createAgentSession>>;
  };
  const host: OrchestratorHost = {
    sendCustom: () => true, preserveAdvice: () => {}, pendingAdvice: () => [],
    reviseAdvice: () => false, withdrawAdvice: () => false,
    currentTool: () => ({ status: "idle", activeCount: 0 }),
    requestStop: () => ({ requested: false, status: "disabled", message: "No stop grant" }),
    isStreaming: () => false, isAborting: () => false, isAutoResumeSuppressed: () => false,
    hasQueuedWork: () => false, setStatus: () => {},
  };
  const orchestrator = new AdvisorOrchestrator(host, createSession);
  await orchestrator.start(
    discovered,
    { cwd, models: {}, modelRegistry: {} } as unknown as ExtensionContext,
    {},
    agentDir,
  );
  assert.equal(disposed, 1);
  assert.deepEqual(orchestrator.advisorNames, []);
  await orchestrator.disposeAll();
});

test("a failed context reset disposes both the unsupported replacement and halted old child", async t => {
  t.mock.method(console, "error", () => {});
  const { orchestrator, sessionCount, sessionDisposals } = await harness(t, async () => {}, {
    unsupportedContextOnSession: 2,
  });
  await orchestrator.resetRuntimesOnly();
  assert.equal(sessionCount(), 2);
  assert.equal(sessionDisposals(), 2);
  assert.equal(orchestrator.statusOverview()[0]?.status, "error");
});

test("a note nobody confirmed reaches nobody, and can still be confirmed after waiting to see", async t => {
  let review = 0;
  let key = "";
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
    if (++review === 1) key = (await call("draft", { note: "The retry path is untested", severity: "blocker" })).confirmKey;
    if (review === 3) {
      assert.equal((await call("confirm_advice", { key, note: "Retry is untested", severity: "concern" })).sent, true);
      assert.equal((await call("confirm_advice", { key })).sent, false, "a key sends its note once");
    }
  });
  for (let i = 0; i < 2; i++) {
    update(orchestrator, true);
    assert.equal(await orchestrator.drainForExit(1000), true);
    assert.deepEqual([...inbox.items, ...sent], []);
  }
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.deepEqual(inbox.items.map(({ note, severity }) => ({ note, severity })), [{ note: "Retry is untested", severity: "concern" }]);
});

test("\"are you sure?\" says what sending does, what became of earlier notes, and what the agent did meanwhile", async t => {
  let streaming = true;
  let review = 0;
  const replies: string[] = [];
  const reviewing = deferred();
  const agentMovedOn = deferred();
  const { orchestrator, inbox } = await harness(t, async (_text, call) => {
    review++;
    if (review === 1) {
      replies.push((await call("draft", { note: "First thing", severity: "concern" })).reply);
      await call("advise", { note: "Said while it worked", severity: "concern", ShortTitle: "Timer leak" });
    }
    if (review === 2) {
      await call("advise", { note: "Said while idle", severity: "nit", ShortTitle: "Rename flag" });
      await call("advise", { note: "Also said while idle", severity: "nit", ShortTitle: "Stale comment" });
    }
    if (review === 3) {
      reviewing.resolve();
      await agentMovedOn.promise;
      replies.push((await call("draft", { note: "One more thing", severity: "concern" })).reply);
    }
  }, { primary: { isStreaming: () => streaming, isAborting: () => false, isAutoResumeSuppressed: () => false } });

  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  streaming = false;
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  inbox.dismiss(inbox.items.find(item => item.shortTitle === "Stale comment")!.id); // the person removes it
  update(orchestrator, true);
  await reviewing.promise;
  orchestrator.onMessage({ role: "user", content: "Never mind, I already fixed it", timestamp: Date.now() });
  agentMovedOn.resolve();
  assert.equal(await orchestrator.drainForExit(1000), true);

  assert.match(replies[0]!, /interrupts the agent/u);
  assert.doesNotMatch(replies[0]!, /Your notes so far/u, "nothing has been said yet");
  assert.match(replies[1]!, /isn't working right now/u);
  assert.match(replies[1]!, /1 sent to the agent, 1 waiting, 1 dismissed by the person/u);
  assert.match(replies[1]!, /Timer leak \(concern, sent/u);
  assert.match(replies[1]!, /Rename flag \(nit, waiting/u);
  assert.match(replies[1]!, /Stale comment \(nit, dismissed by the person/u);
  assert.match(replies[1]!, /Never mind, I already fixed it/u);
});

test("real review tools revise/withdraw deferred notes before review releases them", async t => {
  let firstId = "";
  const reviewing = deferred();
  const finishReview = deferred();
  const { orchestrator, inbox } = await harness(t, async (_text, call) => {
    firstId = (await call("advise", { note: "Check tag policy", severity: "concern" })).adviceId;
    const pending = await call("pending_advice");
    assert.deepEqual(pending.pending.map((note: any) => note.adviceId), [firstId]);
    assert.equal((await call("revise_advice", { adviceId: firstId, note: "Check tag rule type" })).changed, true);
    reviewing.resolve();
    await finishReview.promise;
  });
  update(orchestrator, true);
  await reviewing.promise;
  assert.equal(inbox.items.length, 0, "still held while review is running");
  finishReview.resolve();
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.deepEqual(inbox.items.map(note => note.note), ["Check tag rule type"]);
  assert.equal(inbox.items[0]!.adviceId, firstId);
});

test("notes and revisions show the model that generated their tool call across a live route switch", async t => {
  const oldRequestStarted = deferred();
  const letOldModelAdvise = deferred();
  let adviceId = "";
  let review = 0;
  const modelA = { provider: "route", id: "model-a", contextWindow: 128_000 } as NonNullable<ExtensionContext["model"]>;
  const modelB = { provider: "route", id: "model-b", contextWindow: 128_000 } as NonNullable<ExtensionContext["model"]>;
  const { orchestrator, inbox } = await harness(t, async (_text, call) => {
    review++;
    if (review === 1) {
      oldRequestStarted.resolve();
      await letOldModelAdvise.promise;
      adviceId = (await call("advise", { note: "Generated by A", severity: "concern" })).adviceId;
    } else {
      await call("update_advice", { targetId: adviceId, note: "Revised by B" });
    }
  }, { activeModel: modelA });

  update(orchestrator, true);
  await oldRequestStarted.promise;
  await orchestrator.followActiveChatModel(modelB, "low");
  letOldModelAdvise.resolve();
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(inbox.items[0]?.model, "route/model-a", "the in-flight A request is not mislabeled after live state switches to B");

  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(inbox.items[0]?.note, "Revised by B");
  assert.equal(inbox.items[0]?.model, "route/model-b", "an in-place revision adopts the route that generated its replacement text");
});

test("real review tools can withdraw deferred notes before review releases them", async t => {
  const reviewing = deferred();
  const finishReview = deferred();
  const { orchestrator, inbox } = await harness(t, async (_text, call) => {
    const note = await call("advise", { note: "Login pending", severity: "concern" });
    assert.equal((await call("withdraw_advice", { adviceId: note.adviceId })).changed, true);
    reviewing.resolve();
    await finishReview.promise;
  });
  update(orchestrator, true);
  await reviewing.promise;
  finishReview.resolve();
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.deepEqual(inbox.items, []);
});

for (const runningAfter of [false, true]) {
  test(`notes held while the primary compacts stay revisable and withdrawable; once it can take them they ${runningAfter ? "go into the run that continues" : "wait in the inbox, starting no turn"}`, async t => {
    let busy = true;
    let streaming = false;
    const waiting: ((branchMoved: boolean) => void)[] = [];
    let review = 0;
    const ids: string[] = [];
    const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
      review++;
      if (review === 1) {
        ids.push((await call("advise", { note: "Retry path is untested", severity: "blocker" })).adviceId);
        ids.push((await call("advise", { note: "Rename the flag", severity: "concern" })).adviceId);
        return;
      }
      const pending = await call("pending_advice");
      assert.deepEqual(pending.pending.map((note: any) => note.adviceId), ids);
      assert.equal((await call("revise_advice", { adviceId: ids[0], note: "Retry path fails on timeout" })).changed, true);
      assert.equal((await call("withdraw_advice", { adviceId: ids[1] })).changed, true);
    }, {
      primary: {
        isStreaming: () => streaming, isAborting: () => false, isAutoResumeSuppressed: () => false,
        deferWhileBusy: deliver => {
          if (busy) waiting.push(deliver);
          return busy;
        },
      },
    });

    update(orchestrator, true);
    assert.equal(await orchestrator.drainForExit(1000), true);
    update(orchestrator, true);
    assert.equal(await orchestrator.drainForExit(1000), true);
    assert.deepEqual([sent.length, inbox.items.length], [0, 0], "nothing reaches the primary while it compacts");

    busy = false;
    streaming = runningAfter;
    for (const deliver of waiting.splice(0)) deliver(false);
    const delivered = runningAfter ? sent.map(item => item.content) : inbox.items.map(item => item.note);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0]!, /Retry path fails on timeout/);
    assert.equal(runningAfter ? inbox.items.length : sent.length, 0);
  });
}

test("a note held across a /tree move is dropped, even if advisors are turned off before Pi can take it", async t => {
  let release: ((branchMoved: boolean) => void) | undefined;
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
    await call("advise", { note: "Retry path is untested", severity: "blocker" });
  }, {
    primary: {
      isStreaming: () => false, isAborting: () => false, isAutoResumeSuppressed: () => false,
      deferWhileBusy: deliver => { release ??= deliver; return true; },
    },
  });
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  await orchestrator.disposeAll();
  release!(true);
  assert.deepEqual([sent.length, inbox.items.length], [0, 0]);
});

test("a note held across a /tree move is dropped: it is about a conversation the person left", async t => {
  let release: ((branchMoved: boolean) => void) | undefined;
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
    await call("advise", { note: "Retry path is untested", severity: "blocker" });
  }, {
    primary: {
      isStreaming: () => false, isAborting: () => false, isAutoResumeSuppressed: () => false,
      deferWhileBusy: deliver => { release = deliver; return true; },
    },
  });
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  release!(true);
  assert.deepEqual([sent.length, inbox.items.length], [0, 0]);
});

test("a note held while the primary compacts goes to the inbox if advisors are turned off before it is delivered", async t => {
  let release: ((branchMoved: boolean) => void) | undefined;
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
    await call("advise", { note: "Retry path is untested", severity: "blocker" });
  }, {
    primary: {
      isStreaming: () => false, isAborting: () => false, isAutoResumeSuppressed: () => false,
      deferWhileBusy: deliver => { release ??= deliver; return true; },
    },
  });
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  await orchestrator.disposeAll();
  release!(false);
  assert.equal(sent.length, 0, "a retired roster starts no turn");
  assert.deepEqual(inbox.items.map(note => note.note), ["Retry path is untested"]);
});

test("a blocker the primary refuses is held and delivered once into a run, and is not counted as delivered before then", async t => {
  let refuse = true;
  let streaming = false;
  let asks = 0;
  let release: ((branchMoved: boolean) => void) | undefined;
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
    await call("advise", { note: "Retry path is untested", severity: "blocker" });
  }, {
    primary: {
      isStreaming: () => streaming, isAborting: () => false, isAutoResumeSuppressed: () => false,
      refuseSend: () => refuse,
      // Not busy when routing asks; the send is refused because Pi became busy in between.
      deferWhileBusy: deliver => {
        if (!refuse || ++asks === 1) return false;
        release = deliver;
        return true;
      },
    },
  });
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.deepEqual([sent.length, inbox.items.length], [0, 0]);
  refuse = false;
  streaming = true;
  release!(false);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.content, /Retry path is untested/);
  assert.deepEqual(inbox.items, []);
});

test("pending IDs survive a model-context rebuild and remain withdrawable", async t => {
  let id = "";
  let turn = 0;
  const { orchestrator, inbox, sessionCount } = await harness(t, async (text, call) => {
    if (++turn === 1) id = (await call("advise", { note: "Still investigating", severity: "concern" })).adviceId;
    else {
      assert.match(text, /model context was rebuilt/);
      const pending = await call("pending_advice");
      assert.equal(pending.pending[0].adviceId, id);
      assert.equal((await call("withdraw_advice", { adviceId: id })).changed, true);
    }
  });
  update(orchestrator, false);
  await orchestrator.drainForExit(1000);
  await orchestrator.resetRuntimesOnly();
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(sessionCount(), 2);
  assert.deepEqual(inbox.items, []);
});

test("an opted-in advisor's notebook carries across a model-context rebuild as its own earlier note", async t => {
  let turn = 0;
  const { orchestrator, createdSessionOptions } = await harness(t, async (text, call) => {
    if (++turn === 1) {
      assert.doesNotMatch(text, /Your notebook/, "nothing to hand over yet");
      await call("notebook", { text: "Scott wants a small app." });
      const replaced = await call("notebook", { text: "Scott wants a tiny single-user app; keep it simple." });
      assert.equal(replaced.previous, "Scott wants a small app.", "a rewrite shows the note it replaced");
    } else {
      assert.match(text, /model context was rebuilt/);
      assert.match(text, /Your notebook, written by you/);
      assert.match(text, /not something they said/);
      assert.match(text, /tiny single-user app/);
      assert.doesNotMatch(text, /Scott wants a small app/, "only the latest note is handed over");
    }
  }, { watchdogLines: ["main: true", "maxBehind: 1", "notebook: true", "advisors:", "  - name: reviewer", ""] });
  update(orchestrator, false);
  await orchestrator.drainForExit(1000);
  await orchestrator.resetRuntimesOnly();
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(turn, 2);
  for (const options of createdSessionOptions) assert.ok(options?.tools?.includes("notebook"));
  assert.match(createdSessionOptions[0]!.resourceLoader!.getSystemPrompt() ?? "", /Keeping the bigger picture/);
});

test("the notebook is absent unless opted in", async t => {
  const { orchestrator, createdSessionOptions } = await harness(t, async () => {});
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.ok(!createdSessionOptions[0]!.customTools!.some(tool => tool.name === "notebook"));
  assert.doesNotMatch(createdSessionOptions[0]!.resourceLoader!.getSystemPrompt() ?? "", /notebook/i);
});

test("pausing during review does not release notes even when an aborted prompt resolves", async t => {
  let turn = 0;
  const reviewing = deferred();
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call, signal) => {
    turn++;
    if (turn === 1) {
      await call("advise", { note: "Needs a second look", severity: "concern" });
      reviewing.resolve();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
  });
  update(orchestrator, true);
  await reviewing.promise;
  await orchestrator.setPaused(true);
  assert.deepEqual(inbox.items, []);
  assert.deepEqual(sent, []);
  await orchestrator.setPaused(false);
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.deepEqual(inbox.items, []);
});

test("a provider error that resolves normally does not count as a completed review", async t => {
  t.mock.method(console, "error", () => {});
  const recovered = deferred();
  let turn = 0;
  const { orchestrator, inbox } = await harness(t, async (_text, call) => {
    turn++;
    if (turn === 1) {
      await call("advise", { note: "Check before shipping", severity: "concern" });
      return "error";
    } else if (turn === 2) return "error";
    else {
      const pending = await call("pending_advice");
      assert.equal(pending.pending.length, 0, "failed review notes were discarded");
      recovered.resolve();
    }
  }, { includePrimaryThinking: true });
  update(orchestrator, true);
  await orchestrator.drainForExit(1000);
  assert.equal(turn, 2, "existing thinking-stripped retry was exercised");
  assert.equal(inbox.items.length, 0);
  update(orchestrator, true);
  await recovered.promise;
  assert.equal(turn, 3);
  assert.equal(inbox.items.length, 0);
});

for (const action of ["pause/resume", "reset", "dispose"] as const) {
  test(`${action} waits for the directly prompted Agent before proceeding`, { timeout: 5000 }, async t => {
    let turn = 0;
    const reviewingFinal = deferred();
    const aborted = deferred();
    const finishCleanup = deferred();
    t.after(() => finishCleanup.resolve());
    const { orchestrator, inbox, sent, sessionCount } = await harness(t, async (_text, call, signal) => {
      turn++;
      if (turn === 1) {
        await call("advise", { note: "Check this assumption", severity: "concern" });
        reviewingFinal.resolve();
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        aborted.resolve();
        await finishCleanup.promise;
      }
    });
    update(orchestrator, true);
    await reviewingFinal.promise;

    const transition = action === "reset"
      ? orchestrator.resetRuntimesOnly()
      : action === "dispose"
        ? orchestrator.disposeAll()
        : Promise.all([orchestrator.setPaused(true), orchestrator.setPaused(false)]);
    let transitioned = false;
    const completed = transition.then(() => { transitioned = true; });
    await aborted.promise;
    assert.equal(transitioned, false, "Agent cancellation cleanup is still in flight");
    assert.equal(sessionCount(), 1, "a transition cannot build or leak a replacement session early");
    assert.equal(inbox.items.length, 0);
    assert.equal(sent.length, 0);
    finishCleanup.resolve();
    await completed;
    assert.equal(inbox.items.length, 0, "the cancelled final review cannot flush after the transition");
    if (action !== "dispose") {
      update(orchestrator, true);
      assert.equal(await orchestrator.drainForExit(1000), true);
      assert.equal(inbox.items.length, 0);
    }
    assert.equal(sessionCount(), action === "reset" ? 2 : 1);
  });
}

test("dispose racing a reset cannot create an orphan replacement runtime", { timeout: 5000 }, async t => {
  const reviewing = deferred();
  const aborted = deferred();
  const finishCleanup = deferred();
  t.after(() => finishCleanup.resolve());
  const { orchestrator, sessionCount } = await harness(t, async (_text, _call, signal) => {
    reviewing.resolve();
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    aborted.resolve();
    await finishCleanup.promise;
  });
  update(orchestrator, true);
  await reviewing.promise;
  const reset = orchestrator.resetRuntimesOnly();
  await aborted.promise;
  const dispose = orchestrator.disposeAll();
  finishCleanup.resolve();
  await Promise.all([reset, dispose]);
  assert.equal(sessionCount(), 1, "reset observed disposal before constructing a replacement");
  assert.deepEqual(orchestrator.statusOverview(), []);
});

for (const includePrimaryThinking of [undefined, true, false]) {
  test(`primary reasoning is ${includePrimaryThinking === true ? "included on explicit opt-in" : "excluded"} (${String(includePrimaryThinking)})`, async t => {
    let checked = false;
    const { orchestrator } = await harness(t, async text => {
      checked = true;
      assert.match(text, /VISIBLE_ACTION/);
      assert.equal(text.includes("PRIMARY_REASONING_MARKER"), includePrimaryThinking === true);
    }, { includePrimaryThinking });
    orchestrator.onMessage({ role: "assistant", content: [{ type: "thinking", thinking: "PRIMARY_REASONING_MARKER" }, { type: "text", text: "VISIBLE_ACTION" }], stopReason: "stop" } as unknown as AgentMessage);
    orchestrator.onTurnEnd();
    orchestrator.onAgentSettled();
    assert.equal(await orchestrator.drainForExit(1000), true);
    assert.equal(checked, true);
  });
}

test("pending advice survives history eviction and remains withdrawable", async t => {
  let id = "";
  let turn = 0;
  const { orchestrator, inbox } = await harness(t, async (text, call) => {
    turn++;
    if (turn === 1) id = (await call("advise", { note: "Keep this pending concern", severity: "concern" })).adviceId;
    else if (turn === 3) {
      assert.doesNotMatch(text, /OLD_OBSERVATION/);
      const pending = await call("pending_advice");
      assert.equal(pending.pending[0].adviceId, id);
      await call("withdraw_advice", { adviceId: id });
    }
  }, { contextTokens: 8192 });
  orchestrator.onMessage({ role: "user", content: "OLD_OBSERVATION", timestamp: 1 });
  orchestrator.onTurnEnd();
  orchestrator.onTurnStart();
  await orchestrator.drainForExit(1000);
  orchestrator.onMessage({ role: "user", content: "A new investigation: " + "x".repeat(50_000), timestamp: 2 });
  orchestrator.onTurnEnd();
  orchestrator.onTurnStart();
  await orchestrator.drainForExit(1000);
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(turn, 3);
  assert.equal(inbox.items.length, 0);
  const status = orchestrator.statusOverview()[0]!;
  assert.equal(status.context?.limitTokens, 8192);
  assert.ok(status.context!.estimatedTokens <= 8192);
  assert.equal(status.context?.trimmed, true);
});

test("tool lifecycle never wakes an advisor, while a scheduled wake gets live stop metadata", async t => {
  const activity = { targetId: "execution-1", toolCallId: "primary-sleep-1", toolName: "bash", summary: "sleep 180", startedAt: Date.now() };
  const calls: string[] = [];
  let reviews = 0;
  const { orchestrator } = await harness(t, async (text, call) => {
    reviews++;
    assert.match(text, /Current primary tool state/);
    assert.match(text, /primary-sleep-1/);
    assert.match(text, /execution-1/);
    const result = await call("request_stop", { targetId: activity.targetId, reason: "Explicit user-requested sleep cancellation test" });
    assert.equal(result.requested, true);
  }, {
    stop: {
      currentTool: () => ({ status: "ready", tool: activity, activeCount: 1 }),
      requestStop: (id, reason) => {
        assert.equal(reason, "Explicit user-requested sleep cancellation test");
        calls.push(id);
        return { requested: true, status: "requested", message: "Cancellation requested, not confirmed" };
      },
    },
  });

  // The host controller may observe any number of starts; none is an advisor
  // scheduler event. Only the ordinary turn boundary below causes a review.
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(reviews, 0);
  orchestrator.onMessage({ role: "user", content: "Observe this call and stop the diagnostic sleep", timestamp: Date.now() });
  orchestrator.onTurnEnd();
  orchestrator.onAgentSettled();
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(reviews, 1);
  assert.deepEqual(calls, [activity.targetId]);
});

for (const reason of ["length", "deferred"] as const) {
  test(`${reason} responses retain notes until a genuinely completed review`, async t => {
    t.mock.method(console, "error", () => {});
    let turn = 0;
    let id = "";
    const { orchestrator, inbox, whenPreserved } = await harness(t, async (_text, call) => {
      turn++;
      if (turn === 1) {
        await call("advise", { note: "Reconsider this", severity: "concern" });
        return reason;
      } else if (turn === 2) return "error";
      else {
        const result = await call("advise", { note: "Reconsider this", severity: "concern" });
        id = result.adviceId;
      }
    }, { includePrimaryThinking: true });
    update(orchestrator, true);
    await orchestrator.drainForExit(1000);
    assert.equal(turn, 2);
    assert.equal(inbox.items.length, 0);
    update(orchestrator, true);
    await whenPreserved;
    assert.equal(inbox.items.length, 1);
    assert.equal(inbox.items[0]!.adviceId, id);
    assert.equal(inbox.items[0]!.note, "Reconsider this");
  });
}

for (const severity of [undefined, "nit", "concern"] as const) {
  test(`late ${severity ?? "default"} notes can be read, dismissed and cleared without reaching the primary`, async t => {
    const ids: string[] = [];
    let turn = 0;
    const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
      if (++turn <= 2) ids.push((await call("advise", { note: `Late observation ${turn}`, severity })).adviceId);
      else assert.equal((await call("pending_advice")).total, 0, "user-discarded notes do not return");
    });
    for (let i = 0; i < 2; i++) {
      update(orchestrator, true);
      assert.equal(await orchestrator.drainForExit(1000), true);
    }
    assert.deepEqual(inbox.items.map(note => note.adviceId), ids);
    assert.deepEqual(inbox.items.map(note => note.note), ["Late observation 1", "Late observation 2"]);
    assert.deepEqual(sent, []);
    assert.equal(inbox.dismiss(inbox.items[0]!.id), true);
    assert.deepEqual(inbox.items.map(note => note.adviceId), [ids[1]]);
    inbox.clear();
    update(orchestrator, true);
    assert.equal(await orchestrator.drainForExit(1000), true);
    assert.equal(inbox.items.length, 0);
    assert.equal(sent.length, 0);
  });
}

test("revision duplicate tracking stays wired before and after a model-context rebuild", async t => {
  let turn = 0;
  let id = "";
  const { orchestrator, inbox, sessionCount } = await harness(t, async (_text, call) => {
    if (++turn === 1) {
      id = (await call("advise", { note: "Original observation", severity: "concern" })).adviceId;
      return;
    }
    if (turn <= 3) {
      const text = `Updated observation ${turn}`;
      assert.equal((await call("revise_advice", { adviceId: id, note: text })).changed, true);
      assert.equal((await call("advise", { note: text.toUpperCase(), severity: "concern" })).suppressed, true);
      assert.equal((await call("advise", { note: `Independent observation ${turn}`, severity: "nit" })).suppressed, false);
      return;
    }
    if (turn === 4) {
      const temp = await call("advise", { note: "Temporary post-rebuild note", severity: "concern" });
      assert.equal((await call("withdraw_advice", { adviceId: temp.adviceId })).changed, true);
      return;
    }
    if (turn === 5) {
      const reRaised = await call("advise", { note: "Temporary post-rebuild note", severity: "concern" });
      assert.equal(reRaised.suppressed, false, "withdrawn note post-rebuild must not be permanently blocked");
      return;
    }
  });
  for (let step = 1; step <= 5; step++) {
    if (step === 3) await orchestrator.resetRuntimesOnly();
    update(orchestrator, true);
    assert.equal(await orchestrator.drainForExit(1000), true);
  }
  assert.equal(sessionCount(), 2);
  assert.deepEqual(inbox.items.map(note => note.note), ["Updated observation 3", "Independent observation 2", "Independent observation 3", "Temporary post-rebuild note"]);
  assert.equal(inbox.items[0]!.adviceId, id);
});

test("a real primary abort stays stopped after signal cleanup and advisor reconstruction", async t => {
  const interruption = new PrimaryInterruptionState();
  const primary: Agent = new Agent({
    streamFn: model => {
      primary.abort();
      const message: AssistantMessage = {
        role: "assistant", content: [], stopReason: "stop", api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    },
  });
  const detach = primary.subscribe(event => { if (event.type === "agent_start") interruption.watch(primary.signal); });
  t.after(() => { detach(); interruption.stopWatching(); });
  await primary.prompt("A primary operation the user stops.");
  assert.equal(primary.signal, undefined, "the transient signal is gone after settlement");
  assert.equal(interruption.autoResumeSuppressed, true);

  let note = 0;
  // The host owns the stop, so even an advisor created after the abort cannot
  // undo it by initializing fresh model/runtime state.
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
    await call("advise", { note: `Late blocker ${++note}`, severity: "blocker" });
  }, { primary: {
    isStreaming: () => primary.state.isStreaming,
    isAborting: () => primary.signal?.aborted === true,
    isAutoResumeSuppressed: () => interruption.autoResumeSuppressed,
  } });
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(inbox.items.length, 1);
  assert.equal(sent.length, 0, "the late blocker did not restart the stopped primary");
  inbox.clear();
  interruption.resume();
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(inbox.items.length, 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.options.triggerTurn, true, "an explicit resume restores normal blocker routing");
});

for (const boundary of ["completion", "abort"] as const) {
  test(`a queued aside is rechecked if primary ${boundary} occurs before handoff`, async t => {
    let streaming = true;
    const interruption = new PrimaryInterruptionState();
    const controller = new AbortController();
    interruption.watch(controller.signal);
    t.after(() => interruption.stopWatching());
    const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
      await call("advise", { note: "Queued before the primary stopped", severity: "nit" });
    }, { primary: {
      isStreaming: () => streaming,
      isAborting: () => controller.signal.aborted,
      isAutoResumeSuppressed: () => interruption.autoResumeSuppressed,
    } });
    const enqueued = deferred();
    let release!: () => void;
    // Hold the public scheduler boundary, not private orchestrator state.
    t.mock.method(globalThis, "queueMicrotask", (callback: () => void) => { release = callback; enqueued.resolve(); });
    update(orchestrator, true);
    await enqueued.promise;
    assert.equal(inbox.items.length, 0);
    assert.equal(sent.length, 0);
    if (boundary === "abort") controller.abort();
    else streaming = false;
    release();
    assert.equal(await orchestrator.drainForExit(1000), true);
    assert.equal(inbox.items.length, 1);
    assert.equal(sent.length, 0);
    inbox.clear();
    assert.equal(inbox.items.length, 0);
  });
}

test("three continuing primary turns produce one advisor wake with one combined delta", async t => {
  const reviews: string[] = [];
  const { orchestrator, advisorStates } = await harness(t, async text => { reviews.push(text); }, { maxBehind: 3 });
  for (let turn = 1; turn <= 3; turn++) {
    orchestrator.onMessage({ role: "user", content: `batched-turn-${turn}`, timestamp: turn });
    orchestrator.onTurnEnd();
    orchestrator.onTurnStart();
    if (turn < 3) assert.equal(reviews.length, 0);
  }
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(reviews.length, 1);
  for (let turn = 1; turn <= 3; turn++) assert.match(reviews[0]!, new RegExp(`batched-turn-${turn}`));
  const status = orchestrator.statusOverview()[0]!;
  assert.equal(status.wakes, 1);
  assert.equal(status.modelRequests, 1);

  // The stream viewer reads the advisor's own session: its context contains the
  // observed turns and the review it produced.
  const snapshots = orchestrator.transcriptSnapshot();
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0]!.name, "reviewer");
  assert.equal(snapshots[0]!.streaming, false);
  const transcript = snapshots[0]!.messages.map(m => JSON.stringify(m)).join("\n");
  assert.match(transcript, /batched-turn-3/);
  assert.equal(orchestrator.transcriptSnapshot("reviewer").length, 1, "name filter selects the advisor");
  assert.equal(orchestrator.transcriptSnapshot("nope").length, 0, "unknown names select nothing");

  // OMP names the live field `streamMessage`; Pi uses `streamingMessage`.
  const state = advisorStates.at(-1)!;
  state.isStreaming = true;
  state.streamMessage = { role: "assistant", content: [{ type: "text", text: "OMP live review" }] } as AgentMessage;
  const live = orchestrator.transcriptSnapshot()[0]!;
  assert.equal(live.streaming, true);
  assert.match(live.messages.map(message => JSON.stringify(message)).join("\n"), /OMP live review/);
});

test("settlement with flushOnSettled off does not wake short runs before the shared turn threshold", async t => {
  const reviews: string[] = [];
  const { orchestrator } = await harness(t, async text => { reviews.push(text); }, { maxBehind: 3, flushOnSettled: false });
  for (let run = 1; run <= 3; run++) {
    orchestrator.onMessage({ role: "user", content: `short-run-${run}`, timestamp: run });
    orchestrator.onTurnEnd();
    orchestrator.onAgentSettled();
    if (run < 3) assert.equal(reviews.length, 0, "settlement preserves the economical cross-run batch");
  }
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(reviews.length, 1);
  for (let run = 1; run <= 3; run++) assert.match(reviews[0]!, new RegExp(`short-run-${run}`));
  assert.doesNotMatch(reviews[0]!, /in progress — more steps follow/);
});

test("settlement delivers a short completed run immediately by default", async t => {
  const reviews: string[] = [];
  const { orchestrator } = await harness(t, async text => { reviews.push(text); }, { maxBehind: 3 });
  orchestrator.onMessage({ role: "user", content: "short-run-1", timestamp: 1 });
  orchestrator.onTurnEnd();
  orchestrator.onAgentSettled();
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(reviews.length, 1, "settlement flushes below the turn threshold without opting in");
  assert.match(reviews[0]!, /short-run-1/);
  const status = orchestrator.statusOverview()[0]!;
  assert.equal(status.flushOnSettled, true);
  assert.equal(status.pendingTurns, 0);
});

test("flushOnSettled does not flush an empty queue on settlement", async t => {
  const reviews: string[] = [];
  const { orchestrator } = await harness(t, async text => { reviews.push(text); }, { maxBehind: 3, flushOnSettled: true });
  orchestrator.onAgentSettled();
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(reviews.length, 0, "nothing observed means nothing to deliver");
});


test("waitForCatchup pauses when queued turns reach pauseAt and resumes when the merged successor starts", async t => {
  const allowTurn1 = deferred();
  const allowCatchup = deferred();
  let turnCount = 0;

  const { orchestrator } = await harness(t, async () => {
    turnCount++;
    if (turnCount === 1) await allowTurn1.promise;
    else if (turnCount === 2) await allowCatchup.promise;
  }, {
    syncBacklog: { pauseAt: 3, resumeAt: 1 },
  });

  // Turn 1 starts advisor processing batch 1 (which hangs on allowTurn1)
  orchestrator.onMessage({ role: "user", content: "turn 1", timestamp: 1 });
  orchestrator.onTurnEnd();
  orchestrator.onTurnStart();

  // Turn 2 is dispatched into advisor.queue (length 1)
  orchestrator.onMessage({ role: "user", content: "turn 2", timestamp: 2 });
  orchestrator.onTurnEnd();
  orchestrator.onTurnStart();

  // Queue is length 1; pauseAt is 3 -> waitForCatchup should NOT block
  let catchupReturned = false;
  let p = orchestrator.waitForCatchup().then(() => { catchupReturned = true; });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(catchupReturned, true, "queue length 1 < pauseAt 3, so must not block");
  await p;

  // Turn 3 is dispatched into advisor.queue (length 2)
  orchestrator.onMessage({ role: "user", content: "turn 3", timestamp: 3 });
  orchestrator.onTurnEnd();
  orchestrator.onTurnStart();

  // Queue is length 2; pauseAt is 3 -> waitForCatchup still does NOT block
  catchupReturned = false;
  p = orchestrator.waitForCatchup().then(() => { catchupReturned = true; });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(catchupReturned, true, "queue length 2 < pauseAt 3, so must not block");
  await p;

  // Turn 4 is dispatched into advisor.queue (length 3) -> hits pauseAt 3!
  orchestrator.onMessage({ role: "user", content: "turn 4", timestamp: 4 });
  orchestrator.onTurnEnd();
  orchestrator.onTurnStart();

  catchupReturned = false;
  p = orchestrator.waitForCatchup().then(() => { catchupReturned = true; });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(catchupReturned, false, "queue length 3 >= pauseAt 3, so MUST block");

  // Completing the active review moves the single coalesced successor (turns
  // 2-4) into the active slot atomically. No queued turns remain, so the
  // primary may resume while that catch-up review runs.
  allowTurn1.resolve();
  await p;
  assert.equal(catchupReturned, true, "the merged successor left the waiting queue");
  assert.equal(orchestrator.statusOverview()[0]!.backlog, 0);

  allowCatchup.resolve();
  await orchestrator.drainForExit(1000);
});

test("batches turns while keeping at most one merged successor behind a busy advisor", async t => {
  const allowFirst = deferred();
  const allowSecond = deferred();
  let reviewCount = 0;
  const reviewedBatchSizes: number[] = [];

  const { orchestrator } = await harness(t, async text => {
    reviewCount++;
    reviewedBatchSizes.push((text.match(/message-\d+/g) || []).length);
    if (reviewCount === 1) await allowFirst.promise;
    else if (reviewCount === 2) await allowSecond.promise;
  }, { maxBehind: 2 });

  const primaryTurn = (number: number) => {
    orchestrator.onMessage({ role: "user", content: `message-${number}`, timestamp: number });
    orchestrator.onTurnEnd();
    orchestrator.onTurnStart();
  };

  primaryTurn(1);
  assert.equal(reviewCount, 0, "one turn is below the two-turn wake threshold");
  primaryTurn(2);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(reviewCount, 1, "turns 1-2 produce one active review");

  primaryTurn(3);
  primaryTurn(4); // one successor containing turns 3-4
  primaryTurn(5);
  primaryTurn(6); // merged into that same successor

  const overview = orchestrator.statusOverview()[0]!;
  assert.equal(overview.backlog, 4, "four primary turns are waiting behind the active review");
  assert.equal(overview.backlogMessages, 4);
  assert.equal(overview.pendingTurns, 0);
  assert.equal(overview.wakes, 3, "two threshold flushes merged into one successor");

  allowFirst.resolve();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(reviewCount, 2);
  allowSecond.resolve();
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.deepEqual(reviewedBatchSizes, [2, 6], "second provider view contains the prior context plus one four-turn delta");
  assert.equal(orchestrator.statusOverview()[0]!.modelRequests, 2);
});

test("flushes the oldest partial turn when its unchanged deadline expires", async t => {
  const reviewed = deferred();
  let receivedText = "";

  const { orchestrator } = await harness(t, async (text) => {
    receivedText = text;
    reviewed.resolve();
  }, {
    maxBehind: 3,
    flushTimeoutMs: 150,
    primary: {
      isStreaming: () => true,
      isAborting: () => false,
      isAutoResumeSuppressed: () => false,
    },
  });

  // Assistant emits a tool call as an ordinary primary turn.
  orchestrator.onMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "long-job" } }],
    timestamp: 1,
  } as unknown as AgentMessage);

  // No turn_end yet: the primary tool represented by that finalized assistant
  // message may still be running. The deadline is based on message arrival.
  // Before flushTimeoutMs (150ms), advisor has not been called yet.
  assert.equal(receivedText, "");

  // Wait for flushTimeoutMs to fire:
  await reviewed.promise;
  assert.match(receivedText, /long-job/);
  assert.match(receivedText, /in progress — more steps follow/);

  // The eventual primary boundary cannot dispatch the same message again.
  orchestrator.onTurnEnd();
  orchestrator.onAgentSettled();
  await orchestrator.drainForExit(1000);
});

test("healthy active-run concern steers live into streaming primary", async t => {
  let id = "";
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
    const result = await call("advise", { note: "Wrong test target", severity: "concern" });
    id = result.adviceId;
  }, { primary: {
    isStreaming: () => true,
    isAborting: () => false,
    isAutoResumeSuppressed: () => false,
  } });
  update(orchestrator, false);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(inbox.items.length, 0, "active-run concern must not go to inbox");
  assert.equal(sent.length, 1, "active-run concern must steer into live primary");
  assert.equal(sent[0]!.options.deliverAs, "steer");
  assert.equal(sent[0]!.options.triggerTurn, true);
  assert.match(sent[0]!.content, /Wrong test target/);
  assert.ok(id);
});

test("healthy active-run nit delivers as aside to streaming primary", async t => {
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
    await call("advise", { note: "Style nit", severity: "nit" });
  }, { primary: {
    isStreaming: () => true,
    isAborting: () => false,
    isAutoResumeSuppressed: () => false,
  } });
  update(orchestrator, false);
  assert.equal(await orchestrator.drainForExit(1000), true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(inbox.items.length, 0, "active-run nit must not go to inbox");
  assert.equal(sent.length, 1, "active-run nit must deliver as aside");
  assert.equal(sent[0]!.options.deliverAs, "steer");
  assert.equal(sent[0]!.options.triggerTurn, undefined);
  assert.match(sent[0]!.content, /Style nit/);
});

test("settled primary review preserves concern to inbox when no queued work", async t => {
  let id = "";
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
    const result = await call("advise", { note: "Late concern", severity: "concern" });
    id = result.adviceId;
  }, { primary: {
    isStreaming: () => false,
    isAborting: () => false,
    isAutoResumeSuppressed: () => false,
    hasQueuedWork: () => false,
  } });
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(sent.length, 0, "settled concern must not steer");
  assert.equal(inbox.items.length, 1, "settled concern must preserve to inbox");
  assert.equal(inbox.items[0]!.adviceId, id);
  assert.equal(inbox.items[0]!.note, "Late concern");
});

test("settled primary review steers concern when queued work exists", async t => {
  let id = "";
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
    const result = await call("advise", { note: "Work in queue concern", severity: "concern" });
    id = result.adviceId;
  }, { primary: {
    isStreaming: () => false,
    isAborting: () => false,
    isAutoResumeSuppressed: () => false,
    hasQueuedWork: () => true,
  } });
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(inbox.items.length, 0, "must not preserve when queued work exists");
  assert.equal(sent.length, 1, "must steer when queued work exists");
  assert.equal(sent[0]!.options.deliverAs, "steer");
  assert.equal(sent[0]!.options.triggerTurn, true);
  assert.match(sent[0]!.content, /Work in queue concern/);
  assert.ok(id);
});

test("settled primary review steers blocker even when idle and no queued work", async t => {
  let id = "";
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
    const result = await call("advise", { note: "Critical handoff failure", severity: "blocker" });
    id = result.adviceId;
  }, { primary: {
    isStreaming: () => false,
    isAborting: () => false,
    isAutoResumeSuppressed: () => false,
    hasQueuedWork: () => false,
  } });
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(inbox.items.length, 0, "blocker must not preserve to inbox");
  assert.equal(sent.length, 1, "blocker must steer into primary");
  assert.equal(sent[0]!.options.deliverAs, "steer");
  assert.equal(sent[0]!.options.triggerTurn, true);
  assert.match(sent[0]!.content, /Critical handoff failure/);
  assert.ok(id);
});

test("settled primary review preserves nit to inbox", async t => {
  let id = "";
  const { orchestrator, inbox, sent } = await harness(t, async (_text, call) => {
    const result = await call("advise", { note: "Late nit", severity: "nit" });
    id = result.adviceId;
  }, { primary: {
    isStreaming: () => false,
    isAborting: () => false,
    isAutoResumeSuppressed: () => false,
    hasQueuedWork: () => false,
  } });
  update(orchestrator, true);
  assert.equal(await orchestrator.drainForExit(1000), true);
  assert.equal(sent.length, 0, "settled nit must not steer");
  assert.equal(inbox.items.length, 1, "settled nit must preserve to inbox");
  assert.equal(inbox.items[0]!.adviceId, id);
  assert.equal(inbox.items[0]!.note, "Late nit");
});

