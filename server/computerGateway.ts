import { Router, type Response as ExpressResponse } from "express";
import { hashToken } from "./security.js";
import type { ModelConfig } from "./types.js";

export type ComputerGrant = {
  taskId: string;
  userId: string;
  companyId: string;
  model: ModelConfig;
  safetyRules: string;
};

type Usage = { inputTokens: number; outputTokens: number; totalTokens: number };
type Options = {
  // The task service owns the binding to a live device, user, task and model.
  authorize: (token: string) => Promise<ComputerGrant | undefined>;
  onUsage: (grant: ComputerGrant, usage: Usage) => Promise<void>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  checkMs?: number;
};
type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);

// As in ONE, only server-owned diagnostics can cross the provider boundary.
class GatewayError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const denied = () => new GatewayError(401, "computer_grant_invalid", "电脑任务授权已失效，请检查任务和设备状态。");
const invalid = () => new GatewayError(400, "computer_invalid_request", "请求与本次电脑任务的模型或工具配置不符。");
const protocol = () => new GatewayError(502, "computer_invalid_stream", "模型未返回完整的 Responses 事件流，请检查模型配置。");

function endpoint(model: ModelConfig) {
  if (!model.enabled || model.kind !== "chat" || model.protocol !== "openai" || !model.apiKey.trim()
    || !model.model.trim() || model.model.length > 256 || /[\x00-\x1f]/.test(model.model)) throw denied();
  let url: URL;
  try { url = new URL(model.baseUrl); } catch { throw denied(); }
  const local = process.env.NODE_ENV !== "production" && url.protocol === "http:"
    && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) throw denied();
  const base = url.pathname.replace(/\/+$/, "");
  if (/\/(?:responses|chat\/completions)$/i.test(base)) throw denied();
  url.pathname = base + "/responses";
  return url.toString();
}

/** Keep the administrator's choices consistent with the actual provider route. */
export function isComputerModel(model: ModelConfig): boolean {
  try { endpoint(model); return true; }
  catch { return false; }
}

function binding(grant: ComputerGrant) {
  const { taskId, userId, companyId, model, safetyRules } = grant;
  return hashToken(JSON.stringify([taskId, userId, companyId, model.id, model.model, endpoint(model),
    model.apiKey, model.systemPrompt, safetyRules]));
}

// Codex replays history and tool results locally. A shared provider key must
// never let one user attach another user's stored response or hosted tool.
const fields = new Set(["model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls",
  "reasoning", "text", "stream", "store", "include", "max_output_tokens", "prompt_cache_key", "client_metadata"]);

function localTool(tool: unknown, nested = false): boolean {
  if (!isObject(tool) || typeof tool.name !== "string" || !tool.name || tool.name.length > 200) return false;
  if (tool.type === "function" || tool.type === "custom") return true;
  return !nested && tool.type === "namespace" && Array.isArray(tool.tools) && tool.tools.length <= 100
    && tool.tools.every(child => localTool(child, true));
}

function localInput(item: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (Array.isArray(item)) return item.every(child => localInput(child, depth + 1));
  if (!isObject(item)) return true;
  if (item.type === "item_reference" || ("id" in item && !item.type && !item.role) || "file_id" in item || "file_url" in item
    || ("image_url" in item && (typeof item.image_url !== "string" || !item.image_url.startsWith("data:image/")))) return false;
  return Object.values(item).every(child => localInput(child, depth + 1));
}

function requestBody(raw: unknown, grant: ComputerGrant, scope: string) {
  if (!isObject(raw) || Object.keys(raw).some(key => !fields.has(key))
    || raw.model !== grant.model.model || raw.stream !== true || (raw.store !== undefined && raw.store !== false)
    || (typeof raw.input !== "string" && (!Array.isArray(raw.input) || !raw.input.every(item => isObject(item) && localInput(item))))
    || (raw.instructions !== undefined && typeof raw.instructions !== "string")
    || (raw.tools !== undefined && (!Array.isArray(raw.tools) || raw.tools.length > 100 || !raw.tools.every(tool => localTool(tool))))
    || (raw.max_output_tokens !== undefined && (!Number.isSafeInteger(raw.max_output_tokens) || Number(raw.max_output_tokens) < 1))) {
    throw invalid();
  }
  const body = { ...raw };
  delete body.client_metadata;
  body.model = grant.model.model;
  body.store = false;
  body.prompt_cache_key = "computer_" + scope.slice(0, 32);
  body.instructions = [grant.safetyRules, grant.model.systemPrompt, raw.instructions].filter(Boolean).join("\n\n");
  if (raw.max_output_tokens !== undefined) body.max_output_tokens = Math.min(Number(raw.max_output_tokens), 32768);
  return JSON.stringify(body);
}

function getUsage(raw: unknown): Usage | undefined {
  if (!isObject(raw)) return;
  const input = raw.input_tokens, output = raw.output_tokens;
  if (typeof input !== "number" || typeof output !== "number" || input < 0 || output < 0
    || !Number.isSafeInteger(input) || !Number.isSafeInteger(output) || !Number.isSafeInteger(input + output)) return;
  const total = raw.total_tokens;
  return { inputTokens: input, outputTokens: output, totalTokens:
    typeof total === "number" && Number.isSafeInteger(total) && total >= input + output ? total : input + output };
}

function parseEvent(data: string, model: ModelConfig) {
  let event: unknown;
  try { event = JSON.parse(data); } catch { throw protocol(); }
  if (!isObject(event) || typeof event.type !== "string" || !/^response\.[a-zA-Z0-9_.-]+$/.test(event.type)
    || ["response.failed", "response.incomplete", "response.error"].includes(event.type) || event.error) throw protocol();
  if (event.response !== undefined) {
    const result = event.response;
    if (!isObject(result) || result.error) throw protocol();
    result.model = model.model;
    delete result.instructions;
    delete result.metadata;
  }
  if (model.apiKey.length >= 12 && JSON.stringify(event).includes(model.apiKey)) throw protocol();
  return event;
}

// Keep events incremental, even across split UTF-8 characters and CRLF pairs.
// Do not emit the completion until the usage callback has succeeded.
async function stream(response: Response, model: ModelConfig, signal: AbortSignal, emit: (event: Json) => void) {
  if (!response.ok || !response.body || !/^text\/event-stream\b/i.test(response.headers.get("content-type") || "")) {
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new GatewayError(502, "computer_provider_http", `模型服务返回 HTTP ${response.status}，请检查接入权限与模型配置。`);
    throw protocol();
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "", bytes = 0, completed: Json | undefined;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 32 * 1024 * 1024) throw protocol();
      pending = (pending + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
      let end: number;
      while ((end = pending.indexOf("\n\n")) >= 0) {
        const frame = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (!data || data === "[DONE]") continue;
        if (completed) throw protocol();
        const event = parseEvent(data, model);
        if (event.type === "response.completed") {
          if (!isObject(event.response) || event.response.status !== "completed") throw protocol();
          completed = event;
        } else emit(event);
      }
    }
    signal.throwIfAborted();
    if (!completed || (pending + decoder.decode()).trim()) throw protocol();
    return { completed, usage: getUsage((completed.response as Json).usage) };
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

function send(res: ExpressResponse, event: Json) {
  if (res.destroyed || res.writableLength > 2 * 1024 * 1024) throw denied();
  if (!res.headersSent) {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
    res.flushHeaders();
  }
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

export function createComputerGateway(opts: Options) {
  const router = Router();
  // The short-lived task credential is never retained in the replay guard.
  type Window = { scope: string; active: boolean; touched: number; requests: Set<string> };
  const windows = new Map<string, Window>();
  function reserve(key: string, scope: string, body: string) {
    const now = Date.now();
    // The task service issues one-hour credentials. Keep the guard slightly longer.
    for (const [id, window] of windows) if (!window.active && now - window.touched > 65 * 60_000) windows.delete(id);
    let window = windows.get(key);
    if (!window) {
      if (windows.size >= 10000) throw new GatewayError(503, "computer_busy", "电脑任务繁忙，请稍后再试。");
      window = { scope, active: false, touched: now, requests: new Set() };
      windows.set(key, window);
    }
    if (window.scope !== scope) throw denied();
    const id = hashToken(body);
    if (window.active || window.requests.has(id)) throw new GatewayError(409, "computer_duplicate", "该请求正在处理或已提交，请勿重复执行。");
    if (window.requests.size >= 64) throw new GatewayError(429, "computer_limit", "本次任务已达到模型调用次数上限。");
    window.requests.add(id);
    window.active = true;
    window.touched = now;
    return window;
  }

  router.post("/responses", async (req, res) => {
    const controller = new AbortController();
    const signal = controller.signal;
    const timeout = setTimeout(() => controller.abort(new GatewayError(504, "computer_timeout", "等待模型响应超时。")), opts.timeoutMs ?? 150000);
    res.once("close", () => { if (!res.writableEnded) controller.abort(denied()); });
    let timer: NodeJS.Timeout | undefined, window: Window | undefined;
    try {
      const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || "")?.[1];
      if (!token) throw denied();
      const grant = await opts.authorize(token);
      if (!grant) throw denied();
      signal.throwIfAborted();
      const scope = binding(grant);
      const body = requestBody(req.body, grant, scope);
      window = reserve(hashToken(token), scope, body);
      const revalidate = async () => {
        const current = await opts.authorize(token);
        if (!current || binding(current) !== scope) throw denied();
        signal.throwIfAborted();
      };
      let checking = false;
      timer = setInterval(() => {
        if (checking || signal.aborted) return;
        checking = true;
        void revalidate().catch(() => controller.abort(denied())).finally(() => { checking = false; });
      }, opts.checkMs ?? 1000);
      const upstream = await (opts.fetchImpl ?? fetch)(endpoint(grant.model), {
        method: "POST", redirect: "error", signal, body,
        headers: { "Content-Type": "application/json", Accept: "text/event-stream", Authorization: `Bearer ${grant.model.apiKey}` }
      });
      const { completed, usage } = await stream(upstream, grant.model, signal, event => send(res, event));
      if (usage) await opts.onUsage(grant, usage);
      await revalidate();
      send(res, completed);
      res.end();
    } catch (cause) {
      const error = signal.aborted ? signal.reason : cause;
      if (res.destroyed) return;
      const safe = error instanceof GatewayError ? error :
        new GatewayError(502, "computer_gateway_unavailable", "电脑任务的模型请求未完成，请检查连接和模型配置。");
      const info = { code: safe.code, message: safe.message };
      if (!res.headersSent) res.status(safe.status).json({ error: info });
      else res.end(`event: error\ndata: ${JSON.stringify({ type: "error", ...info })}\n\n`);
    } finally {
      if (window) window.active = false;
      clearTimeout(timeout);
      clearInterval(timer);
    }
  });
  return router;
}
