import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createAgentFuseServer } from "../src/proxy.js";

async function startMockUpstream() {
  const state = {
    hits: 0,
    lastHeaders: null,
    lastPath: null
  };

  const server = http.createServer(async (req, res) => {
    state.hits += 1;
    state.lastHeaders = req.headers;
    state.lastPath = req.url;

    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    // Streaming SSE response test
    if (body.stream === true) {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(`data: ${JSON.stringify({ id: "cmpl-sse", model: body.model || "gpt-4o", choices: [{ delta: { content: "Hello " } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "cmpl-sse", model: body.model || "gpt-4o", choices: [{ delta: { content: "world!" } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    // Anthropic Messages API response format
    if (req.url && req.url.startsWith("/v1/messages")) {
      const payload = {
        id: "msg_mock_1",
        type: "message",
        role: "assistant",
        model: body.model || "claude-sonnet-4-20250514",
        content: [{ type: "text", text: "Anthropic OK" }],
        usage: { input_tokens: 2000, output_tokens: 1000 }
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }

    // OpenAI Chat Completions response format
    const promptTokens = body._mockPromptTokens ?? 1000;
    const completionTokens = body._mockCompletionTokens ?? 500;
    const payload = {
      id: `chatcmpl-${state.hits}`,
      model: body.model || "gpt-4o",
      choices: [{ index: 0, message: { role: "assistant", content: "OpenAI OK" } }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens }
    };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

async function startProxy(upstreamUrl, opts = {}) {
  const { server, engine } = createAgentFuseServer({
    openaiUpstream: upstreamUrl,
    anthropicUpstream: upstreamUrl,
    maxSessionUsd: opts.maxSessionUsd ?? 5.0,
    maxDailyUsd: opts.maxDailyUsd ?? 20.0,
    loopThreshold: opts.loopThreshold ?? 4,
    loopWindowMs: opts.loopWindowMs ?? 30_000
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    engine,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test("1. Normal OpenAI request passes through and records exact token & USD spend", async () => {
  const upstream = await startMockUpstream();
  const proxy = await startProxy(upstream.url);
  try {
    // gpt-4o pricing: $2.50 / 1M input, $10.00 / 1M output
    // 1000 input ($0.0025) + 500 output ($0.005) = $0.0075
    const res = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-secret-test-key-999",
        "x-agent-id": "support-bot"
      },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "Summarize ticket #42" }]
      })
    });

    assert.equal(res.status, 200);
    assert.equal(upstream.state.hits, 1);
    assert.equal(upstream.state.lastHeaders.authorization, "Bearer sk-secret-test-key-999");

    const data = await res.json();
    assert.equal(data.choices[0].message.content, "OpenAI OK");

    const stats = await (await fetch(`${proxy.url}/api/stats`)).json();
    assert.equal(stats.totals.requestsAllowed, 1);
    assert.equal(stats.totals.requestsBlocked, 0);
    assert.equal(stats.totals.inputTokens, 1000);
    assert.equal(stats.totals.outputTokens, 500);
    assert.equal(stats.totals.spendUsd, 0.0075);
    assert.equal(stats.agents[0].agentId, "support-bot");
    assert.equal(stats.agents[0].sessionSpendUsd, 0.0075);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("2. Anthropic /anthropic/v1/messages request passes through and records exact Anthropic spend", async () => {
  const upstream = await startMockUpstream();
  const proxy = await startProxy(upstream.url);
  try {
    // claude-sonnet-4 pricing: $3.00 / 1M input, $15.00 / 1M output
    // 2000 input ($0.006) + 1000 output ($0.015) = $0.021
    const res = await fetch(`${proxy.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "sk-ant-secret-999",
        "anthropic-version": "2023-06-01",
        "x-agent-id": "claude-researcher"
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 1024,
        messages: [{ role: "user", content: "Draft a brief" }]
      })
    });

    assert.equal(res.status, 200);
    assert.equal(upstream.state.lastPath, "/v1/messages");
    assert.equal(upstream.state.lastHeaders["x-api-key"], "sk-ant-secret-999");

    const stats = await (await fetch(`${proxy.url}/api/stats`)).json();
    assert.equal(stats.totals.spendUsd, 0.021);
    assert.equal(stats.agents[0].agentId, "claude-researcher");
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("3. Runaway loop detector trips 429 AGENT_LOOP_DETECTED and blocks upstream forwarding", async () => {
  const upstream = await startMockUpstream();
  const proxy = await startProxy(upstream.url, { loopThreshold: 4, loopWindowMs: 30_000 });
  try {
    // Send 5 near-identical retry calls; calls 1..3 pass, call 4 trips breaker, call 5 stays blocked
    const statuses = [];
    let lastBody = null;
    for (let i = 1; i <= 5; i++) {
      const res = await fetch(`${proxy.url}/agents/loopy-bot/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: `Call tool search_orders — Retry #${i}` }]
        })
      });
      statuses.push(res.status);
      lastBody = await res.json();
    }

    assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
    assert.equal(upstream.state.hits, 3, "Upstream must NOT be called after loop breaker trips");
    assert.equal(lastBody.error.code, "AGENT_LOOP_DETECTED");

    const stats = await (await fetch(`${proxy.url}/api/stats`)).json();
    assert.equal(stats.totals.requestsAllowed, 3);
    assert.equal(stats.totals.requestsBlocked, 2);
    assert.equal(stats.totals.trippedAgents, 1);
    assert.equal(stats.agents[0].agentId, "loopy-bot");
    assert.equal(stats.agents[0].status, "tripped_loop");
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("4. Hard budget kill-switch trips 429 AGENT_BUDGET_EXCEEDED and blocks upstream forwarding", async () => {
  const upstream = await startMockUpstream();
  // Cap at $0.05/session. Each mock call uses 20,000 input + 2,000 output on gpt-4o:
  // (20000/1e6)*2.5 + (2000/1e6)*10 = $0.05 + $0.02 = $0.07 -> first call pushes over $0.05 cap!
  const proxy = await startProxy(upstream.url, { maxSessionUsd: 0.05, maxDailyUsd: 1.0 });
  try {
    const r1 = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-id": "spender-bot" },
      body: JSON.stringify({
        model: "gpt-4o",
        _mockPromptTokens: 20000,
        _mockCompletionTokens: 2000,
        messages: [{ role: "user", content: "Unique prompt A" }]
      })
    });
    assert.equal(r1.status, 200);
    assert.equal(upstream.state.hits, 1);

    const r2 = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-id": "spender-bot" },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "Unique prompt B" }]
      })
    });
    assert.equal(r2.status, 429);
    assert.equal(upstream.state.hits, 1, "Upstream must NOT be called once budget cap is exceeded");
    const errBody = await r2.json();
    assert.equal(errBody.error.code, "AGENT_BUDGET_EXCEEDED");
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("5. Manual Kill & Reset controls work via management API", async () => {
  const upstream = await startMockUpstream();
  const proxy = await startProxy(upstream.url);
  try {
    // Kill agent manually
    const killRes = await fetch(`${proxy.url}/api/agents/ops-bot/kill`, { method: "POST" });
    assert.equal(killRes.status, 200);

    // Next request must be blocked with AGENT_KILLED
    const blocked = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-id": "ops-bot" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "Hello" }] })
    });
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json()).error.code, "AGENT_KILLED");
    assert.equal(upstream.state.hits, 0);

    // Reset agent
    const resetRes = await fetch(`${proxy.url}/api/agents/ops-bot/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ resetSpend: true })
    });
    assert.equal(resetRes.status, 200);

    // Traffic resumes cleanly
    const resumed = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-id": "ops-bot" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "Back online" }] })
    });
    assert.equal(resumed.status, 200);
    assert.equal(upstream.state.hits, 1);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("6. Streaming SSE response passes through intact and tracks cost", async () => {
  const upstream = await startMockUpstream();
  const proxy = await startProxy(upstream.url);
  try {
    const res = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-id": "stream-bot" },
      body: JSON.stringify({
        model: "gpt-4o",
        stream: true,
        messages: [{ role: "user", content: "Stream a greeting" }]
      })
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes("Hello "));
    assert.ok(text.includes("[DONE]"));

    const stats = await (await fetch(`${proxy.url}/api/stats`)).json();
    assert.equal(stats.totals.spendUsd, 0.0075);
    assert.equal(stats.totals.inputTokens, 1000);
    assert.equal(stats.totals.outputTokens, 500);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test("7. Dashboard HTML, health endpoint, and zero-secret logging guarantee", async () => {
  const upstream = await startMockUpstream();
  const proxy = await startProxy(upstream.url);
  try {
    const secretOpenAI = "sk-super-secret-openai-value-xyz";
    const secretAnthropic = "sk-ant-super-secret-value-xyz";

    await fetch(`${proxy.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secretOpenAI}`, "x-agent-id": "sec-bot" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "Ping" }] })
    });
    await fetch(`${proxy.url}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": secretAnthropic, "x-agent-id": "sec-bot" },
      body: JSON.stringify({ model: "claude-sonnet-4", messages: [{ role: "user", content: "Ping" }] })
    });

    const dashRes = await fetch(`${proxy.url}/`);
    assert.equal(dashRes.status, 200);
    const dashHtml = await dashRes.text();
    assert.ok(dashHtml.includes("AgentFuse"));
    assert.ok(dashHtml.includes("/api/stats"));

    const healthRes = await fetch(`${proxy.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    const statsText = await (await fetch(`${proxy.url}/api/stats`)).text();
    assert.ok(!statsText.includes(secretOpenAI), "OpenAI API key must never appear in stats/logs");
    assert.ok(!statsText.includes(secretAnthropic), "Anthropic API key must never appear in stats/logs");
  } finally {
    await proxy.close();
    await upstream.close();
  }
});
