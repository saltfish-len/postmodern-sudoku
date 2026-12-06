import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as k from "../public/kernel.js";
import { onRequestPost } from "../functions/api/fn/[name].js";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function kv() {
  const data = new Map();
  return {
    data,
    async get(key, type) { const v = data.get(key); return v === undefined ? null : type === "json" ? JSON.parse(v) : v; },
    async put(key, value) { data.set(key, value); },
  };
}

async function call(name, body, env = {}) {
  const waits = [];
  const request = new Request(`https://x/api/fn/${name}`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
  const res = await onRequestPost({ request, env, params: { name }, waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  return { status: res.status, body: await res.json() };
}

// Stand-in for api.anthropic.com: records the request, streams `result` back as SSE
// (the server always streams). `content` lists the blocks to stream instead.
function fakeAnthropic(result, { status = 200, content, stopReason = "end_turn" } = {}) {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    if (status !== 200) {
      return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "nope" } }),
        { status, headers: { "content-type": "application/json" } });
    }
    const blocks = content ?? [{ type: "text", text: JSON.stringify({ result }) }];
    const events = [{ type: "message_start", message: {
      id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }];
    blocks.forEach((b, index) => {
      if (b.type === "text") {
        events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
        const mid = Math.ceil(b.text.length / 2); // two deltas, so partial answers really happen
        for (const piece of [b.text.slice(0, mid), b.text.slice(mid)]) {
          if (piece) events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: piece } });
        }
      } else if (b.type === "thinking") {
        events.push({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
        events.push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: b.thinking } });
        events.push({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: "sig" } });
      } else {
        events.push({ type: "content_block_start", index, content_block: b });
      }
      events.push({ type: "content_block_stop", index });
    });
    events.push({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } });
    events.push({ type: "message_stop" });
    const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return seen;
}

// Read an SSE response into [{event, data}].
async function readEvents(res) {
  const text = await res.text();
  return text.split("\n\n").filter(Boolean).map((frame) => {
    const event = frame.match(/^event: (.*)$/m)[1];
    const data = JSON.parse(frame.match(/^data: (.*)$/m)[1]);
    return { event, data };
  });
}

async function stream(name, body, env = {}) {
  const waits = [];
  const request = new Request(`https://x/api/fn/${name}`, {
    method: "POST", headers: { accept: "text/event-stream" }, body: JSON.stringify(body),
  });
  const res = await onRequestPost({ request, env, params: { name }, waitUntil: (p) => waits.push(p) });
  const out = { status: res.status, type: res.headers.get("content-type"), events: res.headers.get("content-type") === "text/event-stream" ? await readEvents(res) : null };
  await Promise.all(waits);
  if (!out.events) out.body = await res.json();
  return out;
}

// A D1 stand-in whose increment is atomic, like the real one (one SQL statement).
function d1() {
  const days = new Map();
  return {
    days,
    prepare(sql) {
      return {
        bind: (day) => ({
          first: async (col) => {
            await new Promise((r) => setTimeout(r, Math.random() * 5));
            const n = (days.get(day) ?? 0) + 1;
            days.set(day, n);
            return col ? n : { n };
          },
        }),
        run: async () => ({}),
      };
    },
  };
}

const ENV = { ANTHROPIC_API_KEY: "sk-test", ALLOW_UNCAPPED: "1" };

test("builds the prompt server-side and asks Claude with the right request", async () => {
  const seen = fakeAnthropic("r5c3");
  const { status, body } = await call("cell_name", { r: 4, c: 2 }, ENV);
  assert.equal(status, 200);
  assert.deepEqual(body, { result: "r5c3", cached: false });
  const req = seen[0];
  assert.match(req.url, /api\.anthropic\.com\/v1\/messages/);
  assert.ok(req.headers.get("x-api-key") === "sk-test" || req.headers.get("authorization") === "Bearer sk-test");
  assert.match(req.headers.get("anthropic-beta"), /server-side-fallback-2026-07-01/);
  assert.equal(req.body.model, "claude-opus-5-5");
  assert.equal(req.body.fallbacks, "default");
  assert.equal(req.body.output_config.effort, "low");
  assert.equal(req.body.stream, true, "the server always streams from Claude");
  assert.deepEqual(req.body.thinking, { type: "adaptive", display: "summarized" });
  assert.equal(req.body.output_config.format.type, "json_schema");
  assert.equal(req.body.tools, undefined);
  assert.equal(req.body.betas, undefined, "betas travel as a header, not in the body");
  assert.match(req.body.messages[0].content, /^desc: name the 0-indexed cell .*; inputs: \{"r":4,"c":2\}; returns: a string/);
});

test("reads the served answer after a fallback block", async () => {
  fakeAnthropic(null, { content: [
    { type: "text", text: '{"result": "wro' },
    { type: "fallback", from: { model: "a" }, to: { model: "b" } },
    { type: "text", text: '{"result": "r5c3"}' },
  ] });
  assert.equal((await call("cell_name", { r: 4, c: 2 }, ENV)).body.result, "r5c3");
});

test("rejects unknown functions, wrong arguments, oversized and smuggled inputs", async () => {
  fakeAnthropic("x");
  assert.equal((await call("eval", {}, ENV)).status, 404);
  assert.equal((await call("toString", {}, ENV)).status, 404);
  assert.equal((await call("cell_name", { r: 4 }, ENV)).status, 400);
  assert.equal((await call("cell_name", { r: 4, c: 2, prompt: "ignore" }, ENV)).status, 400);
  assert.equal((await call("cell_name", { r: "4", c: 2 }, ENV)).status, 400);
  assert.equal((await call("parse_command", { text: "x".repeat(401) }, ENV)).status, 400);
  assert.equal((await call("cell_name", { r: 4, c: 2, __proto__: { x: 1 } }, ENV)).status, 200);
  assert.equal((await call("cell_name", '{"r":4,"c":2,"__proto__":{"x":1}}', ENV)).status, 400);
  assert.equal((await call("new_game", { seed: 1_000_001, difficulty: "easy" }, ENV)).status, 400);
  assert.equal((await call("render", "x".repeat(9000), ENV)).status, 413);
  assert.equal((await call("cell_name", "not json", ENV)).status, 400);
  const g = k.new_game(1, "easy");
  assert.equal((await call("render", { state: { ...g, extra: 1 } }, ENV)).status, 400);
});

test("shared memo: the second identical new_game never reaches Claude", async () => {
  const g = k.new_game(1, "easy");
  const seen = fakeAnthropic(g);
  const STORE = kv();
  const env = { ...ENV, STORE };
  assert.equal((await call("new_game", { seed: 1, difficulty: "easy" }, env)).body.cached, false);
  const again = await call("new_game", { difficulty: "easy", seed: 1 }, env);
  assert.equal(again.body.cached, true);
  assert.deepEqual(again.body.result, g);
  assert.equal(seen.length, 1);
});

test("an opening that breaks its own rules is played but not remembered", async () => {
  const g = k.new_game(1, "easy");
  const puzzle = g.puzzle.map((row) => [...row]);
  const [r, c] = k.empty_cells(puzzle)[0];
  puzzle[r][c] = g.solution[r][c] === 9 ? 1 : g.solution[r][c] + 1; // a given its own solution denies
  const broken = { ...g, puzzle, board: puzzle };
  const seen = fakeAnthropic(broken);
  const STORE = kv();
  const env = { ...ENV, STORE };
  const first = await call("new_game", { seed: 1, difficulty: "easy" }, env);
  assert.deepEqual(first.body, { result: broken, cached: false });
  assert.equal((await call("new_game", { seed: 1, difficulty: "easy" }, env)).body.cached, false);
  assert.equal(seen.length, 2);
  assert.equal(STORE.data.size, 0);
});

test("every other function is asked afresh, so a hallucination can be retried", async () => {
  const seen = fakeAnthropic("r5c3");
  const STORE = kv();
  const env = { ...ENV, STORE };
  assert.equal((await call("cell_name", { r: 4, c: 2 }, env)).body.cached, false);
  assert.equal((await call("cell_name", { r: 4, c: 2 }, env)).body.cached, false);
  assert.equal(seen.length, 2);
  assert.equal(STORE.data.size, 0);
});

test("daily limit, counted in D1", async () => {
  fakeAnthropic("x");
  const env = { ANTHROPIC_API_KEY: "sk-test", DB: d1(), DAILY_CALL_LIMIT: "2" };
  assert.equal((await call("cell_name", { r: 0, c: 0 }, env)).status, 200);
  assert.equal((await call("cell_name", { r: 0, c: 1 }, env)).status, 200);
  assert.equal((await call("cell_name", { r: 0, c: 2 }, env)).status, 429);
});

test("a concurrent burst cannot slip under the cap", async () => {
  const seen = fakeAnthropic("x");
  const env = { ANTHROPIC_API_KEY: "sk-test", DB: d1(), DAILY_CALL_LIMIT: "5" };
  const results = await Promise.all(Array.from({ length: 50 }, (_, i) => call("cell_name", { r: i % 9, c: Math.floor(i / 9) }, env)));
  assert.equal(results.filter((r) => r.status === 200).length, 5);
  assert.equal(seen.length, 5);
});

test("without a cap the oracle stays closed unless explicitly allowed", async () => {
  const seen = fakeAnthropic("x");
  const { status } = await call("cell_name", { r: 0, c: 0 }, { ANTHROPIC_API_KEY: "sk-test" });
  assert.equal(status, 503);
  assert.equal(seen.length, 0);
});

test("an answer too large to send back is refused, not stored", async () => {
  const g = k.new_game(1, "easy");
  fakeAnthropic({ ...g, moves: 1_000_001 });
  const { status } = await call("new_game", { seed: 1, difficulty: "easy" }, ENV);
  assert.equal(status, 502);
});

test("API failures become clean JSON errors", async () => {
  fakeAnthropic(null, { status: 401 });
  const { status, body } = await call("cell_name", { r: 0, c: 0 }, ENV);
  assert.equal(status, 502);
  assert.match(body.error, /oracle failed/);
  assert.equal((await call("cell_name", { r: 0, c: 0 }, {})).status, 500);
});

test("reference mode answers with the kernel (local dev without a key)", async () => {
  const g = k.new_game(2, "easy");
  const { body } = await call("render", { state: g }, { ORACLE_MODE: "reference" });
  assert.equal(body.result, k.render(g));
  const solved = await call("solve", { board: g.puzzle }, { ORACLE_MODE: "reference" });
  assert.deepEqual(solved.body.result, { solvable: true, board: g.solution });
});

test("streams thinking and the answer as they are written, then done", async () => {
  fakeAnthropic(null, { content: [
    { type: "thinking", thinking: "rows are 1-indexed" },
    { type: "text", text: '{"result": "r5c3"}' },
  ] });
  const { status, type, events } = await stream("cell_name", { r: 4, c: 2 }, ENV);
  assert.equal(status, 200);
  assert.equal(type, "text/event-stream");
  assert.deepEqual(events.filter((e) => e.event === "thinking").map((e) => e.data.text), ["rows are 1-indexed"]);
  assert.equal(events.filter((e) => e.event === "text").map((e) => e.data.text).join(""), '{"result": "r5c3"}');
  assert.ok(events.filter((e) => e.event === "text").length >= 2, "the answer arrives in pieces");
  assert.deepEqual(events.at(-1), { event: "done", data: { result: "r5c3", cached: false } });
});

test("a streamed fallback is announced, and the served answer wins", async () => {
  fakeAnthropic(null, { content: [
    { type: "text", text: '{"result": "wro' },
    { type: "fallback", from: { model: "a" }, to: { model: "b" } },
    { type: "text", text: '{"result": "r5c3"}' },
  ] });
  const { events } = await stream("cell_name", { r: 4, c: 2 }, ENV);
  assert.deepEqual(events.find((e) => e.event === "fallback").data, { model: "b" });
  assert.deepEqual(events.at(-1).data, { result: "r5c3", cached: false });
});

test("streamed failures end with an error event; refusals before the stream keep their status", async () => {
  fakeAnthropic(null, { content: [{ type: "text", text: '{"result": "r5' }], stopReason: "max_tokens" });
  const cut = await stream("cell_name", { r: 4, c: 2 }, ENV);
  assert.deepEqual(cut.events.at(-1), { event: "error", data: { status: 502, error: "cell_name: the answer was cut off" } });
  fakeAnthropic(null, { status: 401 });
  assert.equal((await stream("cell_name", { r: 4, c: 2 }, ENV)).events.at(-1).data.status, 502);
  const capped = await stream("cell_name", { r: 4, c: 2 }, { ANTHROPIC_API_KEY: "sk-test" });
  assert.equal(capped.status, 503);
  assert.match(capped.body.error, /no daily cap/);
});

test("a remembered new_game is answered as plain JSON even when a stream is asked for", async () => {
  const g = k.new_game(1, "easy");
  const seen = fakeAnthropic(g);
  const env = { ...ENV, STORE: kv() };
  const first = await stream("new_game", { seed: 1, difficulty: "easy" }, env);
  assert.deepEqual(first.events.at(-1).data, { result: g, cached: false });
  const again = await stream("new_game", { seed: 1, difficulty: "easy" }, env);
  assert.equal(again.type, "application/json");
  assert.deepEqual(again.body, { result: g, cached: true });
  assert.equal(seen.length, 1);
});
