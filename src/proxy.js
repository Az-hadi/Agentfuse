import http from "node:http";
import { GuardrailEngine } from "./guardrail.js";
import { extractUsageFromJson, extractUsageFromSse } from "./pricing.js";
import { renderDashboardHtml } from "./dashboard.js";

function readRequestBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

/**
 * Resolves provider, upstream base URL, rewritten path, and agentId.
 * Supports:
 *   - /v1/...                       -> OpenAI-compatible
 *   - /anthropic/v1/...             -> Anthropic-compatible
 *   - /agents/:agentId/v1/...       -> OpenAI-compatible scoped to :agentId
 *   - /agents/:agentId/anthropic/v1/... -> Anthropic-compatible scoped to :agentId
 */
function resolveRoute(rawUrl, headers, config) {
  const parsed = new URL(rawUrl, "http://localhost");
  let pathname = parsed.pathname;
  let pathAgentId = null;

  const agentMatch = pathname.match(/^\/agents\/([^/]+)(\/.*)$/);
  if (agentMatch) {
    pathAgentId = decodeURIComponent(agentMatch[1]);
    pathname = agentMatch[2];
  }

  let provider = "openai";
  let upstreamBase = config.openaiUpstream;
  let upstreamPath = pathname;

  if (pathname.startsWith("/anthropic/")) {
    provider = "anthropic";
    upstreamBase = config.anthropicUpstream;
    upstreamPath = pathname.slice("/anthropic".length);
  } else if (pathname.startsWith("/v1/messages")) {
    provider = "anthropic";
    upstreamBase = config.anthropicUpstream;
    upstreamPath = pathname;
  }

  const headerAgent = headers["x-agent-id"];
  const agentId =
    (typeof headerAgent === "string" && headerAgent.trim()) ||
    pathAgentId ||
    "default";

  const headerSession = headers["x-session-id"];
  const sessionId =
    (typeof headerSession === "string" && headerSession.trim()) || "default";

  return {
    provider,
    upstreamUrl: upstreamBase.replace(/\/$/, "") + upstreamPath + parsed.search,
    upstreamPath,
    agentId,
    sessionId
  };
}

/**
 * Builds clean upstream headers. Auth headers are forwarded in memory ONLY and never logged.
 */
function buildUpstreamHeaders(reqHeaders) {
  const out = {};
  const allow = [
    "authorization",
    "x-api-key",
    "anthropic-version",
    "anthropic-beta",
    "openai-organization",
    "openai-project",
    "content-type",
    "accept"
  ];
  for (const key of allow) {
    if (reqHeaders[key] !== undefined) {
      out[key] = reqHeaders[key];
    }
  }
  return out;
}

export function createAgentFuseServer(options = {}) {
  const config = {
    openaiUpstream: options.openaiUpstream || process.env.OPENAI_UPSTREAM_URL || "https://api.openai.com",
    anthropicUpstream: options.anthropicUpstream || process.env.ANTHROPIC_UPSTREAM_URL || "https://api.anthropic.com",
    quiet: Boolean(options.quiet)
  };

  const engine = options.engine || new GuardrailEngine(options);
  const dashboardHtml = renderDashboardHtml();

  const server = http.createServer(async (req, res) => {
    const method = req.method || "GET";
    const urlPath = (req.url || "/").split("?")[0];

    try {
      // 1. Dashboard & Management API
      if (method === "GET" && urlPath === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(dashboardHtml);
        return;
      }

      if (method === "GET" && urlPath === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          version: "0.1.0",
          uptimeSec: Math.floor((Date.now() - engine.startedAt) / 1000)
        });
        return;
      }

      if (method === "GET" && urlPath === "/api/stats") {
        sendJson(res, 200, engine.getStats());
        return;
      }

      const killMatch = method === "POST" && urlPath.match(/^\/api\/agents\/([^/]+)\/kill$/);
      if (killMatch) {
        const agentId = decodeURIComponent(killMatch[1]);
        const agent = engine.killAgent(agentId);
        sendJson(res, 200, { ok: true, agent });
        return;
      }

      const resetMatch = method === "POST" && urlPath.match(/^\/api\/agents\/([^/]+)\/reset$/);
      if (resetMatch) {
        const agentId = decodeURIComponent(resetMatch[1]);
        const raw = await readRequestBody(req);
        let parsed = {};
        if (raw.length > 0) {
          try { parsed = JSON.parse(raw.toString("utf8")); } catch {}
        }
        const agent = engine.resetAgent(agentId, { resetSpend: Boolean(parsed.resetSpend) });
        sendJson(res, 200, { ok: true, agent });
        return;
      }

      // 2. LLM Proxy Routes
      const isProxyRoute =
        urlPath.startsWith("/v1/") ||
        urlPath.startsWith("/anthropic/") ||
        urlPath.startsWith("/agents/");

      if (!isProxyRoute) {
        sendJson(res, 404, { error: { code: "NOT_FOUND", message: `Unknown route: ${urlPath}` } });
        return;
      }

      const started = Date.now();
      const route = resolveRoute(req.url || "/", req.headers, config);
      const rawBody = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readRequestBody(req);

      let bodyObj = null;
      if (rawBody.length > 0) {
        try {
          bodyObj = JSON.parse(rawBody.toString("utf8"));
        } catch {
          bodyObj = null;
        }
      }

      const requestedModel = typeof bodyObj?.model === "string" ? bodyObj.model : "unknown";

      // Evaluate guardrails BEFORE touching upstream
      const decision = engine.checkRequest({
        agentId: route.agentId,
        sessionId: route.sessionId,
        bodyObj,
        model: requestedModel,
        path: route.upstreamPath,
        provider: route.provider
      });

      if (!decision.allowed) {
        sendJson(res, decision.statusCode, {
          error: {
            type: "agentfuse_guardrail",
            code: decision.code,
            message: decision.message,
            agent_id: route.agentId
          }
        });
        return;
      }

      // Forward request upstream
      const upstreamRes = await fetch(route.upstreamUrl, {
        method,
        headers: buildUpstreamHeaders(req.headers),
        body: rawBody.length > 0 ? rawBody : undefined
      });

      const contentType = upstreamRes.headers.get("content-type") || "application/json";
      const isSse = contentType.includes("text/event-stream");

      if (isSse && upstreamRes.body) {
        res.writeHead(upstreamRes.status, {
          "content-type": contentType,
          "cache-control": "no-cache",
          connection: "keep-alive",
          "x-agentfuse-agent": route.agentId
        });

        const decoder = new TextDecoder();
        let sseBuffer = "";
        for await (const chunk of upstreamRes.body) {
          res.write(chunk);
          sseBuffer += decoder.decode(chunk, { stream: true });
        }
        sseBuffer += decoder.decode();
        res.end();

        const usage = extractUsageFromSse(sseBuffer, requestedModel);
        engine.recordUsage({
          agentId: route.agentId,
          sessionId: route.sessionId,
          provider: route.provider,
          model: usage.model || requestedModel,
          path: route.upstreamPath,
          statusCode: upstreamRes.status,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          latencyMs: Date.now() - started
        });
        return;
      }

      const respBuf = Buffer.from(await upstreamRes.arrayBuffer());
      let usage = { inputTokens: 0, outputTokens: 0, model: requestedModel };
      if (contentType.includes("application/json") && respBuf.length > 0) {
        try {
          const parsedResp = JSON.parse(respBuf.toString("utf8"));
          usage = extractUsageFromJson(parsedResp);
        } catch {
          // Non-JSON response body
        }
      }

      const recorded = engine.recordUsage({
        agentId: route.agentId,
        sessionId: route.sessionId,
        provider: route.provider,
        model: usage.model || requestedModel,
        path: route.upstreamPath,
        statusCode: upstreamRes.status,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        latencyMs: Date.now() - started
      });

      res.writeHead(upstreamRes.status, {
        "content-type": contentType,
        "content-length": respBuf.length,
        "x-agentfuse-agent": route.agentId,
        "x-agentfuse-cost-usd": String(recorded.costUsd),
        "x-agentfuse-session-spend-usd": String(recorded.sessionSpendUsd)
      });
      res.end(respBuf);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 502, {
          error: {
            type: "agentfuse_proxy_error",
            code: "UPSTREAM_ERROR",
            message: err instanceof Error ? err.message : "Proxy error"
          }
        });
      } else {
        res.end();
      }
    }
  });

  return { server, engine, config };
}
