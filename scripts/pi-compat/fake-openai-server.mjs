import http from "node:http"; import { appendFileSync } from "node:fs";
const log = process.env.REQUEST_LOG;
let advised = false;
let inflated = false;
http.createServer(async (req, res) => {
  if (req.method === "GET") { res.writeHead(200, {"content-type":"application/json"}); res.end(JSON.stringify({object:"list",data:[{id:"fake",object:"model"}]})); return; }
  let raw = ""; for await (const d of req) raw += d; const body = JSON.parse(raw);
  const tools = (body.tools||[]).map(t=>t?.function?.name);
  const advisor = tools.includes("advise");
  // A compaction summary is the only primary request sent without tools.
  const summary = !advisor && tools.length === 0;
  appendFileSync(log, JSON.stringify({ t: Date.now(), advisor, summary, messages: body.messages }) + "\n");
  if (advisor && process.env.ADVISOR_FAIL === "1") {
    res.writeHead(500, {"content-type":"application/json"});
    res.end(JSON.stringify({ error: { message: "ADVISOR-PROVIDER-DOWN", type: "server_error" } }));
    return;
  }
  // Only an advisor's first request in a review is slow, so its confirmed note still lands in the window under test.
  const delay = advisor ? (body.messages.at(-1)?.role === "tool" ? 0 : Number(process.env.ADVISOR_DELAY_MS||0))
    : summary ? Number(process.env.SUMMARY_DELAY_MS||0) : Number(process.env.PRIMARY_DELAY_MS||800);
  await new Promise(r => setTimeout(r, delay));
  res.writeHead(200, {"content-type":"text/event-stream"});
  const c = (delta, fr=null) => `data: ${JSON.stringify({id:"x",object:"chat.completion.chunk",created:0,model:"fake",choices:[{index:0,delta,finish_reason:fr}]})}\n\n`;
  // ADVISOR_ADVISE=<severity>: the advisor's first review of a USER-PROMPT
  // answers with one advise call, once per server.
  const advise = advisor && process.env.ADVISOR_ADVISE && !advised && raw.includes("USER-PROMPT") && body.messages.at(-1)?.role !== "tool";
  if (advise) {
    advised = true;
    const args = JSON.stringify({ note: "HELD-NOTE: check the retry path", severity: process.env.ADVISOR_ADVISE });
    res.write(c({role:"assistant",tool_calls:[{index:0,id:"call_1",type:"function",function:{name:"advise",arguments:args}}]}));
    res.write(c({}, "tool_calls")); res.end("data: [DONE]\n\n");
    return;
  }
  // Asked "are you sure?", it confirms with the key it was given.
  const confirmKey = advisor && body.messages.at(-1)?.role === "tool" ? JSON.stringify(body.messages.at(-1).content).match(/confirm_advice and key \W+(\w+)/)?.[1] : undefined;
  if (confirmKey) {
    res.write(c({role:"assistant",tool_calls:[{index:0,id:"call_2",type:"function",function:{name:"confirm_advice",arguments:JSON.stringify({ key: confirmKey })}}]}));
    res.write(c({}, "tool_calls")); res.end("data: [DONE]\n\n");
    return;
  }
  // PRIMARY_PROMPT_TOKENS: report the first USER-PROMPT reply as that large, so Pi auto-compacts after it.
  // With MIDRUN_TOOL=1 that reply is a tool call, so Pi compacts between turns of the run.
  const inflate = !advisor && !summary && process.env.PRIMARY_PROMPT_TOKENS && !inflated && raw.includes("USER-PROMPT");
  if (inflate) inflated = true;
  const tokens = inflate ? Number(process.env.PRIMARY_PROMPT_TOKENS) : 10;
  const toolTurn = inflate && process.env.MIDRUN_TOOL === "1";
  if (toolTurn) {
    res.write(c({role:"assistant",tool_calls:[{index:0,id:"call_read",type:"function",function:{name:"read",arguments:JSON.stringify({path:"notes.txt"})}}]}));
  } else {
    res.write(c({role:"assistant",content: advisor ? "nothing to add" : summary ? "summary of the session" : "primary reply"}));
  }
  res.write(`data: ${JSON.stringify({id:"x",object:"chat.completion.chunk",created:0,model:"fake",choices:[{index:0,delta:{},finish_reason: toolTurn ? "tool_calls" : "stop"}],usage:{prompt_tokens:tokens,completion_tokens:1,total_tokens:tokens+1}})}\n\n`);
  res.end("data: [DONE]\n\n");
  if (summary) appendFileSync(log, JSON.stringify({ t: Date.now(), summaryDone: true }) + "\n");
}).listen(Number(process.env.PORT), "127.0.0.1");
