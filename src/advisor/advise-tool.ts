/** OMP's advise tool plus controls for this advisor's still-pending notes. */
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { AdviseState, type AdviceDraft, type AdviceHistory, type AdvisorSeverity, type PendingAdviceAccess, type PendingAdvisorNote, type SendPreview } from "./advise-logic.ts";
import type { PrimaryStopAccess } from "./primary-stop.ts";
import { makeStopTools } from "./stop-tools.ts";
import adviseDescription from "../prompts/advise-tool.ts";

export const ADVISOR_COMMUNICATION_TOOLS = ["advise", "confirm_advice", "update_advice", "pending_advice", "revise_advice", "withdraw_advice"] as const;

const adviseSeverity = StringEnum(["nit", "concern", "blocker"] as const, {
  description: "How strongly to weigh this. Omit for a plain nit.",
});

export type EmissionCheckOutcome = boolean | {
  accepted: boolean;
  reason?: "empty" | "noise" | "duplicate" | "budget_exceeded";
  allowance?: { used: number; total: number };
};

const WHAT_SENDING_DOES: Record<SendPreview["channel"], string> = {
  steer: "Sending it interrupts the agent.",
  aside: "Sending it adds it to the agent's current work at the next step.",
  preserve: "The agent isn't working right now, so sending it puts it in the person's inbox, and then in front of the agent when it next starts.",
};

const RECENT_NOTES_SHOWN = 6;

/** A reminder of what this advisor has already said, or undefined if it hasn't. */
function historyText({ delivered, waiting, dismissed }: AdviceHistory): string | undefined {
  const all = [
    ...delivered.map(note => ({ note, fate: "sent" })),
    ...waiting.map(note => ({ note, fate: "waiting" })),
    ...dismissed.map(note => ({ note, fate: "dismissed by the person" })),
  ].sort((a, b) => (a.note.createdAt ?? 0) - (b.note.createdAt ?? 0));
  if (all.length === 0) return undefined;
  const counts = [
    `${delivered.length} sent to the agent`,
    ...(waiting.length > 0 ? [`${waiting.length} waiting`] : []),
    ...(dismissed.length > 0 ? [`${dismissed.length} dismissed by the person`] : []),
  ].join(", ");
  const age = (at: number | undefined) => at === undefined ? "" : `, ${Math.max(0, Math.round((Date.now() - at) / 60_000))}m ago`;
  const recent = all.slice(-RECENT_NOTES_SHOWN).map(({ note, fate }) =>
    `- ${note.shortTitle ?? note.note.replace(/\s+/g, " ").slice(0, 80)} (${note.severity ?? "nit"}, ${fate}${age(note.createdAt)})`);
  return `Your notes so far: ${counts}. ${all.length > recent.length ? "The latest" : "They were"}:\n${recent.join("\n")}`;
}

/** The "are you sure?" an advisor sees before a note goes anywhere. */
export function confirmationText(key: string, history: AdviceHistory, preview?: SendPreview): string {
  const soFar = historyText(history);
  return [
    `Not sent yet. Are you sure?${preview ? ` ${WHAT_SENDING_DOES[preview.channel]}` : ""}`,
    ...(soFar ? [soFar] : []),
    ...(preview?.since ? [`While you were reviewing, the agent went on to do this:\n\n${preview.since}`] : []),
    "Each note costs the agent and the person some attention, so it's worth it when it would change what happens next and they wouldn't get there on their own. Sometimes a point is true and still not worth a stop.",
    `If this one is, send it with confirm_advice and key "${key}"; you can tighten the text or change the severity as you do. If not, leave it: nothing is sent, and that's a perfectly good review. If you'd rather wait and see, the key still works later.`,
  ].join("\n\n");
}

/**
 * The advisor's tools for speaking up. A note takes two steps, like a
 * confirmation dialog: `advise` (or an `update_advice` that would reach the
 * agent) returns a key and what sending would do, and `confirm_advice` sends
 * it. Doing nothing sends nothing. Editing or withdrawing a note the agent
 * hasn't seen needs no confirmation.
 *
 * The emission guard filters noise, repeats and over-allowance notes when they
 * are drafted; a note counts as said only once confirmed. A context rebuild can
 * reuse the state so pending IDs stay valid.
 */
export async function makeAdviseTool(
  onAdvice: (note: PendingAdvisorNote) => void,
  accept: (note: string) => EmissionCheckOutcome = () => true,
  pendingAccess?: PendingAdviceAccess,
  existingState?: AdviseState,
  stopAccess?: PrimaryStopAccess,
  rememberNote: (note: string) => void = () => {},
  forgetNote: (note: string) => void = () => {},
  currentModel: (toolCallId: string) => string | undefined = () => undefined,
  previewSend?: (severity: AdvisorSeverity | undefined) => SendPreview,
): Promise<{ tool: ReturnType<typeof defineTool>; controlTools: ReturnType<typeof defineTool>[]; state: AdviseState }> {
  const state = existingState ?? new AdviseState(onAdvice, pendingAccess);

  /** `confirmKey` is set when the draft is held; otherwise it was filtered, for `reason`. */
  type DraftDetails = AdviceDraft & { suppressed: boolean; confirmKey?: string; reason?: string; allowance?: { used: number; total: number } };
  const draft = (note: AdviceDraft): AgentToolResult<DraftDetails> & { useless: true } => {
    const outcome = accept(note.note);
    const { accepted, reason, allowance } = typeof outcome === "boolean" ? { accepted: outcome, reason: undefined, allowance: undefined } : outcome;
    const details = { ...note, suppressed: !accepted, reason, allowance };
    if (!accepted) {
      if (process.env.PI_ADVISOR_DEBUG === "1") console.error(`[advisor:debug] draft suppressed by emission guard reason=${reason ?? "filter"}`);
      const text = reason === "budget_exceeded"
        ? "You've already raised what this review has room for. Anything still important will be there in the next one."
        : "No new advice queued. Continue reviewing the next update rather than rephrasing this submission.";
      return { content: [{ type: "text", text: `${text}\n\n${state.formatQueueSnapshot()}` }], details, useless: true };
    }
    // Only a confirmed note counts as said; a dropped one may matter later.
    forgetNote(note.note);
    const confirmKey = state.draft(note);
    return { content: [{ type: "text", text: confirmationText(confirmKey, state.history(), previewSend?.(note.severity)) }], details: { ...details, confirmKey }, useless: true };
  };

  const tool = defineTool({
    name: "advise",
    label: "Advise",
    description: adviseDescription,
    parameters: Type.Object({
      note: Type.String({ description: "One concrete piece of advice for the agent you are watching. Terse, specific, actionable." }),
      severity: Type.Optional(adviseSeverity),
      ShortTitle: Type.Optional(Type.String({ description: "Optional: a few plain words naming the point, e.g. \"Test gap in flush logic\". The inbox UI leads with this when present, so someone skimming ten advisories can tell them apart at a glance." })),
    }),
    async execute(_toolCallId, params) {
      if (process.env.PI_ADVISOR_DEBUG === "1") {
        console.error(`[advisor:debug] advise() called severity=${params.severity ?? "nit"} title=${JSON.stringify(params.ShortTitle ?? "")} note=${JSON.stringify(params.note.slice(0, 160))}`);
      }
      return draft({ note: params.note, severity: params.severity as AdvisorSeverity | undefined, shortTitle: params.ShortTitle });
    },
  });

  const confirm = defineTool({
    name: "confirm_advice",
    label: "Confirm advice",
    description: "Send a note you drafted, using the key you were given for it.",
    parameters: Type.Object({
      key: Type.String({ description: "The key from the \"are you sure?\" reply." }),
      note: Type.Optional(Type.String({ minLength: 1, description: "Optional: better wording. Omit to send the draft as written." })),
      severity: Type.Optional(StringEnum(["nit", "concern", "blocker"] as const, { description: "Optional: a different severity." })),
    }),
    async execute(toolCallId, params) {
      const held = state.takeDraft(params.key);
      if (process.env.PI_ADVISOR_DEBUG === "1") console.error(`[advisor:debug] confirm_advice() key=${params.key} found=${held !== undefined}`);
      if (!held) {
        return {
          content: [{ type: "text", text: "No draft is waiting on that key, so nothing was sent. If the point still matters, draft it again with advise." }],
          details: { adviceId: undefined as string | undefined, sent: false, outcome: undefined as string | undefined },
        };
      }
      const note = params.note?.trim() ? params.note : held.note;
      const severity = (params.severity as AdvisorSeverity | undefined) ?? held.severity;
      const model = currentModel(toolCallId);
      if (held.targetId !== undefined) {
        const result = state.update(held.targetId, note, held.shortTitle, severity, model);
        if (result.changed) {
          if (result.oldNote) forgetNote(result.oldNote);
          rememberNote(note);
        }
        return { content: [{ type: "text", text: result.text }], details: { adviceId: result.adviceId as string | undefined, sent: result.changed, outcome: result.outcome as string | undefined } };
      }
      const result = state.submit(note, severity, held.shortTitle, undefined, model);
      if (result.adviceId) rememberNote(note);
      return { content: [{ type: "text", text: result.text }], details: { adviceId: result.adviceId, sent: result.adviceId !== undefined, outcome: undefined as string | undefined } };
    },
  });

  const updateAdvice = defineTool({
    name: "update_advice",
    label: "Update advice",
    description: "Update an existing advice note with newer evidence, sharper analysis, or a consolidated thought. If the note is still in review or queued in the inbox, it updates in place. If it was already delivered into the primary agent's live stream, it becomes a follow-up note, which you confirm like any new one. If the operator already dismissed it, the dismissal is respected. The tool response will show your current pending queue.",
    parameters: Type.Object({
      targetId: Type.String({ description: "The advice ID of the earlier note you want to update (from your previous tool call response or observation)." }),
      note: Type.String({ minLength: 1, description: "Replacement or follow-up advice text." }),
      ShortTitle: Type.Optional(Type.String({ description: "Optional: Updated short title for the note. Omit to keep the original title." })),
      severity: Type.Optional(adviseSeverity),
    }),
    async execute(toolCallId, params): Promise<AgentToolResult<Partial<DraftDetails> & { outcome?: string }>> {
      const severity = params.severity as AdvisorSeverity | undefined;
      if (params.note.trim() && state.updateReachesAgent(params.targetId, severity)) {
        return draft({ note: params.note, severity, shortTitle: params.ShortTitle, targetId: params.targetId });
      }
      const result = state.update(params.targetId, params.note, params.ShortTitle, severity, currentModel(toolCallId));
      if (result.changed) {
        if (result.oldNote) forgetNote(result.oldNote);
        rememberNote(params.note);
      }
      return {
        content: [{ type: "text", text: result.text }],
        details: { targetId: params.targetId, note: params.note, shortTitle: params.ShortTitle, severity, outcome: result.outcome },
      };
    },
  });

  const pending = defineTool({
    name: "pending_advice",
    label: "Pending advice",
    description: "Inspect your own unsent advice: deferred notes and notes still in the extension's queue. Handed-off or removed messages are absent. Shows up to 20 notes per page.",
    parameters: Type.Object({ offset: Type.Optional(Type.Integer({ minimum: 0, description: "Start at this offset for another page." })) }),
    async execute(_id, params) {
      const notes = state.pendingAdvice();
      const offset = params.offset ?? 0;
      const result = { pending: notes.slice(offset, offset + 20), total: notes.length, nextOffset: offset + 20 < notes.length ? offset + 20 : null };
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  });
  const revise = defineTool({
    name: "revise_advice",
    label: "Revise pending advice",
    description: "Replace the text of your pending advice when newer evidence changes it. Keeps its ID and severity; does not send a new message. Cannot edit anything already handed to Pi or removed by the user.",
    parameters: Type.Object({
      adviceId: Type.String({ description: "The adviceId returned by advise or pending_advice." }),
      note: Type.String({ minLength: 1, description: "Replacement advice text." }),
      ShortTitle: Type.Optional(Type.String({ description: "Optional replacement title; omit to keep the current one." })),
    }),
    async execute(toolCallId, params) {
      const result = state.revise(params.adviceId, params.note, params.ShortTitle, currentModel(toolCallId));
      if (result.changed) {
        if (result.oldNote) forgetNote(result.oldNote);
        rememberNote(params.note);
      }
      return { content: [{ type: "text", text: result.text }], details: result };
    },
  });
  const withdraw = defineTool({
    name: "withdraw_advice",
    label: "Withdraw pending advice",
    description: "Remove your pending advice when it is no longer useful. This cannot recall a message already handed to Pi, even if the primary has not read it yet.",
    parameters: Type.Object({ adviceId: Type.String({ description: "The adviceId returned by advise or pending_advice." }) }),
    async execute(_id, params) {
      const result = state.withdraw(params.adviceId);
      if (result.changed && result.withdrawnNote) {
        forgetNote(result.withdrawnNote);
      }
      return { content: [{ type: "text", text: result.text }], details: result };
    },
  });
  return { tool, controlTools: [confirm, updateAdvice, pending, revise, withdraw, ...(stopAccess ? makeStopTools(stopAccess, currentModel) : [])], state };
}
