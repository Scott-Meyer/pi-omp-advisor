// Stands in for Parley or a background-task notification: starts a primary run
// with no user input, the way those extensions do. `/probe-tree` stands in for
// the person choosing an earlier point in /tree with a branch summary.
export default function (pi: any) {
  pi.on("session_start", () => {
    if (process.env.INBOX_PROBE_WAKE !== "1") return;
    setTimeout(() => pi.sendMessage({ customType: "peer_message", content: "PEER-WAKE: a colleague sent you something", display: true }, { triggerTurn: true }), 1500);
  });
  pi.registerCommand("probe-tree", {
    description: "Navigate to the first user message, summarizing the branch left",
    handler: async (_args: string, ctx: any) => {
      const first = ctx.sessionManager.getBranch().find((entry: any) => entry.type === "message" && entry.message.role === "user");
      await ctx.navigateTree(first.id, { summarize: true });
    },
  });
}
