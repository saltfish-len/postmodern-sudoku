// kernel.js — the purely functional Sudoku kernel, ported from sudoku/core.py.
// Data is never mutated (boards are arrays of arrays treated as values), every
// exported function is pure, and randomness enters only as an explicit seed.
// In the gallery this is "arithmetic": the reference the oracle is graded
// against, and the offline "reference" / "drunk" performers.

import { HELP } from "./spec.js";

export const SIZE = 9;
export const BOX = 3;
export const EMPTY = 0;
export const DIGITS = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9]);
export const DIFFICULTY_CLUES = Object.freeze({ easy: 40, medium: 32, hard: 26 });

const range = (n) => Array.from({ length: n }, (_, i) => i);
const ALL_CELLS = Object.freeze(range(SIZE * SIZE).map((i) => [Math.floor(i / SIZE), i % SIZE]));

// ---- board geometry -------------------------------------------------------

export const empty_board = () => range(SIZE).map(() => range(SIZE).map(() => EMPTY));
export const row_values = (board, r) => [...board[r]];
export const col_values = (board, c) => range(SIZE).map((r) => board[r][c]);
export const box_values = (board, r, c) => {
  const r0 = BOX * Math.floor(r / BOX), c0 = BOX * Math.floor(c / BOX);
  return range(BOX * BOX).map((i) => board[r0 + Math.floor(i / BOX)][c0 + (i % BOX)]);
};

const computePeers = (r, c) => {
  const r0 = BOX * Math.floor(r / BOX), c0 = BOX * Math.floor(c / BOX);
  return ALL_CELLS.filter(([i, j]) =>
    !(i === r && j === c) &&
    (i === r || j === c || (i >= r0 && i < r0 + BOX && j >= c0 && j < c0 + BOX)));
};
const PEERS = Object.freeze(ALL_CELLS.map(([r, c]) => computePeers(r, c)));
export const peers = (r, c) => PEERS[r * SIZE + c].map(([i, j]) => [i, j]);

export const place = (board, r, c, v) =>
  board.map((row, i) => row.map((x, j) => (i === r && j === c ? v : x)));
export const empty_cells = (board) => ALL_CELLS.filter(([r, c]) => board[r][c] === EMPTY).map(([r, c]) => [r, c]);
export const filled_count = (board) => SIZE * SIZE - empty_cells(board).length;

// ---- rules ----------------------------------------------------------------

export const candidates = (board, r, c) => {
  if (board[r][c] !== EMPTY) return [];
  const taken = new Set(PEERS[r * SIZE + c].map(([i, j]) => board[i][j]));
  return DIGITS.filter((v) => !taken.has(v));
};
export const is_valid_move = (board, r, c, v) =>
  DIGITS.includes(v) && PEERS[r * SIZE + c].every(([i, j]) => board[i][j] !== v);
// The peers of (r, c) that already hold v, each named with where it meets (r, c):
// its row (left to right), then its column (top to bottom), then the rest of its box.
function clashes(board, r, c, v) {
  const found = [];
  for (let j = 0; j < 9; j++) if (j !== c && board[r][j] === v) found.push(`${cell_name(r, j)} in its row`);
  for (let i = 0; i < 9; i++) if (i !== r && board[i][c] === v) found.push(`${cell_name(i, c)} in its column`);
  const br = r - (r % 3), bc = c - (c % 3);
  for (let i = br; i < br + 3; i++) {
    for (let j = bc; j < bc + 3; j++) if (i !== r && j !== c && board[i][j] === v) found.push(`${cell_name(i, j)} in its box`);
  }
  return found;
}

export const conflicts = (board) =>
  ALL_CELLS.filter(([r, c]) =>
    board[r][c] !== EMPTY && PEERS[r * SIZE + c].some(([i, j]) => board[i][j] === board[r][c]))
    .map(([r, c]) => [r, c]);
export const is_complete = (board) => empty_cells(board).length === 0;
export const is_solved = (board) => is_complete(board) && conflicts(board).length === 0;

// ---- search ---------------------------------------------------------------

export const most_constrained = (board) =>
  empty_cells(board).reduce(
    (best, cell) => (best === null || candidates(board, ...cell).length < candidates(board, ...best).length ? cell : best),
    null);

// first non-null result of f over xs, evaluated lazily
const firstOf = (xs, f) => xs.reduce((found, x) => (found !== null ? found : f(x)), null);

export const solve = (board) => {
  const search = (b) => {
    const cell = most_constrained(b);
    if (cell === null) return b;
    const [r, c] = cell;
    return firstOf(candidates(b, r, c), (v) => search(place(b, r, c, v)));
  };
  return conflicts(board).length ? null : search(board);
};

export const count_solutions = (board, limit = 2) => {
  const go = (b, budget) => {
    const cell = most_constrained(b);
    if (cell === null) return 1;
    const [r, c] = cell;
    return candidates(b, r, c).reduce(
      (acc, v) => (acc >= budget ? acc : acc + go(place(b, r, c, v), budget - acc)), 0);
  };
  return conflicts(board).length ? 0 : Math.min(go(board, limit), limit);
};

// ---- generation (pure given a seed) ---------------------------------------

// mulberry32: a tiny seeded PRNG; returns a *new* generator, so callers stay pure.
const prng = (seed) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const shuffled = (rand, xs) =>
  xs.reduce((acc, _, i) => {
    const j = i + Math.floor(rand() * (acc.length - i));
    const out = [...acc];
    [out[i], out[j]] = [out[j], out[i]];
    return out;
  }, [...xs]);

export const generate_solution = (seed) => {
  const rand = prng(seed);
  const rows = shuffled(rand, range(BOX)).flatMap((b) => shuffled(rand, range(BOX)).map((r) => b * BOX + r));
  const cols = shuffled(rand, range(BOX)).flatMap((s) => shuffled(rand, range(BOX)).map((c) => s * BOX + c));
  const digits = shuffled(rand, DIGITS);
  const pattern = (r, c) => (BOX * (r % BOX) + Math.floor(r / BOX) + c) % SIZE;
  return rows.map((r) => cols.map((c) => digits[pattern(r, c)]));
};

export const dig_holes = (solution, seed, clues) =>
  shuffled(prng(seed), ALL_CELLS).reduce((b, [r, c]) => {
    if (filled_count(b) <= clues) return b;
    const attempt = place(b, r, c, EMPTY);
    return count_solutions(attempt, 2) === 1 ? attempt : b;
  }, solution);

export const new_game = (seed, difficulty) => {
  const solution = generate_solution(seed);
  const puzzle = dig_holes(solution, seed + 1, DIFFICULTY_CLUES[difficulty] ?? DIFFICULTY_CLUES.medium);
  return { puzzle, board: puzzle, solution, moves: 0, status: "playing" };
};

// ---- game logic -----------------------------------------------------------

const command = (kind, extra = {}) => ({ kind, row: -1, col: -1, value: 0, note: "", ...extra });
const KEYWORDS = {
  h: "hint", hint: "hint", c: "check", check: "check", s: "solve", solve: "solve",
  "?": "help", help: "help", q: "quit", quit: "quit", exit: "quit",
};
const digitsOf = (ts) => {
  const parts = ts.length === 1 ? [...ts[0]] : ts;
  return parts.every((p) => p.length === 1 && "0123456789".includes(p)) ? parts.map(Number) : null;
};

export const parse_command = (text) => {
  const tokens = text.replaceAll(",", " ").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return command("invalid", { note: "empty input; type ? for help" });
  if (tokens.length === 1 && Object.hasOwn(KEYWORDS, tokens[0])) return command(KEYWORDS[tokens[0]]);
  if (tokens[0] === "e" || tokens[0] === "erase") {
    const nums = tokens.length > 1 ? digitsOf(tokens.slice(1)) : null;
    if (nums === null || nums.length !== 2 || !nums.every((n) => n >= 1 && n <= SIZE))
      return command("invalid", { note: "erase needs a row and a column, e.g. 'e 5 3'" });
    return command("erase", { row: nums[0] - 1, col: nums[1] - 1 });
  }
  const nums = digitsOf(tokens);
  if (nums === null || nums.length !== 3)
    return command("invalid", { note: `cannot understand '${text.trim()}'; type ? for help` });
  const [r, c, v] = nums;
  if (!(r >= 1 && r <= SIZE && c >= 1 && c <= SIZE)) return command("invalid", { note: "rows and columns go from 1 to 9" });
  if (v === 0) return command("erase", { row: r - 1, col: c - 1 });
  return command("place", { row: r - 1, col: c - 1, value: v });
};

export const help_text = () => HELP;
export const cell_name = (r, c) => `r${r + 1}c${c + 1}`;
export const wrong_cells = (state) =>
  ALL_CELLS.filter(([r, c]) => state.board[r][c] !== EMPTY && state.board[r][c] !== state.solution[r][c])
    .map(([r, c]) => [r, c]);

const with_ = (state, changes) => ({ ...state, ...changes });

export const step = (state, cmd) => {
  const { kind } = cmd;
  if (kind === "help") return [state, help_text()];
  if (kind === "invalid") return [state, cmd.note];
  if (state.status !== "playing") return [state, "The game is over."];
  if (kind === "quit") return [with_(state, { status: "quit" }), "Goodbye."];
  if (kind === "solve") return [with_(state, { board: state.solution, status: "gave_up" }), "Here is the solution."];

  if (kind === "place" || kind === "erase") {
    const { row: r, col: c } = cmd;
    if (state.puzzle[r][c] !== EMPTY) return [state, `${cell_name(r, c)} is a given and cannot be changed.`];
    const value = kind === "place" ? cmd.value : EMPTY;
    const board = place(state.board, r, c, value);
    const moved = with_(state, { board, moves: state.moves + 1 });
    if (is_solved(board)) return [with_(moved, { status: "won" }), `Solved in ${moved.moves} moves!`];
    if (kind === "erase") return [moved, `Erased ${cell_name(r, c)}.`];
    const named = clashes(state.board, r, c, value);
    const clash = named.length ? ` (conflicts with ${named.join(", ")})`
      : is_valid_move(state.board, r, c, value) ? "" : " (not a digit from 1 to 9)";
    return [moved, `Placed ${value} at ${cell_name(r, c)}${clash}.`];
  }

  if (kind === "check") {
    const wrong = wrong_cells(state);
    return [state, wrong.length === 0 ? "No mistakes so far."
      : `${wrong.length} wrong: ` + wrong.map(([r, c]) => cell_name(r, c)).join(", ")];
  }

  if (kind === "hint") {
    const wrong = wrong_cells(state);
    if (wrong.length) return [state, `${cell_name(...wrong[0])} is wrong.`];
    const cell = most_constrained(state.board);
    if (cell === null) return [state, "Nothing left to hint."];
    const [r, c] = cell;
    const v = state.solution[r][c];
    const board = place(state.board, r, c, v);
    const moved = with_(state, { board, moves: state.moves + 1 });
    if (is_solved(board)) return [with_(moved, { status: "won" }), `Hint: ${cell_name(r, c)} = ${v}. Solved!`];
    return [moved, `Hint: ${cell_name(r, c)} = ${v}.`];
  }

  return [state, `Unknown command '${kind}'.`];
};

export const render = (state) => {
  const rule = "   +-------+-------+-------+";
  const header = "     " + [0, 3, 6].map((s) => [s, s + 1, s + 2].map((c) => c + 1).join(" ")).join("   ");
  const cell = (v) => (v === EMPTY ? "." : String(v));
  const line = (r) => ` ${r + 1} | ` +
    [0, 3, 6].map((s) => [s, s + 1, s + 2].map((c) => cell(state.board[r][c])).join(" ")).join(" | ") + " |";
  const grid = range(SIZE).flatMap((r) => (r % BOX === 0 ? [rule, line(r)] : [line(r)])).concat([rule]);
  const clashing = conflicts(state.board);
  const footer = [`moves: ${state.moves}   blanks: ${empty_cells(state.board).length}   status: ${state.status}`]
    .concat(clashing.length ? ["conflicts: " + clashing.map(([r, c]) => cell_name(r, c)).join(", ")] : []);
  return [header, ...grid, ...footer].join("\n");
};
