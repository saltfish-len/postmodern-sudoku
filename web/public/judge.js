// judge.js — how to grade a function whose answer arithmetic cannot predict.
//
// Some functions are asked to roll dice: "invent a solution inspired by seed".
// Arithmetic rolls them with its own seeded PRNG, which no performer can know, so
// comparing answers cell by cell would mark every performance wrong. These are
// graded instead by the rules the description states: is the solution a
// solution, do the givens agree with it, does the puzzle have exactly one answer.
//
// A judge takes (inputs, wire value) and returns a list of faults, empty when the
// answer keeps every rule: { text, board?: "puzzle" | "solution" | "board",
// cells?: [[r, c], ...], right?: [[r, c, v], ...] } (right: what a cell should hold).

import * as kernel from "./kernel.js";

const nine = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const isDigit = (v) => Number.isInteger(v) && v >= 1 && v <= 9;
const isBoard = (b) => Array.isArray(b) && b.length === 9 &&
  b.every((row) => Array.isArray(row) && row.length === 9 && row.every((v) => v === 0 || isDigit(v)));
const name = ([r, c]) => kernel.cell_name(r, c);
const list = (cells, limit = 4) =>
  cells.slice(0, limit).map(name).join(", ") + (cells.length > limit ? ` and ${cells.length - limit} more` : "");
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
// About this many givens, as the description says "about".
const SLACK = 4;

function solutionFaults(solution, board = "solution") {
  if (!isBoard(solution)) return [{ text: `the ${board} is not a 9×9 board of digits`, board }];
  const faults = [];
  const holes = kernel.empty_cells(solution);
  if (holes.length) faults.push({ text: `the ${board} has ${plural(holes.length, "empty cell")}`, board, cells: holes });
  const clash = kernel.conflicts(solution);
  if (clash.length) faults.push({ text: `the ${board} repeats a digit at ${list(clash)}`, board, cells: clash });
  return faults;
}

// A puzzle against its own solution: givens that disagree, givens that clash,
// and how many ways it can be finished.
function puzzleFaults(puzzle, solution, { clues = null } = {}) {
  if (!isBoard(puzzle)) return [{ text: "the puzzle is not a 9×9 board of digits", board: "puzzle" }];
  const faults = [];
  if (isBoard(solution)) {
    const off = [];
    for (const r of nine) for (const c of nine) {
      if (puzzle[r][c] !== 0 && puzzle[r][c] !== solution[r][c]) off.push([r, c]);
    }
    if (off.length) {
      faults.push({
        text: `${plural(off.length, "given")} ${off.length === 1 ? "disagrees" : "disagree"} with its own solution (${list(off)})`,
        board: "puzzle", cells: off, right: off.map(([r, c]) => [r, c, solution[r][c]]),
      });
    }
  }
  const clash = kernel.conflicts(puzzle);
  if (clash.length) faults.push({ text: `the givens repeat a digit at ${list(clash)}`, board: "puzzle", cells: clash });
  const ways = kernel.count_solutions(puzzle, 2);
  if (ways === 0) faults.push({ text: "the puzzle has no solution" });
  else if (ways > 1) faults.push({ text: "the puzzle has more than one solution" });
  if (clues !== null) {
    const n = kernel.filled_count(puzzle);
    if (Math.abs(n - clues) > SLACK) faults.push({ text: `${n} givens, where about ${clues} were asked for` });
  }
  return faults;
}

export const JUDGES = {
  generate_solution: (_inputs, wire) => solutionFaults(wire, "board"),

  dig_holes: ({ solution, clues }, wire) => {
    const faults = puzzleFaults(wire, solution);
    if (isBoard(wire) && kernel.filled_count(wire) < clues) {
      faults.push({ text: `${kernel.filled_count(wire)} givens remain, fewer than the ${clues} asked for` });
    }
    return faults;
  },

  new_game: ({ difficulty }, wire) => {
    const state = wire ?? {};
    const clues = kernel.DIFFICULTY_CLUES[difficulty] ?? kernel.DIFFICULTY_CLUES.medium;
    const faults = [...solutionFaults(state.solution), ...puzzleFaults(state.puzzle, state.solution, { clues })];
    if (JSON.stringify(state.board) !== JSON.stringify(state.puzzle)) {
      faults.push({ text: "the board is not the same as the puzzle", board: "board" });
    }
    if (state.moves !== 0) faults.push({ text: `moves is ${JSON.stringify(state.moves)}, not 0` });
    if (state.status !== "playing") faults.push({ text: `status is ${JSON.stringify(state.status)}, not "playing"` });
    return faults;
  },
};

export function judge(name, inputs, wire) {
  try {
    return JUDGES[name](inputs, wire);
  } catch (e) {
    return [{ text: `the answer could not be judged: ${e.message}` }];
  }
}
