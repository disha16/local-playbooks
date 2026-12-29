// Which AI writes summaries and playbooks. Muesli-style: bring your own (API key
// or Ollama), or use the built-in offline model. Name hiding always runs locally
// before any text is sent anywhere.

import { createEndpointEngine, createOllamaEngine } from "./endpoint.js";
import { stripThinking } from "./local.js";

export const PROVIDERS = {
  local: { label: "Built-in (offline, downloads about 2 GB)", leavesComputer: false, needsKey: false },
  ollama: { label: "Ollama on this computer", url: "http://localhost:11434/v1", model: "llama3.2", leavesComputer: false, needsKey: false },
  anthropic: { label: "Anthropic Claude (API key)", url: "https://api.anthropic.com/v1", model: "claude-sonnet-5-5", leavesComputer: true, needsKey: true },
  openai: { label: "OpenAI (API key)", url: "https://api.openai.com/v1", model: "", leavesComputer: true, needsKey: true },
  openrouter: { label: "OpenRouter (API key)", url: "https://openrouter.ai/api/v1", model: "", leavesComputer: true, needsKey: true },
  custom: { label: "Your own server (OpenAI-compatible URL)", url: "", model: "", leavesComputer: true, needsKey: false },
};

export const DEFAULT_AI_CONFIG = { provider: "local" };

/** Normalize and check a saved/submitted config. Throws a plain-English error. */
export function validateAiConfig(input = {}) {
  const provider = PROVIDERS[input.provider] ? input.provider : null;
  if (!provider) throw new Error("Choose which AI should write summaries.");
  if (provider === "local") return { provider };
  const spec = PROVIDERS[provider];
  const url = String(input.url || spec.url || "").trim().replace(/\/+$/, "");
  const model = String(input.model || spec.model || "").trim();
  if (!/^https?:\/\/[^\s]+$/i.test(url)) throw new Error("Enter the server address, starting with http:// or https://.");
  if (!model) throw new Error("Enter a model name (for example the one shown in your provider's dashboard).");
  if (model.length > 200 || url.length > 500) throw new Error("That model name or address is too long.");
  return { provider, url, model };
}

export function createAnthropicEngine({ apiKey, model, url = PROVIDERS.anthropic.url, maxInputChars = 150000 }) {
  if (!apiKey) throw new Error("Add your Anthropic API key in setup.");
  const base = url.replace(/\/+$/, "");
  return {
    name: `Anthropic (${model})`,
    maxInputChars,
    async complete(system, user) {
      const res = await fetch(`${base}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model, max_tokens: 4000, temperature: 0.2, system, messages: [{ role: "user", content: user }] }),
      });
      if (!res.ok) throw new Error(friendlyError("Anthropic", res.status, await res.text()));
      const json = await res.json();
      return stripThinking((json.content || []).filter((b) => b.type === "text").map((b) => b.text).join(""));
    },
    async close() {},
  };
}

/** Build the engine for a validated config. The built-in model is loaded by the caller. */
export function createRemoteEngine(config, { apiKey } = {}) {
  const spec = PROVIDERS[config.provider];
  if (!spec || config.provider === "local") throw new Error("Built-in model is loaded separately.");
  if (spec.needsKey && !apiKey) throw new Error(`Add your ${spec.label.replace(/ \(.*\)$/, "")} API key in setup.`);
  if (config.provider === "anthropic") return createAnthropicEngine({ apiKey, model: config.model, url: config.url });
  const engine = config.provider === "ollama" ? createOllamaEngine(config) : createEndpointEngine({
    url: config.url,
    apiKey: apiKey || undefined,
    model: config.model,
    maxInputChars: spec.leavesComputer ? 120000 : 24000,
  });
  const label = spec.label.replace(/ \(.*\)$/, "");
  return {
    ...engine,
    name: `${label} (${config.model})`,
    async complete(system, user, options) {
      try {
        return await engine.complete(system, user, options);
      } catch (error) {
        if (/fetch failed|ECONNREFUSED/i.test(error.message) && config.provider === "ollama") {
          throw new Error("Can't reach Ollama. Open the Ollama app, run `ollama pull " + config.model + "` once, then retry.");
        }
        const m = /returned (\d+): ([\s\S]*)/.exec(error.message);
        throw new Error(m ? friendlyError(label, Number(m[1]), m[2]) : error.message);
      }
    },
  };
}

export function friendlyError(label, status, body = "") {
  if (status === 401 || status === 403) return `${label} rejected the API key. Check it in setup.`;
  if (status === 404) return `${label} doesn't recognize that model name. Check it in setup.`;
  if (status === 429) return `${label} says you're over your rate limit or out of credit.`;
  return `${label} returned an error (${status}): ${String(body).slice(0, 200)}`;
}
