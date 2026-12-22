// The provider bills a conversation it has already seen at a fraction of the
// price, but only while each request starts exactly like the last one. Drives
// a real `pi` whose system prompt changes between runs (as extensions and tool
// loading do) and reports whether each request still starts with the previous one.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [workDir, requestLog] = process.argv.slice(2);
const extension = path.join(workDir, "changing-prompt.ts");
writeFileSync(extension, `let run = 0;
export default (pi: any) => pi.on("before_agent_start", (event: any) => { event.systemPromptOptions.sections.changing = "version " + ++run; });
`);
const child = spawn("pi", ["--mode", "rpc", "--provider", "fake", "--model", "fake", "-e", extension], { stdio: ["pipe", "pipe", "inherit"] });
let runs = 0;
const prompt = () => child.stdin.write(`${JSON.stringify({ type: "prompt", message: `USER-PROMPT ${++runs}` })}\n`);
let buffered = "";
child.stdout.on("data", chunk => {
  buffered += chunk;
  const lines = buffered.split("\n");
  buffered = lines.pop();
  if (!lines.some(line => line.includes('"type":"agent_settled"'))) return;
  if (runs < 3) setTimeout(prompt, 500);
  else setTimeout(() => child.kill(), 1000);
});
setTimeout(prompt, 2000);
setTimeout(() => child.kill(), 20_000).unref();
await new Promise(resolve => child.on("exit", resolve));

const all = readFileSync(requestLog, "utf8").trim().split("\n").map(line => JSON.parse(line));
const primary = all.filter(request => !request.advisor && !request.summary).map(request => request.messages);
console.log(JSON.stringify({
  primaryRequests: primary.length,
  advisorReviewed: all.some(request => request.advisor),
  advisorExplained: JSON.stringify(primary[0]).includes("separate AI advisor"),
  extendsPrevious: primary.slice(1).map((messages, i) => primary[i].every((message, j) => JSON.stringify(message) === JSON.stringify(messages[j]))),
}));
