#!/usr/bin/env node
import { createAgentFuseServer } from "./proxy.js";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--port" || a === "-p") out.port = Number(argv[++i]);
    else if (a === "--host") out.host = argv[++i];
    else if (a === "--max-session-usd") out.maxSessionUsd = Number(argv[++i]);
    else if (a === "--max-daily-usd") out.maxDailyUsd = Number(argv[++i]);
    else if (a === "--loop-threshold") out.loopThreshold = Number(argv[++i]);
    else if (a === "--loop-window-sec") out.loopWindowMs = Number(argv[++i]) * 1000;
    else if (a === "--openai-upstream") out.openaiUpstream = argv[++i];
    else if (a === "--anthropic-upstream") out.anthropicUpstream = argv[++i];
    else if (a === "--pricing") out.pricingPath = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`
AgentFuse v0.1.0 — Drop-in AI Agent Cost & Loop Circuit Breaker

Usage:
  agentfuse [options]

Options:
  -p, --port <number>            Port to listen on (default: 8787, env: PORT)
      --host <string>            Host to bind (default: 127.0.0.1)
      --max-session-usd <usd>    Hard budget cap per session (default: 5.00)
      --max-daily-usd <usd>      Hard budget cap per day (default: 20.00)
      --loop-threshold <n>       Identical/near-identical calls to trip breaker (default: 4)
      --loop-window-sec <sec>    Sliding window in seconds (default: 30)
      --openai-upstream <url>    OpenAI-compatible upstream (default: https://api.openai.com)
      --anthropic-upstream <url> Anthropic-compatible upstream (default: https://api.anthropic.com)
      --pricing <path>           Path to custom pricing.json
  -h, --help                     Show this help
`);
  process.exit(0);
}

const port = args.port || Number(process.env.PORT || 8787);
const host = args.host || process.env.HOST || "127.0.0.1";

const { server, engine } = createAgentFuseServer({
  maxSessionUsd: args.maxSessionUsd ?? Number(process.env.AGENTFUSE_MAX_SESSION_USD || 5.0),
  maxDailyUsd: args.maxDailyUsd ?? Number(process.env.AGENTFUSE_MAX_DAILY_USD || 20.0),
  loopThreshold: args.loopThreshold ?? Number(process.env.AGENTFUSE_LOOP_THRESHOLD || 4),
  loopWindowMs: args.loopWindowMs ?? Number(process.env.AGENTFUSE_LOOP_WINDOW_SEC || 30) * 1000,
  openaiUpstream: args.openaiUpstream,
  anthropicUpstream: args.anthropicUpstream,
  pricingPath: args.pricingPath
});

server.listen(port, host, () => {
  const cfg = engine.config;
  console.log(`
  ⚡ AgentFuse v0.1.0 running on http://${host}:${port}
  ──────────────────────────────────────────────────────────
  Dashboard:      http://${host}:${port}/
  OpenAI drop-in: OPENAI_BASE_URL=http://${host}:${port}/v1
  Anthropic:      ANTHROPIC_BASE_URL=http://${host}:${port}/anthropic
  Scoped agent:   OPENAI_BASE_URL=http://${host}:${port}/agents/my-bot/v1

  Guardrails:     $${cfg.maxSessionUsd.toFixed(2)}/session · $${cfg.maxDailyUsd.toFixed(2)}/day · Loop ${cfg.loopThreshold}x/${Math.round(cfg.loopWindowMs / 1000)}s
  Privacy:        Zero-secret logging (API keys are never stored)
`);
});
