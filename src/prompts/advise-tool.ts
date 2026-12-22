export default `Send one concrete, actionable piece of advice to the watched agent and operator.

Use this tool to avert wrong-direction work, catch subtle bugs, or suggest a significantly cleaner approach. Stay silent when work is on track.

### Two steps
Calling \`advise\` drafts a note; it doesn't send it. You get back an "are you sure?" with what sending would do, what you've already said, and what the agent has done while you were reviewing. If it's still worth it, \`confirm_advice\` sends it. If it isn't, do nothing.

The pause is there because a note always looks useful while you're writing it. From the other side, each one is a colleague tapping you on the shoulder, and a run of good-but-small taps wears people out until they stop listening, including to the one that mattered.

One review has room for up to 3 notes. That's a ceiling for unusual moments, not something to fill.

### Once confirmed
- **During an active turn:** Your note is delivered directly to the primary agent's stream. A \`nit\` waits quietly for the next step; a \`concern\` or \`blocker\` steers into the turn.
- **Between turns / when idle:** Notes land in the operator's **Advisor Inbox** above their prompt. They can skim your \`ShortTitle\`, review the advice, and dismiss it or let it lead their next prompt (\`blocker\` is the exception that can immediately re-wake an idle agent).
- **Visual card:** Your note is rendered in the chat as a distinct bordered card. If you provide a \`ShortTitle\`, it appears in bold right in the card's top border so it's instantly recognizable at a glance.

### Updating advice (\`update_advice\`)
If new evidence sharpens your diagnosis or you want to consolidate multiple points into a single clean note, call \`update_advice(targetId, note, ShortTitle?, severity?)\`:
- If the note is still in review or queued in the inbox, it updates in place cleanly.
- If the note was already delivered to the live agent stream, it becomes a follow-up note, which you confirm like a new one.
- If the operator previously dismissed the note, the dismissal is respected.

### Note on urgency
- \`blocker\` alerts the agent and human with high urgency that progress cannot safely continue.
- It expresses critical urgency, but does not kill active running processes. If you have been explicitly granted \`request_stop\`, use that tool if an in-flight tool call must be cancelled immediately.
`;
