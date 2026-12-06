import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as k from "../public/kernel.js";
import { parsePartial } from "../public/partial.js";
import { claudeOracle, makeCore, OracleError } from "../public/oracle.js";

globalThis.performance ??= { now: () => Date.now() };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test("parsePartial reads every prefix of a real answer without throwing, and the whole exactly", () => {
  const answer = JSON.stringify({ result: { state: k.new_game(7, "easy"), message: 'Placed 5 at r1c3 ("ok").\n' } });
  for (let i = 0; i <= answer.length; i++) parsePartial(answer.slice(0, i));
  assert.deepEqual(parsePartial(answer), JSON.parse(answer));
});

test("parsePartial closes boards, strings and keys at sensible points", () => {
  assert.deepEqual(parsePartial('{"result":{"puzzle":[[5,3,0],[6,'), { result: { puzzle: [[5, 3, 0], [6]] } });
  assert.deepEqual(parsePartial('{"result":" 1 2 3\\n  +--'), { result: " 1 2 3\n  +--" });
  assert.deepEqual(parsePartial('{"result":{"state":{"puz'), { result: { state: {} } });
  assert.deepEqual(parsePartial('{"result":{"found":tr'), { result: {} });
  assert.deepEqual(parsePartial('{"result":"a\\'), { result: "a" });
  assert.deepEqual(parsePartial('{"result":"\\u00'), { result: "" });
  assert.equal(parsePartial(""), undefined);
  assert.equal(parsePartial("garbage"), undefined);
});

function sseResponse(frames, { status = 200 } = {}) {
  const body = frames.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
  // Split the body at awkward places, like a real network does.
  const chunks = [body.slice(0, 7), body.slice(7, 41), body.slice(41)];
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { "content-type": "text/event-stream" } });
}

test("claudeOracle asks for a stream, hears the performance, and returns the answer", async () => {
  let asked;
  globalThis.fetch = async (url, init) => {
    asked = init;
    return sseResponse([["thinking", { text: "hmm" }], ["text", { text: '{"result":' }], ["text", { text: '"r5c3"}' }],
      ["done", { result: "r5c3", cached: false }]]);
  };
  const heard = [];
  const { core, transcript } = makeCore({ oracle: claudeOracle(), onProgress: (pending, e) => heard.push([pending.name, e]) });
  assert.equal(await core.cell_name(4, 2), "r5c3");
  assert.equal(new Headers(asked.headers).get("accept"), "text/event-stream");
  assert.deepEqual(heard.map(([n, e]) => [n, e.type]), [["cell_name", "thinking"], ["cell_name", "text"], ["cell_name", "text"]]);
  assert.equal(transcript[0].cached, null);
});

test("claudeOracle turns a streamed error, a cut stream and a JSON refusal into OracleErrors", async () => {
  const { core } = makeCore({ oracle: claudeOracle() });
  globalThis.fetch = async () => sseResponse([["text", { text: "{" }], ["error", { status: 502, error: "cell_name: the answer was cut off" }]]);
  await assert.rejects(core.cell_name(0, 0), (e) => e instanceof OracleError && /cut off/.test(e.message));
  globalThis.fetch = async () => sseResponse([["text", { text: "{" }]]);
  await assert.rejects(core.cell_name(0, 1), (e) => e instanceof OracleError && /without an answer/.test(e.message));
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "the oracle is closed" }), { status: 503, headers: { "content-type": "application/json" } });
  await assert.rejects(core.cell_name(0, 2), (e) => e instanceof OracleError && /closed/.test(e.message));
});

test("claudeOracle still accepts a remembered answer sent as plain JSON", async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ result: "r1c1", cached: true }), { headers: { "content-type": "application/json" } });
  const { core, transcript } = makeCore({ oracle: claudeOracle() });
  assert.equal(await core.cell_name(0, 0), "r1c1");
  assert.equal(transcript[0].cached, "the gallery");
});
