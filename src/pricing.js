import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PRICING_PATH = join(__dirname, "..", "pricing.json");

export function loadPricingTable(customPath) {
  const target = customPath || DEFAULT_PRICING_PATH;
  const raw = readFileSync(target, "utf8");
  const parsed = JSON.parse(raw);
  return {
    fallback: parsed._default || { input: 2.0, output: 8.0 },
    models: parsed.models || {}
  };
}

export function resolveModelPricing(modelName, table) {
  if (!modelName || typeof modelName !== "string") {
    return table.fallback;
  }
  const normalized = modelName.trim().toLowerCase();
  if (table.models[normalized]) {
    return table.models[normalized];
  }
  // Longest prefix match (e.g. "claude-sonnet-4-20250514" -> "claude-sonnet-4")
  let bestKey = null;
  for (const key of Object.keys(table.models)) {
    const k = key.toLowerCase();
    if (normalized.startsWith(k) && (!bestKey || k.length > bestKey.length)) {
      bestKey = key;
    }
  }
  return bestKey ? table.models[bestKey] : table.fallback;
}

export function calculateCostUsd(modelName, inputTokens, outputTokens, table) {
  const rates = resolveModelPricing(modelName, table);
  const inCost = ((inputTokens || 0) / 1_000_000) * rates.input;
  const outCost = ((outputTokens || 0) / 1_000_000) * rates.output;
  return Number((inCost + outCost).toFixed(8));
}

export function extractUsageFromJson(body) {
  if (!body || typeof body !== "object") {
    return { inputTokens: 0, outputTokens: 0, model: null };
  }
  const usage = body.usage || {};
  const inputTokens =
    Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const outputTokens =
    Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  const model = typeof body.model === "string" ? body.model : null;
  return { inputTokens, outputTokens, model };
}

export function extractUsageFromSse(sseText, fallbackModel = null) {
  let inputTokens = 0;
  let outputTokens = 0;
  let model = fallbackModel;
  let contentChars = 0;

  const lines = sseText.split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed.model && typeof parsed.model === "string") {
        model = parsed.model;
      }
      if (parsed.usage) {
        const inTok = Number(parsed.usage.prompt_tokens ?? parsed.usage.input_tokens ?? 0);
        const outTok = Number(parsed.usage.completion_tokens ?? parsed.usage.output_tokens ?? 0);
        if (inTok > 0) inputTokens = inTok;
        if (outTok > 0) outputTokens = outTok;
      }
      // Anthropic message_start carries input_tokens
      if (parsed.message?.usage) {
        const inTok = Number(parsed.message.usage.input_tokens ?? 0);
        if (inTok > 0) inputTokens = inTok;
        if (parsed.message.model) model = parsed.message.model;
      }
      // OpenAI delta text fallback counter
      const delta = parsed.choices?.[0]?.delta?.content;
      if (typeof delta === "string") contentChars += delta.length;
      const anthropicDelta = parsed.delta?.text;
      if (typeof anthropicDelta === "string") contentChars += anthropicDelta.length;
    } catch {
      // Ignore non-JSON SSE lines
    }
  }

  // Rough fallback if stream omitted usage chunk
  if (outputTokens === 0 && contentChars > 0) {
    outputTokens = Math.max(1, Math.ceil(contentChars / 4));
  }

  return { inputTokens, outputTokens, model };
}
