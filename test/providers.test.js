import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { validateAiConfig, createRemoteEngine, PROVIDERS } from "../src/llm/providers.js";

function server(handler) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => handler(req, body ? JSON.parse(body) : null, res));
    }).listen(0, () => resolve({ s, url: `http://127.0.0.1:${s.address().port}` }));
  });
}

test("validateAiConfig fills provider defaults and rejects bad input", () => {
  assert.deepEqual(validateAiConfig({ provider: "local" }), { provider: "local" });
  assert.deepEqual(validateAiConfig({ provider: "ollama" }), { provider: "ollama", url: PROVIDERS.ollama.url, model: "llama3.2" });
  assert.equal(validateAiConfig({ provider: "anthropic" }).model, PROVIDERS.anthropic.model);
  assert.throws(() => validateAiConfig({ provider: "openai" }), /model name/);
  assert.throws(() => validateAiConfig({ provider: "custom", model: "m", url: "not a url" }), /http/);
  assert.throws(() => validateAiConfig({ provider: "nope" }), /Choose/);
});

test("Anthropic engine sends key, system prompt and model", async () => {
  let seen;
  const { s, url } = await server((req, body, res) => {
    seen = { path: req.url, key: req.headers["x-api-key"], version: req.headers["anthropic-version"], body };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ content: [{ type: "text", text: "<think>x</think>OK" }] }));
  });
  try {
    const engine = createRemoteEngine({ provider: "anthropic", url, model: "claude-test" }, { apiKey: "sk-test" });
    assert.equal(await engine.complete("SYS", "hello"), "OK");
    assert.equal(seen.path, "/messages");
    assert.equal(seen.key, "sk-test");
    assert.ok(seen.version);
    assert.equal(seen.body.system, "SYS");
    assert.equal(seen.body.model, "claude-test");
  } finally {
    s.close();
  }
});

test("OpenAI-compatible providers send bearer key; errors are plain English", async () => {
  let auth;
  const { s, url } = await server((req, body, res) => {
    auth = req.headers.authorization;
    if (body.model === "bad") {
      res.statusCode = 401;
      return res.end("nope");
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
  });
  try {
    const ok = createRemoteEngine({ provider: "openai", url, model: "m" }, { apiKey: "k" });
    assert.equal(await ok.complete("s", "u"), "OK");
    assert.equal(auth, "Bearer k");
    const bad = createRemoteEngine({ provider: "openrouter", url, model: "bad" }, { apiKey: "k" });
    await assert.rejects(bad.complete("s", "u"), /rejected the API key/);
  } finally {
    s.close();
  }
});

test("missing key and unreachable Ollama give clear messages", async () => {
  assert.throws(() => createRemoteEngine({ provider: "openai", url: "https://x/v1", model: "m" }, {}), /API key/);
  const ollama = createRemoteEngine({ provider: "ollama", url: "http://127.0.0.1:9/v1", model: "llama3.2" });
  await assert.rejects(ollama.complete("s", "u"), /Can't reach Ollama/);
});
