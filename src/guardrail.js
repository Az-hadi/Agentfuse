import { createHash } from "node:crypto";
import { calculateCostUsd, loadPricingTable } from "./pricing.js";

function utcDayKey(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * Normalizes text so near-identical retry loops (e.g. "Retry #1", changing UUIDs/timestamps)
 * produce the same fingerprint while genuinely distinct prompts stay distinct.
 */
function normalizeTextForLoop(text) {
  if (typeof text !== "string") return "";
  return text
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/gi, "<iso>")
    .replace(/\b(retry|attempt|step|iteration|try)\s*#?\s*\d+\b/gi, "$1 <n>")
    .replace(/\s+/g, " ")
    .trim();
}

function extractMessageSignature(msg) {
  if (!msg || typeof msg !== "object") return "";
  const role = String(msg.role || "");
  let contentStr = "";
  if (typeof msg.content === "string") {
    contentStr = normalizeTextForLoop(msg.content);
  } else if (Array.isArray(msg.content)) {
    contentStr = msg.content
      .map((part) => {
        if (typeof part === "string") return normalizeTextForLoop(part);
        if (part?.type === "text") return normalizeTextForLoop(part.text || "");
        if (part?.type === "tool_use" || part?.type === "tool_result") {
          return `${part.type}:${part.name || ""}:${normalizeTextForLoop(JSON.stringify(part.input ?? part.content ?? ""))}`;
        }
        return part?.type || "";
      })
      .join("|");
  }
  const toolCalls = Array.isArray(msg.tool_calls)
    ? msg.tool_calls
        .map((tc) => `${tc.function?.name || ""}:${normalizeTextForLoop(tc.function?.arguments || "")}`)
        .join("|")
    : "";
  return `${role}:${contentStr}:${toolCalls}`;
}

export function computePayloadFingerprint(bodyObj) {
  if (!bodyObj || typeof bodyObj !== "object") {
    return createHash("sha256").update("empty").digest("hex").slice(0, 16);
  }
  const model = String(bodyObj.model || "unknown").toLowerCase();
  let core = "";

  if (Array.isArray(bodyObj.messages) && bodyObj.messages.length > 0) {
    // Focus on the last 3 messages so an agent stuck in a tool/retry loop at the tail
    // of a conversation is still detected even if earlier history differs slightly.
    const tail = bodyObj.messages.slice(-3);
    core = tail.map(extractMessageSignature).join("||");
  } else if (typeof bodyObj.prompt === "string") {
    core = normalizeTextForLoop(bodyObj.prompt);
  } else if (typeof bodyObj.input === "string") {
    core = normalizeTextForLoop(bodyObj.input);
  } else {
    core = normalizeTextForLoop(JSON.stringify(bodyObj));
  }

  return createHash("sha256")
    .update(`${model}::${core}`)
    .digest("hex")
    .slice(0, 16);
}

export class GuardrailEngine {
  constructor(options = {}) {
    this.config = {
      maxSessionUsd: Number(options.maxSessionUsd ?? 5.0),
      maxDailyUsd: Number(options.maxDailyUsd ?? 20.0),
      loopThreshold: Number(options.loopThreshold ?? 4),
      loopWindowMs: Number(options.loopWindowMs ?? 30_000),
      maxEvents: Number(options.maxEvents ?? 200)
    };
    this.pricing = options.pricingTable || loadPricingTable(options.pricingPath);
    this.startedAt = Date.now();
    this.agents = new Map();
    this.events = [];
    this.totals = {
      spendUsd: 0,
      requestsAllowed: 0,
      requestsBlocked: 0,
      inputTokens: 0,
      outputTokens: 0
    };
  }

  _getOrCreateAgent(agentId, sessionId = "default", now = Date.now()) {
    const day = utcDayKey(now);
    let agent = this.agents.get(agentId);
    if (!agent) {
      agent = {
        agentId,
        status: "active", // active | tripped_budget | tripped_loop | killed
        trippedReason: null,
        trippedAt: null,
        dayKey: day,
        dailySpendUsd: 0,
        totalSpendUsd: 0,
        sessions: new Map(),
        requestsAllowed: 0,
        requestsBlocked: 0,
        inputTokens: 0,
        outputTokens: 0,
        lastSeenAt: now,
        recentCalls: [] // { fingerprint, ts }
      };
      this.agents.set(agentId, agent);
    }
    if (agent.dayKey !== day) {
      agent.dayKey = day;
      agent.dailySpendUsd = 0;
      if (agent.status === "tripped_budget") {
        agent.status = "active";
        agent.trippedReason = null;
        agent.trippedAt = null;
      }
    }
    if (!agent.sessions.has(sessionId)) {
      agent.sessions.set(sessionId, { spendUsd: 0, requests: 0 });
    }
    agent.lastSeenAt = now;
    return agent;
  }

  /**
   * Evaluates whether an incoming request should be forwarded upstream.
   * Never stores headers or API keys.
   */
  checkRequest({ agentId = "default", sessionId = "default", bodyObj = null, model = null, path = "/v1/chat/completions", provider = "openai", now = Date.now() }) {
    const agent = this._getOrCreateAgent(agentId, sessionId, now);
    const session = agent.sessions.get(sessionId);

    // 1. Already tripped or manually killed
    if (agent.status !== "active") {
      const code =
        agent.status === "killed"
          ? "AGENT_KILLED"
          : agent.status === "tripped_loop"
            ? "AGENT_LOOP_DETECTED"
            : "AGENT_BUDGET_EXCEEDED";
      return this._block(agent, {
        sessionId,
        provider,
        model: model || bodyObj?.model || "unknown",
        path,
        code,
        reason: agent.trippedReason || `Agent '${agentId}' is blocked (${agent.status}).`,
        now
      });
    }

    // 2. Hard budget check (session & daily)
    if (session.spendUsd >= this.config.maxSessionUsd) {
      agent.status = "tripped_budget";
      agent.trippedAt = now;
      agent.trippedReason = `Session budget cap reached ($${session.spendUsd.toFixed(4)} / $${this.config.maxSessionUsd.toFixed(2)})`;
      return this._block(agent, {
        sessionId,
        provider,
        model: model || bodyObj?.model || "unknown",
        path,
        code: "AGENT_BUDGET_EXCEEDED",
        reason: agent.trippedReason,
        now
      });
    }

    if (agent.dailySpendUsd >= this.config.maxDailyUsd) {
      agent.status = "tripped_budget";
      agent.trippedAt = now;
      agent.trippedReason = `Daily budget cap reached ($${agent.dailySpendUsd.toFixed(4)} / $${this.config.maxDailyUsd.toFixed(2)})`;
      return this._block(agent, {
        sessionId,
        provider,
        model: model || bodyObj?.model || "unknown",
        path,
        code: "AGENT_BUDGET_EXCEEDED",
        reason: agent.trippedReason,
        now
      });
    }

    // 3. Sliding-window runaway-loop detection
    const fingerprint = computePayloadFingerprint(bodyObj);
    const cutoff = now - this.config.loopWindowMs;
    agent.recentCalls = agent.recentCalls.filter((c) => c.ts >= cutoff);
    agent.recentCalls.push({ fingerprint, ts: now });

    const matches = agent.recentCalls.filter((c) => c.fingerprint === fingerprint).length;
    if (matches >= this.config.loopThreshold) {
      agent.status = "tripped_loop";
      agent.trippedAt = now;
      agent.trippedReason = `Runaway loop detected (${matches} identical/near-identical calls within ${Math.round(this.config.loopWindowMs / 1000)}s, sig ${fingerprint.slice(0, 8)})`;
      return this._block(agent, {
        sessionId,
        provider,
        model: model || bodyObj?.model || "unknown",
        path,
        code: "AGENT_LOOP_DETECTED",
        reason: agent.trippedReason,
        now
      });
    }

    return { allowed: true, fingerprint };
  }

  _block(agent, { sessionId, provider, model, path, code, reason, now }) {
    agent.requestsBlocked += 1;
    this.totals.requestsBlocked += 1;
    this._recordEvent({
      timestamp: new Date(now).toISOString(),
      agentId: agent.agentId,
      sessionId,
      provider,
      model,
      path,
      outcome: "blocked",
      code,
      reason,
      statusCode: 429,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      latencyMs: 0
    });
    return {
      allowed: false,
      statusCode: 429,
      code,
      message: `AgentFuse circuit breaker: ${reason}`
    };
  }

  recordUsage({ agentId = "default", sessionId = "default", provider = "openai", model = "unknown", path = "/v1/chat/completions", statusCode = 200, inputTokens = 0, outputTokens = 0, latencyMs = 0, now = Date.now() }) {
    const agent = this._getOrCreateAgent(agentId, sessionId, now);
    const session = agent.sessions.get(sessionId);
    const costUsd = calculateCostUsd(model, inputTokens, outputTokens, this.pricing);

    agent.requestsAllowed += 1;
    agent.inputTokens += inputTokens;
    agent.outputTokens += outputTokens;
    agent.dailySpendUsd = Number((agent.dailySpendUsd + costUsd).toFixed(8));
    agent.totalSpendUsd = Number((agent.totalSpendUsd + costUsd).toFixed(8));
    session.spendUsd = Number((session.spendUsd + costUsd).toFixed(8));
    session.requests += 1;

    this.totals.requestsAllowed += 1;
    this.totals.inputTokens += inputTokens;
    this.totals.outputTokens += outputTokens;
    this.totals.spendUsd = Number((this.totals.spendUsd + costUsd).toFixed(8));

    // Pre-emptively mark budget tripped if this response pushed spend over cap
    if (agent.status === "active") {
      if (session.spendUsd >= this.config.maxSessionUsd) {
        agent.status = "tripped_budget";
        agent.trippedAt = now;
        agent.trippedReason = `Session budget cap reached ($${session.spendUsd.toFixed(4)} / $${this.config.maxSessionUsd.toFixed(2)})`;
      } else if (agent.dailySpendUsd >= this.config.maxDailyUsd) {
        agent.status = "tripped_budget";
        agent.trippedAt = now;
        agent.trippedReason = `Daily budget cap reached ($${agent.dailySpendUsd.toFixed(4)} / $${this.config.maxDailyUsd.toFixed(2)})`;
      }
    }

    this._recordEvent({
      timestamp: new Date(now).toISOString(),
      agentId,
      sessionId,
      provider,
      model,
      path,
      outcome: "allowed",
      code: null,
      reason: null,
      statusCode,
      inputTokens,
      outputTokens,
      costUsd,
      latencyMs
    });

    return { costUsd, sessionSpendUsd: session.spendUsd, dailySpendUsd: agent.dailySpendUsd };
  }

  killAgent(agentId, reason = "Manually killed from dashboard") {
    const now = Date.now();
    const agent = this._getOrCreateAgent(agentId, "default", now);
    agent.status = "killed";
    agent.trippedAt = now;
    agent.trippedReason = reason;
    return this._serializeAgent(agent);
  }

  resetAgent(agentId, { resetSpend = false } = {}) {
    const now = Date.now();
    const agent = this._getOrCreateAgent(agentId, "default", now);
    agent.status = "active";
    agent.trippedAt = null;
    agent.trippedReason = null;
    agent.recentCalls = [];
    if (resetSpend) {
      agent.dailySpendUsd = 0;
      for (const s of agent.sessions.values()) {
        s.spendUsd = 0;
      }
    }
    return this._serializeAgent(agent);
  }

  _recordEvent(evt) {
    this.events.unshift(evt);
    if (this.events.length > this.config.maxEvents) {
      this.events.length = this.config.maxEvents;
    }
  }

  _serializeAgent(agent) {
    let maxSessionSpend = 0;
    for (const s of agent.sessions.values()) {
      if (s.spendUsd > maxSessionSpend) maxSessionSpend = s.spendUsd;
    }
    return {
      agentId: agent.agentId,
      status: agent.status,
      trippedReason: agent.trippedReason,
      trippedAt: agent.trippedAt ? new Date(agent.trippedAt).toISOString() : null,
      sessionSpendUsd: Number(maxSessionSpend.toFixed(6)),
      dailySpendUsd: Number(agent.dailySpendUsd.toFixed(6)),
      totalSpendUsd: Number(agent.totalSpendUsd.toFixed(6)),
      requestsAllowed: agent.requestsAllowed,
      requestsBlocked: agent.requestsBlocked,
      inputTokens: agent.inputTokens,
      outputTokens: agent.outputTokens,
      lastSeenAt: new Date(agent.lastSeenAt).toISOString()
    };
  }

  getStats() {
    const agentList = Array.from(this.agents.values())
      .map((a) => this._serializeAgent(a))
      .sort((a, b) => b.totalSpendUsd - a.totalSpendUsd);

    const trippedAgents = agentList.filter((a) => a.status !== "active").length;

    return {
      version: "0.1.0",
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      config: {
        maxSessionUsd: this.config.maxSessionUsd,
        maxDailyUsd: this.config.maxDailyUsd,
        loopThreshold: this.config.loopThreshold,
        loopWindowSec: Math.round(this.config.loopWindowMs / 1000)
      },
      totals: {
        spendUsd: Number(this.totals.spendUsd.toFixed(6)),
        requestsAllowed: this.totals.requestsAllowed,
        requestsBlocked: this.totals.requestsBlocked,
        inputTokens: this.totals.inputTokens,
        outputTokens: this.totals.outputTokens,
        activeAgents: agentList.length,
        trippedAgents
      },
      agents: agentList,
      recentEvents: this.events.slice(0, 50)
    };
  }
}
