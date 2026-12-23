# ⚡ AgentFuse

**Drop-in circuit breaker and real-time cost guardrail for AI agents.**
Stop runaway loops and overnight API bill shock with a single environment variable.

- **Zero dependencies** — pure Node.js 20+ (starts in <50ms)
- **1-line integration** — works with OpenAI, Anthropic, xAI, DeepSeek, OpenRouter, LangChain, CrewAI, AutoGen, and custom SDKs
- **Hard budget kill-switch** — cuts off an agent at your exact USD session or daily cap (`HTTP 429 AGENT_BUDGET_EXCEEDED`)
- **Runaway-loop circuit breaker** — catches identical and near-identical retry loops (even with incrementing counters/UUIDs) and trips before your wallet bleeds (`HTTP 429 AGENT_LOOP_DETECTED`)
- **Live dark-mode local dashboard** — inspect spend per agent, tokens, blocked calls, and one-click **Kill / Reset**
- **Zero-secret logging** — `Authorization` and `x-api-key` headers are forwarded in memory only and never stored or logged

---

## 30-Second Quickstart

```bash
git clone https://github.com/Az-hadi/Agentfuse.git
cd Agentfuse
npm start
```

Point any OpenAI-compatible or Anthropic-compatible agent at AgentFuse:

```bash
# OpenAI / OpenAI-compatible SDKs
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1

# Or scope traffic to a named agent without custom headers
export OPENAI_BASE_URL=http://127.0.0.1:8787/agents/research-bot/v1

# Anthropic SDKs
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787/anthropic
```

Open the live dashboard at **`http://127.0.0.1:8787/`**.

Try the zero-API-key local demo (uses an in-memory mock LLM):

```bash
npm run demo
```

---

## Architecture

```text
┌─────────────────────┐        1-line base URL        ┌─────────────────────────────┐
│   Your AI Agent(s)  │ ────────────────────────────► │         AgentFuse           │
│ OpenAI / Anthropic  │   OPENAI_BASE_URL=.../v1      │  http://127.0.0.1:8787      │
│  LangChain / MCP    │                               │                             │
└─────────────────────┘                               │  1. Kill / Breaker check    │
                                                      │  2. Session & Daily USD cap │
   HTTP 429 (Blocked)  ◄─── $0 upstream cost ─────────┤  3. Sliding-window loop hash│
   AGENT_LOOP_DETECTED                                │  4. Live Dashboard (GET /)  │
   AGENT_BUDGET_EXCEEDED                              └──────────────┬──────────────┘
                                                                     │ Allowed only
                                                                     ▼
                                                      ┌─────────────────────────────┐
                                                      │  Upstream LLM API           │
                                                      │  OpenAI / Anthropic / xAI   │
                                                      └─────────────────────────────┘
```

---

## Configuration

Pass CLI flags or environment variables:

| Option | Env Variable | Default | Description |
| --- | --- | --- | --- |
| `--port` | `PORT` | `8787` | Local proxy & dashboard port |
| `--max-session-usd` | `AGENTFUSE_MAX_SESSION_USD` | `5.00` | Hard USD cap per agent session |
| `--max-daily-usd` | `AGENTFUSE_MAX_DAILY_USD` | `20.00` | Hard USD cap per agent per UTC day |
| `--loop-threshold` | `AGENTFUSE_LOOP_THRESHOLD` | `4` | Repeated calls within window to trip breaker |
| `--loop-window-sec` | `AGENTFUSE_LOOP_WINDOW_SEC` | `30` | Sliding loop-detection window (seconds) |
| `--openai-upstream` | `OPENAI_UPSTREAM_URL` | `https://api.openai.com` | OpenAI-compatible upstream |
| `--anthropic-upstream` | `ANTHROPIC_UPSTREAM_URL` | `https://api.anthropic.com` | Anthropic-compatible upstream |
| `--pricing` | — | `./pricing.json` | Custom model pricing table (USD / 1M tokens) |

### Per-Agent Tracking

Identify agents either with headers or directly in the URL path:
- Header: `x-agent-id: billing-agent` (and optional `x-session-id: run-42`)
- URL path: `http://127.0.0.1:8787/agents/billing-agent/v1`

### Management API

- `GET /` — Live web dashboard
- `GET /api/health` — Health check
- `GET /api/stats` — Real-time JSON spend, agent states, and recent events
- `POST /api/agents/:id/kill` — Immediately trip kill-switch for an agent
- `POST /api/agents/:id/reset` — Reset circuit breaker (`{"resetSpend": true}` to also clear spend)

---

## Pricing: Open-Source vs. AgentFuse Cloud

| Tier | Price | What's Included |
| --- | --- | --- |
| **Self-Hosted (Open Source)** | **$0 (MIT)** | Unlimited local proxy, hard budget kill-switch, runaway-loop breaker, live web dashboard, editable `pricing.json`, zero-secret logging. |
| **Pro Cloud** *(Waitlist)* | **$19 / mo** | Hosted zero-setup proxy URL, Slack / Telegram / Webhook alerts when a breaker trips, 30-day spend history, up to 10 agents. |
| **Team Cloud** *(Waitlist)* | **$49 / mo** | Unlimited agents & custom per-agent policies, team RBAC, monthly budget rollups, audit log export, priority support. |

---

## Running Tests

```bash
npm test
```

All tests run locally against an in-memory mock upstream LLM — no API keys or network access required.

## License

MIT
