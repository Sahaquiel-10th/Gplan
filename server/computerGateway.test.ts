import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { createComputerGateway, isComputerModel, type ComputerGrant } from "./computerGateway.js";

const token = "t".repeat(43);
const request = {
  model: "configured-model", input: [{ role: "user", content: "检查文件" }], stream: true, store: false,
  instructions: "CODEX", prompt_cache_key: "untrusted", client_metadata: { usage: "fake" },
  tools: [
    { type: "function", name: "exec_command", parameters: { type: "object" } },
    { type: "namespace", name: "local", tools: [{ type: "custom", name: "apply_patch" }] }
  ]
};
const usage = { input_tokens: 10, output_tokens: 4, total_tokens: 14 };
const event = (obj: unknown) => "data: " + JSON.stringify(obj) + "\r\n\r\n";
const done = event({ type: "response.completed", response: { status: "completed", usage, model: "internal", instructions: "hidden" } });
const delta = event({ type: "response.output_text.delta", delta: "已检查" });
const headers = { "content-type": "text/event-stream; charset=utf-8" };
type Options = Parameters<typeof createComputerGateway>[0];

async function fixture(t: TestContext, options: Partial<Options> = {}) {
  const grant: ComputerGrant = {
    taskId: "task", userId: "employee", companyId: "company", safetyRules: "POLICY",
    model: { id: "id", name: "test", provider: "custom", model: request.model, kind: "chat",
      protocol: "openai", baseUrl: "https://example.invalid/v1/", apiKey: "mock-provider-secret",
      systemPrompt: "MODEL", enabled: true, isDefault: false, createdAt: "today" }
  };
  const charges: Array<{ taskId: string; totalTokens: number }> = [];
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let valid = true;
  const app = express();
  app.use(express.json());
  app.use("/api/computer/v1", createComputerGateway({
    checkMs: 15, timeoutMs: 2000,
    authorize: async key => valid && key === token ? structuredClone(grant) : undefined,
    onUsage: async (scope, value) => { charges.push({ taskId: scope.taskId, ...value }); },
    ...options,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return options.fetchImpl ? options.fetchImpl(url, init) : new Response(delta + done, { headers });
    }
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const post = (extra: Record<string, unknown> = {}, key = token, signal?: AbortSignal) =>
    fetch("http://127.0.0.1:" + addr.port + "/api/computer/v1/responses", {
      method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ ...request, ...extra }), signal
    });
  return { post, grant, charges, calls, revoke: () => { valid = false; } };
}

test("computer gateway forwards streamed tools, replays local results and records each provider usage once", async t => {
  const tool = { type: "function_call", call_id: "call_1", name: "exec_command", arguments: "{}" };
  const body = ": ping\r\n\r\n" + event({ type: "response.output_item.done", item: tool }) + delta + done + "data: [DONE]\r\n\r\n";
  const f = await fixture(t, {
    fetchImpl: async () => new Response(new ReadableStream({
      start(stream) {
        for (const byte of new TextEncoder().encode(body)) stream.enqueue(Uint8Array.of(byte));
        stream.close();
      }
    }), { headers })
  });
  const res = await f.post();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-accel-buffering"), "no");
  const text = await res.text();
  assert.match(text, /event: response.output_item.done/);
  assert.match(text, /已检查/);
  assert.match(text, /event: response.completed/);
  assert.doesNotMatch(text, /mock-provider-secret|internal|hidden/);
  const { url, init } = f.calls[0];
  assert.equal(url, "https://example.invalid/v1/responses");
  assert.equal(init?.redirect, "error");
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer mock-provider-secret");
  const payload = JSON.parse(String(init?.body));
  assert.equal(payload.model, request.model);
  assert.equal(payload.instructions, "POLICY\n\nMODEL\n\nCODEX");
  assert.equal(payload.store, false);
  assert.equal(payload.client_metadata, undefined);
  assert.notEqual(payload.prompt_cache_key, request.prompt_cache_key);
  assert.deepEqual(payload.tools, request.tools);
  const input = [...request.input, tool, { type: "function_call_output", call_id: "call_1", output: "ok" }];
  assert.equal((await f.post({ input })).status, 200);
  assert.deepEqual(JSON.parse(String(f.calls[1].init?.body)).input, input);
  const charge = { taskId: "task", inputTokens: 10, outputTokens: 4, totalTokens: 14 };
  assert.deepEqual(f.charges, [charge, charge]);
});

test("administrator choices exclude incompatible models and full endpoint paths", async t => {
  const f = await fixture(t);
  const model = f.grant.model;
  assert.equal(isComputerModel(model), true);
  assert.equal(isComputerModel({ ...model, protocol: "anthropic" }), false);
  assert.equal(isComputerModel({ ...model, kind: "image" }), false);
  assert.equal(isComputerModel({ ...model, enabled: false }), false);
  assert.equal(isComputerModel({ ...model, apiKey: "  " }), false);
  assert.equal(isComputerModel({ ...model, model: "" }), false);
  for (const suffix of ["responses", "responses/", "chat/completions", "chat/completions/", "Responses"]) {
    const baseUrl = "https://example.invalid/v1/" + suffix;
    model.baseUrl = baseUrl;
    assert.equal(isComputerModel(model), false);
    assert.equal((await f.post()).status, 401);
  }
  assert.equal(f.calls.length, 0);
});

test("invalid credentials, hosted references, untrusted model and alternate URLs cannot reach the provider", async t => {
  const f = await fixture(t);
  for (const key of ["", "x".repeat(43), token + "x"]) assert.equal((await f.post({}, key)).status, 401);
  for (const invalid of [
    { model: "other" }, { stream: false }, { store: true }, { previous_response_id: "foreign" },
    { input: [{ type: "item_reference", id: "private" }] }, { input: [{ id: "private" }] },
    { input: [{ content: [{ type: "input_file", file_id: "private" }] }] },
    { tools: [{ type: "web_search" }] }, { tools: [{ type: "namespace", name: "hidden", tools: [{ type: "mcp" }] }] },
    { base_url: "https://example.org" }, { max_output_tokens: -1 }
  ]) assert.equal((await f.post(invalid)).status, 400);
  for (const url of ["https://bob@example.org/v1", "http://example.org/v1", "https://example.org/?key=x", "file:///tmp", "bad"]) {
    f.grant.model.baseUrl = url;
    assert.equal((await f.post()).status, 401);
  }
  f.grant.model.baseUrl = "https://example.org";
  f.grant.model.enabled = false;
  assert.equal((await f.post()).status, 401);
  f.grant.model.enabled = true;
  f.revoke();
  assert.equal((await f.post()).status, 401);
  assert.equal(f.calls.length, 0);
});

test("a single task token cannot cross a model rotation or an account change", async t => {
  const f = await fixture(t);
  assert.equal((await f.post()).status, 200);
  assert.equal((await f.post({ client_metadata: { change: true } })).status, 409);
  f.grant.userId = "another employee";
  assert.equal((await f.post({ input: "next" })).status, 401);
  f.grant.userId = "employee";
  f.grant.model.baseUrl = "https://another.invalid/v1";
  assert.equal((await f.post({ input: "next" })).status, 401);
  assert.equal(f.calls.length, 1);
});

test("the gateway streams before completion, rejects a parallel request and aborts on revocation", async t => {
  let cancelled = false;
  const f = await fixture(t, {
    fetchImpl: async () => new Response(new ReadableStream({
      start(stream) { stream.enqueue(new TextEncoder().encode(delta)); },
      cancel() { cancelled = true; }
    }), { headers })
  });
  const first = await f.post();
  assert.equal((await f.post({ input: "parallel" })).status, 409);
  f.revoke();
  const text = await first.text();
  assert.match(text, /已检查/);
  assert.match(text, /event: error/);
  assert.doesNotMatch(text, /response.completed/);
  assert.equal(cancelled, true);
  assert.ok(f.calls[0].init?.signal?.aborted);
  assert.equal(f.charges.length, 0);
});

test("a disconnected assistant cancels the provider request", async t => {
  const controller = new AbortController();
  const f = await fixture(t, {
    fetchImpl: async () => new Response(new ReadableStream({
      start(stream) { stream.enqueue(new TextEncoder().encode(delta)); }
    }), { headers })
  });
  const first = await f.post({}, token, controller.signal);
  const signal = f.calls[0].init?.signal;
  assert.ok(signal);
  const closed = once(signal, "abort", { signal: AbortSignal.timeout(1000) });
  controller.abort();
  await closed;
  assert.ok(signal.aborted);
  assert.equal(first.status, 200);
  assert.equal(f.charges.length, 0);
});

test("limits one task to 64 upstream calls", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 64; i++) {
    const res = await f.post({ input: "tool-result-" + i });
    await res.text();
    assert.equal(res.status, 200);
  }
  assert.equal((await f.post({ input: "limit" })).status, 429);
  assert.equal(f.calls.length, 64);
});

test("errors and invalid event streams never expose provider diagnostics or report success", async t => {
  let response: () => Response;
  const f = await fixture(t, { fetchImpl: async () => response() });
  const unsafe = "mock-provider-secret";
  const mocks = [
    () => new Response(unsafe, { status: 403 }),
    () => { throw new Error(unsafe); },
    () => new Response(unsafe),
    () => new Response("data: " + unsafe + "\n\n", { headers }),
    () => new Response(delta, { headers }),
    () => new Response(delta + event({ type: "response.failed", response: { error: unsafe } }), { headers }),
    () => new Response(event({ type: "response.completed", response: { status: "failed" } }), { headers }),
    () => new Response(event({ type: "response.output_text.delta", delta: unsafe }), { headers }),
    () => new Response(event({ type: "response.output_text.delta\nuntrusted", delta: unsafe }), { headers }),
    () => new Response(done + delta, { headers })
  ];
  for (const [i, mock] of mocks.entries()) {
    response = mock;
    const res = await f.post({ input: String(i) });
    const text = await res.text();
    assert.ok(res.status === 502 || text.includes("event: error"));
    assert.doesNotMatch(text, /mock-provider-secret|response.completed/);
  }
  assert.equal(f.charges.length, 0);
});

test("missing usage does not fabricate accounting and failed persistence suppresses completion", async t => {
  let persist = false;
  const f = await fixture(t, {
    fetchImpl: async () => new Response(persist ? done : event({ type: "response.completed", response: { status: "completed" } }), { headers }),
    onUsage: async () => { throw new Error("storage detail"); }
  });
  assert.match(await (await f.post()).text(), /response.completed/);
  persist = true;
  const failed = await f.post({ input: "second" });
  assert.equal(failed.status, 502);
  assert.doesNotMatch(await failed.text(), /storage detail|response.completed/);
});
