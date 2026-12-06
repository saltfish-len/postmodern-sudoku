import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as k from "../public/kernel.js";
import { FUNCTIONS, SHAPES } from "../public/spec.js";
import { conforms } from "../public/oracle.js";

const fixtures = JSON.parse(readFileSync(new URL("./fixtures.json", import.meta.url)));

test("every fixture from the Python kernel matches the JS kernel", () => {
  for (const { name, args, expected } of fixtures) {
    assert.deepEqual(k[name](...args), expected, `${name}(${JSON.stringify(args).slice(0, 120)})`);
  }
});

test("fixtures cover every function except the seeded generators", () => {
  const covered = new Set(fixtures.map((f) => f.name));
  const seeded = new Set(["generate_solution", "dig_holes", "new_game"]);
  for (const name of Object.keys(FUNCTIONS)) if (!seeded.has(name)) assert.ok(covered.has(name), name);
});

test("the spec names exactly the kernel's functions", () => {
  const kernelFns = Object.entries(k).filter(([, v]) => typeof v === "function").map(([n]) => n).sort();
  assert.deepEqual(Object.keys(FUNCTIONS).sort(), kernelFns);
  for (const [name, f] of Object.entries(FUNCTIONS)) {
    const required = f.params.length - Object.keys(f.defaults ?? {}).length;
    assert.equal(k[name].length, required, `${name} arity`);
  }
});

for (const difficulty of ["easy", "medium", "hard"]) {
  test(`generated ${difficulty} games are valid, unique and deterministic`, () => {
    for (const seed of [0, 1, 42, 2026]) {
      const g = k.new_game(seed, difficulty);
      assert.ok(k.is_solved(g.solution));
      assert.equal(k.count_solutions(g.puzzle), 1);
      assert.deepEqual(k.solve(g.puzzle), g.solution);
      assert.ok(k.filled_count(g.puzzle) >= k.DIFFICULTY_CLUES[difficulty]);
      assert.ok(g.puzzle.every((row, r) => row.every((v, c) => v === 0 || v === g.solution[r][c])));
      assert.deepEqual(g, k.new_game(seed, difficulty));
    }
  });
}

test("kernel never mutates its inputs", () => {
  const g = k.new_game(5, "easy");
  const frozen = structuredClone(g);
  k.step(g, { kind: "place", row: k.empty_cells(g.puzzle)[0][0], col: k.empty_cells(g.puzzle)[0][1], value: 1, note: "" });
  k.step(g, { kind: "hint", row: -1, col: -1, value: 0, note: "" });
  k.solve(g.puzzle);
  k.render(g);
  assert.deepEqual(g, frozen);
});

test("every kernel answer fits the schema the performer is held to", () => {
  for (const { name, args } of fixtures) {
    const shape = SHAPES[FUNCTIONS[name].returns];
    assert.ok(conforms(shape.encode(k[name](...args)), shape.schema), name);
  }
});
