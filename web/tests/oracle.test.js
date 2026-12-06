import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as k from "../public/kernel.js";
import { FUNCTIONS, SHAPES } from "../public/spec.js";
import { makeCore, referenceOracle, drunkOracle, OracleError } from "../public/oracle.js";

globalThis.performance ??= { now: () => Date.now() };
const fixtures = JSON.parse(readFileSync(new URL("./fixtures.json", import.meta.url)));

test("with the reference oracle, every performed function equals the kernel", async () => {
  const { core, transcript } = makeCore({ oracle: referenceOracle(), audit: true });
  for (const { name, args } of fixtures) {
    assert.deepEqual(await core[name](...args), k[name](...args), name);
  }
  assert.ok(transcript.every((r) => r.agrees === true));
});

test("memoization: the same call asks the oracle once", async () => {
  let asked = 0;
  const oracle = async (name, inputs) => { asked++; return referenceOracle()(name, inputs); };
  const { core, transcript } = makeCore({ oracle });
  await core.peers(1, 1);
  await core.peers(1, 1);
  assert.equal(asked, 1);
  assert.deepEqual(transcript.map((r) => r.cached), [null, "memo"]);
});

test("memoize can name which functions are remembered (the gallery: only new_game)", async () => {
  let asked = 0;
  const oracle = async (name, inputs) => { asked++; return referenceOracle()(name, inputs); };
  const { core, transcript } = makeCore({ oracle, memoize: (name) => name === "new_game" });
  await core.peers(1, 1);
  await core.peers(1, 1);
  await core.new_game(3, "easy");
  await core.new_game(3, "easy");
  assert.equal(asked, 3);
  assert.deepEqual(transcript.map((r) => r.cached), [null, null, null, "memo"]);
});

test("defaults are filled in (count_solutions limit=2)", async () => {
  const seen = [];
  const { core } = makeCore({ oracle: async (name, inputs) => { seen.push(inputs); return { wire: 1 }; } });
  await core.count_solutions(k.empty_board());
  assert.equal(seen[0].limit, 2);
});

test("an answer of the wrong shape is an OracleError, never a crash later", async () => {
  const { core } = makeCore({ oracle: async () => ({ wire: { found: true } }) });
  await assert.rejects(core.most_constrained(k.empty_board()), OracleError);
});

test("the browser refuses to keep an answer it could not send back", async () => {
  const g = k.new_game(1, "easy");
  const { core } = makeCore({ oracle: async () => ({ wire: { ...g, moves: 1_000_001 } }) });
  await assert.rejects(core.new_game(1, "easy"), OracleError);
  const tall = makeCore({ oracle: async () => ({ wire: { state: { ...g, board: Array(17).fill(g.board[0]) }, message: "" } }) });
  await assert.rejects(tall.core.step(g, { kind: "hint", row: -1, col: -1, value: 0, note: "" }), OracleError);
});

test("the drunk oracle disagrees sometimes, always in shape", async () => {
  const { core, transcript } = makeCore({ oracle: drunkOracle(1.0, 3), audit: true });
  const g = k.new_game(3, "easy");
  await core.render(g);
  await core.step(g, { kind: "hint", row: -1, col: -1, value: 0, note: "" });
  await core.cell_name(1, 2);
  assert.ok(transcript.some((r) => r.agrees === false));
});

// The only hard contract of the piece: any schema-valid answer, however wrong,
// must leave the game playable. Drive the same loop the page runs.
function garbage(schema, rand) {
  if (schema.enum) return schema.enum[Math.floor(rand() * schema.enum.length)];
  switch (schema.type) {
    case "integer": return Math.floor(rand() * 101) - 50;
    case "boolean": return rand() < 0.5;
    case "string": return ["", "∅", "r0c0", "the board is a metaphor", "\n\n", "Solved!"][Math.floor(rand() * 6)];
    case "array": return Array.from({ length: Math.floor(rand() * 13) }, () => garbage(schema.items, rand));
    default: return Object.fromEntries(Object.entries(schema.properties).map(([p, s]) => [p, garbage(s, rand)]));
  }
}

test("the shell survives 25 games of schema-valid hallucination", async () => {
  for (let seed = 1; seed <= 25; seed++) {
    let x = seed;
    const rand = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
    const oracle = async (name) => ({ wire: garbage(SHAPES[FUNCTIONS[name].returns].schema, rand) });
    const { core } = makeCore({ oracle, audit: true });
    let state = await core.new_game(seed, "hard");
    await core.render(state);
    for (const line of ["5 3 7", "hint", "e 5 3", "check", "?", "solve", "zz", "q"]) {
      if (state.status !== "playing") break;
      const cmd = await core.parse_command(line);
      [state] = await core.step(state, cmd);
      assert.equal(typeof (await core.render(state)), "string");
    }
  }
});
