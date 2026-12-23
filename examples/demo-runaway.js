import http from "node:http";
import { createAgentFuseServer } from "../src/proxy.js";

// Self-contained zero-API-key local demo showing AgentFuse stopping a runaway loop and budget overrun.
async function runDemo() {
  let upstreamCalls = 0;

  const mockUpstream = http.createServer(async (req, res) => {
    upstreamCalls += 1;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const payload = {
      id: `chatcmpl-demo-${upstreamCalls}`,
      model: body.model || "gpt-4o",
      choices: [{ message: { role: "assistant", content: "Tool call failed, retrying..." } }],
      usage: { prompt_tokens: 12000, completion_tokens: 4000 }
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });

  await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
  const upstreamPort = mockUpstream.address().port;

  const { server } = createAgentFuseServer({
    openaiUpstream: `http://127.0.0.1:${upstreamPort}`,
    maxSessionUsd: 0.12,
    maxDailyUsd: 1.0,
    loopThreshold: 4,
    loopWindowMs: 30_000
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const proxyPort = server.address().port;
  const baseUrl = `http://127.0.0.1:${proxyPort}`;

  console.log(`\n⚡ AgentFuse Local Demo (proxy on ${baseUrl})\n`);

  // Scenario 1: Runaway loop agent
  console.log("1) Simulating runaway agent 'scraper-bot' stuck in a retry loop...");
  for (let i = 1; i <= 5; i++) {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-demo-never-logged",
        "x-agent-id": "scraper-bot"
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: `Fetch invoice PDF — Retry #${i}` }]
      })
    });
    const json = await res.json();
    console.log(`   Call #${i} -> HTTP ${res.status} ${res.status === 429 ? "🛑 " + json.error.code : "✅ passed"}`);
  }

  // Scenario 2: Budget cap breach
  console.log("\n2) Simulating expensive agent 'analyst-bot' hitting $0.12 session cap...");
  for (let i = 1; i <= 3; i++) {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-demo-never-logged",
        "x-agent-id": "analyst-bot"
      },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: `Analyze quarterly report section ${i} with unique dataset ${Math.random()}` }]
      })
    });
    const json = await res.json();
    console.log(`   Call #${i} -> HTTP ${res.status} ${res.status === 429 ? "🛑 " + json.error.code : "✅ passed (cost $" + res.headers.get("x-agentfuse-cost-usd") + ")"}`);
  }

  const stats = await (await fetch(`${baseUrl}/api/stats`)).json();
  console.log(`\nSummary: upstream calls=${upstreamCalls}, passed=${stats.totals.requestsAllowed}, blocked=${stats.totals.requestsBlocked}, spend=$${stats.totals.spendUsd}\n`);

  server.close();
  mockUpstream.close();
}

runDemo().catch((err) => {
  console.error(err);
  process.exit(1);
});
