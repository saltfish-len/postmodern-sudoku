import test from "node:test";
import assert from "node:assert/strict";
import { judge } from "../public/judge.js";
import * as kernel from "../public/kernel.js";
import { makeCore } from "../public/oracle.js";

// An opening a performer really returned for seed 2026, easy: a famous puzzle
// remembered with one given wrong (r3c5 = 3, which its own solution says is 4).
const PUZZLE = [[5,3,0,6,7,0,0,0,0],[6,7,0,1,9,5,0,0,0],[1,9,8,0,3,0,0,6,0],[8,5,0,0,6,1,0,0,3],[4,2,0,8,0,3,0,0,1],[7,0,3,0,2,0,0,0,6],[0,6,0,0,3,0,2,8,0],[2,0,0,4,1,9,0,0,5],[0,0,0,0,8,0,0,7,9]];
const SOLUTION = [[5,3,4,6,7,8,9,1,2],[6,7,2,1,9,5,3,4,8],[1,9,8,3,4,2,5,6,7],[8,5,9,7,6,1,4,2,3],[4,2,6,8,5,3,7,9,1],[7,1,3,9,2,4,8,5,6],[9,6,1,5,3,7,2,8,4],[2,8,7,4,1,9,6,3,5],[3,4,5,2,8,6,1,7,9]];
const broken = { puzzle: PUZZLE, board: PUZZLE, solution: SOLUTION, moves: 0, status: "playing" };

test("arithmetic's own openings keep every rule", () => {
  for (const difficulty of ["easy", "medium", "hard"]) {
    for (const seed of [0, 7, 2026]) {
      assert.deepEqual(judge("new_game", { seed, difficulty }, kernel.new_game(seed, difficulty)), []);
    }
  }
});

test("a different but valid opening is not a fault", () => {
  const fixed = PUZZLE.map((row) => [...row]);
  fixed[2][4] = 4;
  assert.equal(kernel.count_solutions(fixed, 2), 1);
  const state = { ...broken, puzzle: fixed, board: fixed };
  assert.deepEqual(judge("new_game", { seed: 2026, difficulty: "easy" }, state), []);
});

test("the broken opening is caught, cell by cell", () => {
  const faults = judge("new_game", { seed: 2026, difficulty: "easy" }, broken);
  const texts = faults.map((f) => f.text).join(" | ");
  assert.match(texts, /1 given disagrees with its own solution \(r3c5\)/);
  assert.match(texts, /repeat a digit at r3c5, r7c5/);
  assert.match(texts, /no solution/);
  assert.deepEqual(faults.find((f) => f.right).right, [[2, 4, 4]]);
});

test("malformed answers become faults, never exceptions", () => {
  for (const wire of [{}, { puzzle: [], board: [], solution: [[1]], moves: 3, status: "won" }, null]) {
    const faults = judge("new_game", { seed: 1, difficulty: "easy" }, wire);
    assert.ok(faults.length > 0);
  }
});

test("the audit grades new_game by its rules, not by equality", async () => {
  const oracle = async () => ({ wire: broken });
  const { core, transcript } = makeCore({ oracle, audit: true });
  await core.new_game(2026, "easy");
  assert.equal(transcript[0].agrees, false);
  assert.ok(transcript[0].faults.length >= 3);

  const fixed = PUZZLE.map((row) => [...row]);
  fixed[2][4] = 4;
  const good = makeCore({ oracle: async () => ({ wire: { ...broken, puzzle: fixed, board: fixed } }), audit: true });
  await good.core.new_game(2026, "easy");
  assert.equal(good.transcript[0].agrees, true);
});
