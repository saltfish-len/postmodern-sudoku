// POST /api/fn/<name> — ask Claude to *be* one function of the game.
//
// The browser sends only a function name and its arguments. The prompt is
// built here from the fixed score in spec.js, so this endpoint cannot be used
// as a general-purpose Claude proxy. The API key never leaves the server.
//
// Two ways to receive the answer:
//   - plain JSON (default): {"result": ..., "cached": bool} once the answer is complete;
//   - Server-Sent Events, when the request sends `Accept: text/event-stream`: the
//     performer's summarized thinking and its answer arrive while they are written
//     (events `thinking`, `text`, `fallback`), then `done` {result, cached} or
//     `error` {status, error}. Every check (arguments, cap, memo) runs before the
//     stream opens, so refusals keep their plain JSON status codes.
//
// Environment (Cloudflare Pages → Settings → Variables and Secrets):
//   ANTHROPIC_API_KEY   secret, required (unless ORACLE_MODE=reference)
//   MODEL               default "claude-opus-5-5"
//   EFFORT              default "low"   (low | medium | high | xhigh | max)
//   DAILY_CALL_LIMIT    default 2000 real Claude calls per UTC day, counted atomically in D1
//   ALLOW_UNCAPPED      "1" to call Claude without the DB binding (no daily cap). Off by default:
//                       without a cap the endpoint refuses to spend money.
//   ORACLE_MODE         "reference" answers with the pure kernel (local dev, no key)
// Bindings:
//   DB                  D1 database: the daily counter (required unless ALLOW_UNCAPPED=1)
//   STORE               KV namespace, optional: shared memo of new_game answers (see REMEMBERED)

import Anthropic from "@anthropic-ai/sdk";
import { FUNCTIONS, INPUT_SCHEMAS, RECYCLED, REMEMBERED, SHAPES, SYSTEM_PROMPT, buildPrompt, fits, wrapSchema } from "../../../public/spec.js";
import { JUDGES, judge } from "../../../public/judge.js";
import * as kernel from "../../../public/kernel.js";

const MAX_BODY_BYTES = 8 * 1024;
const MEMO_TTL_SECONDS = 60 * 60 * 24 * 30;

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

const DAY_TABLE = "CREATE TABLE IF NOT EXISTS calls (day TEXT PRIMARY KEY, n INTEGER NOT NULL)";
const INCREMENT = "INSERT INTO calls (day, n) VALUES (?1, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1 RETURNING n";

// Atomic: concurrent requests each get a distinct count, so a burst cannot all slip under the cap.
async function countCall(db) {
  const day = new Date().toISOString().slice(0, 10);
  try {
    return (await db.prepare(INCREMENT).bind(day).first("n"));
  } catch {
    await db.prepare(DAY_TABLE).run();
    return (await db.prepare(INCREMENT).bind(day).first("n"));
  }
}

async function sha256(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

class OracleFailure extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Ask Claude, streaming. `emit(event, data)` hears the performance as it happens:
// thinking (summarized), the answer's text, and a fallback to another model.
// Returns the wire value of the result.
async function askClaude(env, name, inputs, emit = () => {}) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  let response;
  try {
    const stream = client.beta.messages.stream({
      model: env.MODEL || "claude-opus-5-5",
      max_tokens: 16000,
      // If a safety classifier declines, the API re-runs the request on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      // Thinking happens either way; "summarized" lets the audience watch it.
      thinking: { type: "adaptive", display: "summarized" },
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildPrompt(name, inputs) }],
      output_config: {
        effort: env.EFFORT || "low",
        format: { type: "json_schema", schema: wrapSchema(SHAPES[FUNCTIONS[name].returns].schema) },
      },
      // No tools: the oracle may only think and answer.
    });
    for await (const event of stream) {
      if (event.type === "content_block_start" && event.content_block.type === "fallback") {
        emit("fallback", { model: event.content_block.to?.model ?? null });
      } else if (event.type === "content_block_delta") {
        if (event.delta.type === "thinking_delta") emit("thinking", { text: event.delta.thinking });
        else if (event.delta.type === "text_delta") emit("text", { text: event.delta.text });
      }
    }
    response = await stream.finalMessage();
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) throw new OracleFailure(429, "the oracle is busy; try again in a moment");
    if (e instanceof Anthropic.APIError) throw new OracleFailure(502, `the oracle failed (${e.status ?? "network"})`);
    throw new OracleFailure(502, e.message);
  }

  if (response.stop_reason === "refusal") throw new OracleFailure(502, `${name}: the model declined to answer`);
  if (response.stop_reason === "max_tokens") throw new OracleFailure(502, `${name}: the answer was cut off`);
  // After a fallback, content is [declined text, fallback, served answer]: read after the last fallback.
  const blocks = response.content;
  const lastFallback = blocks.map((b) => b.type).lastIndexOf("fallback");
  const text = blocks.slice(lastFallback + 1).filter((b) => b.type === "text").map((b) => b.text).join("");
  let result;
  try {
    result = JSON.parse(text).result;
  } catch {
    throw new OracleFailure(502, `${name}: malformed answer`);
  }
  const recycled = RECYCLED[FUNCTIONS[name].returns];
  if (recycled) {
    const [part, schema] = recycled(result);
    if (!fits(part, schema)) throw new OracleFailure(502, `${name}: the oracle's answer is too large to play on with`);
  }
  return result;
}

function sse(run) {
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const send = (event, data) => writer.write(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)).catch(() => {});
  (async () => {
    try {
      await run(send);
    } finally {
      await writer.close().catch(() => {});
    }
  })();
  return new Response(readable, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" },
  });
}

export async function onRequestPost({ request, env, params, waitUntil }) {
  const name = params.name;
  const spec = Object.hasOwn(FUNCTIONS, name) ? FUNCTIONS[name] : null;
  if (!spec) return json(404, { error: `no such function: ${name}` });

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return json(413, { error: "arguments too large" });
  let inputs;
  try {
    inputs = JSON.parse(raw);
  } catch {
    return json(400, { error: "arguments must be JSON" });
  }
  const expected = spec.params.map(([p]) => p);
  if (inputs === null || typeof inputs !== "object" || Array.isArray(inputs) ||
      Object.keys(inputs).length !== expected.length ||
      !spec.params.every(([p, shape]) => Object.hasOwn(inputs, p) && fits(inputs[p], INPUT_SCHEMAS[shape]))) {
    return json(400, { error: `${name} takes (${expected.join(", ")})` });
  }
  // Re-serialize in parameter order so the memo key and prompt are canonical.
  const canonicalInputs = Object.fromEntries(expected.map((p) => [p, inputs[p]]));

  if (env.ORACLE_MODE === "reference") {
    const value = kernel[name](...expected.map((p) => canonicalInputs[p]));
    return json(200, { result: SHAPES[spec.returns].encode(value), cached: false });
  }

  const store = REMEMBERED.has(name) ? env.STORE ?? null : null;
  const memoKey = "memo:" + (await sha256(name + JSON.stringify(canonicalInputs) + (env.MODEL || "") + (env.EFFORT || "")));
  if (store) {
    const hit = await store.get(memoKey, "json");
    if (hit !== null) return json(200, { result: hit.result, cached: true });
  }

  if (!env.ANTHROPIC_API_KEY) return json(500, { error: "the gallery has no API key configured" });

  // The daily cap: one atomic increment per real call, checked against the value it returns.
  if (env.DB) {
    const used = await countCall(env.DB);
    if (used > Number(env.DAILY_CALL_LIMIT ?? 2000)) {
      return json(429, { error: "the oracle has answered enough questions for today; try the drunk performer, or come back tomorrow" });
    }
  } else if (env.ALLOW_UNCAPPED !== "1") {
    return json(503, { error: "the gallery has no daily cap configured, so the oracle is closed" });
  }

  // An opening that breaks its own rules (no solution, givens that clash) is still
  // played, but not remembered: every later visitor would inherit it.
  const remember = (result) => {
    if (JUDGES[name] && judge(name, canonicalInputs, result).length) return;
    if (store) waitUntil(store.put(memoKey, JSON.stringify({ result }), { expirationTtl: MEMO_TTL_SECONDS }));
  };

  if ((request.headers.get("accept") ?? "").includes("text/event-stream")) {
    return sse(async (send) => {
      try {
        const result = await askClaude(env, name, canonicalInputs, send);
        remember(result);
        await send("done", { result, cached: false });
      } catch (e) {
        await send("error", { status: e.status ?? 502, error: e.message });
      }
    });
  }

  try {
    const result = await askClaude(env, name, canonicalInputs);
    remember(result);
    return json(200, { result, cached: false });
  } catch (e) {
    return json(e.status ?? 502, { error: e.message });
  }
}

export const onRequest = () => json(405, { error: "use POST" });
