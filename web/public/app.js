// app.js — the imperative shell, and the only code here that touches the DOM.
// It knows nothing about Sudoku rules: it turns clicks into the text a player
// would type, and shows whatever state and message the performed
// functions return. It reads the state only to draw it, and compares it with
// arithmetic's answer only to point at the difference.
//
// Nothing here waits with the page locked. Moves join a queue and are performed
// one at a time (each needs the state the previous one returned); the player can
// keep choosing cells and digits meanwhile. While a function is performed, its
// summarized thinking and its half-written answer are shown as they arrive, and
// a board that is still being written is drawn from whatever exists of it so far.
//
// The board answers with the performer's own verdict, read from its message:
// green when it accepts a digit, red when it says the digit conflicts, on the
// cells and the row, column or box it names, even when it names the wrong ones.
// Arithmetic's opinion stays on the wall text.

import { makeCore, claudeOracle, drunkOracle, referenceOracle } from "./oracle.js";
import { parsePartial } from "./partial.js";
import { FUNCTIONS, REMEMBERED, SEED_RANGE, SHAPES } from "./spec.js";

const $ = (id) => document.getElementById(id);
const els = {
  settings: $("settings"), oracle: $("oracle"), difficulty: $("difficulty"), seed: $("seed"), audit: $("audit"),
  grid: $("grid"), draftNote: $("draft-note"), shapeNote: $("shape-note"), boardStatus: $("board-status"),
  pad: $("pad"), actions: document.querySelector(".actions"), consoleForm: $("console"), command: $("command"),
  message: $("message"), again: $("again"),
  queue: $("queue"), live: $("live"), idleNote: $("idle-note"), clock: $("clock"), ticker: $("ticker"),
  help: $("help"), log: $("log"), catalogue: $("catalogue"),
};

const MAX_QUEUE = 6;

let session = null;   // { token, core, transcript }
let state = null;     // the GameState as the performer last returned it
let selected = null;  // [r, c]
let queue = [];       // moves waiting their turn: { line, target: {r, c, v} | null, parse, phase }
let pumping = false;
let draft = null;     // { pending, board, base } — a board the performer is still writing
let marks = emptyMarks();
let last = null;      // { line, target } of the last performed move, for "ask again"
const live = new Map(); // pending -> { el, started, thinking, text, fallback, dirty }

function emptyMarks() {
  // unasked: cells the last step changed although nobody asked it to.
  // bad / unit: a conflict the performer reported, kept until the next step.
  // ok / refused: a brief flash of acceptance or refusal.
  return { unasked: new Set(), bad: new Set(), unit: new Set(), ok: new Set(), refused: new Set(), flashUntil: 0 };
}

// ---- small helpers ----------------------------------------------------------------

const key = (r, c) => `${r},${c}`;
const at = (board, r, c) => (Array.isArray(board?.[r]) ? board[r][c] : undefined);
const isPlaying = () => state && state.status === "playing";
const isCurrent = (token) => session?.token === token;
const short = (value, limit = 90) => {
  const text = typeof value === "string" ? JSON.stringify(value) : JSON.stringify(value) ?? String(value);
  return text.length <= limit ? text : text.slice(0, limit - 1) + "…";
};
const tail = (text, limit) => (text.length <= limit ? text : "…" + text.slice(-limit));
const el = (tag, className, content) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
};
const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;

function describe(command) {
  if (!command || typeof command !== "object") return short(command, 40);
  const cell = `r${command.row + 1}c${command.col + 1}`;
  switch (command.kind) {
    case "place": return `place ${command.value} at ${cell}`;
    case "erase": return `erase ${cell}`;
    case "invalid": return `an invalid command`;
    default: return command.kind;
  }
}

const GLOSS = {
  new_game: (i) => `inventing puzzle #${i.seed} (${i.difficulty})`,
  parse_command: (i) => `reading “${i.text}”`,
  step: (i) => `deciding what “${describe(i.command)}” does`,
  help_text: () => "recalling the rules",
};
const gloss = (pending) => GLOSS[pending.name]?.(pending.inputs) ?? pending.name;

// ---- the board ---------------------------------------------------------------------

const cells = [];
for (let r = 0; r < 9; r++) {
  for (let c = 0; c < 9; c++) {
    const cell = el("button", "cell");
    cell.type = "button";
    cell.dataset.r = r;
    cell.dataset.c = c;
    cell.setAttribute("role", "gridcell");
    if (c === 2 || c === 5) cell.classList.add("bx");
    if (r === 2 || r === 5) cell.classList.add("by");
    const digit = el("span", "digit");
    const pencil = el("span", "pencil");
    cell.append(digit, pencil);
    els.grid.append(cell);
    cells.push(cell);
  }
}

function askedMarks() {
  const asked = new Map();
  for (const item of queue) if (item.target) asked.set(key(item.target.r, item.target.c), item.target.v);
  return asked;
}

function drawGrid() {
  const board = Array.isArray(state?.board) ? state.board : [];
  const puzzle = Array.isArray(state?.puzzle) ? state.puzzle : [];
  const writing = draft?.board;
  const asked = askedMarks();
  const flashing = !writing && performance.now() < marks.flashUntil;
  els.grid.classList.toggle("locked", !isPlaying());
  els.grid.classList.toggle("drafting", Boolean(writing));
  els.draftNote.hidden = !writing;

  for (const cell of cells) {
    const r = Number(cell.dataset.r);
    const c = Number(cell.dataset.c);
    const k = key(r, c);
    let v = at(board, r, c);
    let drafted = false;
    if (writing) {
      const w = at(writing, r, c);
      if (w !== undefined) {
        drafted = draft.base === null || w !== v;
        v = w;
      } else if (draft.base === null) {
        v = undefined;
      }
    }
    const given = Number.isInteger(at(puzzle, r, c)) && at(puzzle, r, c) !== 0;
    const digit = cell.firstChild;
    const pencil = cell.lastChild;
    let label = "empty";
    if (Number.isInteger(v) && v >= 1 && v <= 9) {
      digit.textContent = String(v);
      label = String(v);
    } else if (v !== 0 && v !== undefined && v !== null) {
      digit.textContent = String(v); // the performer put something un-Sudoku here
      label = `“${v}”`;
    } else {
      digit.textContent = "";
    }
    cell.classList.toggle("given", given && !drafted && label !== "empty");
    cell.classList.toggle("entry", !given && !drafted && Number.isInteger(v) && v >= 1 && v <= 9);
    cell.classList.toggle("odd", v !== 0 && v !== undefined && v !== null && !(Number.isInteger(v) && v >= 1 && v <= 9));
    cell.classList.toggle("drafted", drafted);
    cell.classList.toggle("selected", Boolean(selected && selected[0] === r && selected[1] === c));
    cell.classList.toggle("conflict", !writing && marks.bad.has(k));
    cell.classList.toggle("conflict-unit", !writing && marks.unit.has(k) && !marks.bad.has(k));
    cell.classList.toggle("flash-ok", flashing && marks.ok.has(k));
    cell.classList.toggle("flash-refused", flashing && marks.refused.has(k));
    cell.classList.toggle("unasked", !writing && marks.unasked.has(k));
    const a = asked.get(k);
    pencil.textContent = a === undefined ? "" : a === 0 ? "×" : String(a);
    cell.classList.toggle("asked", a !== undefined);

    const notes = [];
    if (a !== undefined) notes.push(`you asked for ${a === 0 ? "erase" : a}`);
    if (marks.bad.has(k)) notes.push("the performer sees a conflict");
    if (marks.unasked.has(k)) notes.push("changed without being asked");
    cell.title = notes.join("; ");
    cell.setAttribute("aria-label", `row ${r + 1} column ${c + 1}, ${label}${notes.length ? ", " + notes.join(", ") : ""}`);
    cell.disabled = false;
  }

  const rows = board.length;
  const cols = board.map((row) => (Array.isArray(row) ? row.length : 0));
  const regular = rows === 9 && cols.every((n) => n === 9);
  els.shapeNote.hidden = regular || !state;
  els.shapeNote.textContent = regular || !state ? "" : `The performer returned a board of ${rows} rows (${cols.join(", ")} cells). Only a 9×9 window is shown.`;

  els.boardStatus.textContent = writing ? "being written…"
    : state ? `${state.status} · ${state.moves} ${state.moves === 1 ? "move" : "moves"}` : "no board yet";
  const off = !isPlaying();
  for (const b of els.pad.querySelectorAll("button")) b.disabled = off;
  for (const b of els.actions.querySelectorAll("button")) b.disabled = off;
  els.command.disabled = off;
}

// What the last step did: the verdict in the performer's own words, the place on
// the board it returned.
const CELL = /r(\d+)c(\d+)/;
const toCell = (m) => [Number(m[1]) - 1, Number(m[2]) - 1];
const allCells = () => cells.map((cell) => key(cell.dataset.r, cell.dataset.c));
const sameBox = (r1, c1, r2, c2) => Math.floor(r1 / 3) === Math.floor(r2 / 3) && Math.floor(c1 / 3) === Math.floor(c2 / 3);

function unitCells(unit, r, c) {
  const out = [];
  for (let i = 0; i < 9; i++) {
    if (unit === "row") out.push(key(r, i));
    else if (unit === "column") out.push(key(i, c));
    else out.push(key(r - (r % 3) + Math.floor(i / 3), c - (c % 3) + (i % 3)));
  }
  return out;
}

function markStep(before, next, target, message) {
  marks = emptyMarks();
  for (let r = 0; r < 9; r++) {
    for (let c = 0; c < 9; c++) {
      const changed = ["board", "puzzle"].some((k) => at(before?.[k], r, c) !== at(next?.[k], r, c));
      if (changed && (!target || target.r !== r || target.c !== c)) marks.unasked.add(key(r, c));
    }
  }

  const text = typeof message === "string" ? message : "";
  // The cell a placement is about, as the performer names it (the one you chose if it names none).
  const named = text.match(/ at r(\d+)c(\d+)/);
  const placed = named ? toCell(named) : target && target.v !== 0 ? [target.r, target.c] : null;
  let verdict = null;
  let m;
  if (/^Placed\b/.test(text) && /conflict/i.test(text)) {
    verdict = "bad";
    if (placed) {
      const [r, c] = placed;
      marks.bad.add(key(r, c));
      // Each cell it says this clashes with, and the unit it says they share
      // ("in its row"), or else whichever unit the two cells do share.
      const clause = text.slice(named ? named.index + named[0].length : 0);
      for (const m of clause.matchAll(/r(\d+)c(\d+)(?: in its (row|column|box))?/g)) {
        const [i, j] = toCell(m);
        if (i < 0 || i > 8 || j < 0 || j > 8) continue;
        marks.bad.add(key(i, j));
        const units = m[3] ? [m[3]] : [i === r && "row", j === c && "column", sameBox(i, j, r, c) && "box"].filter(Boolean);
        units.forEach((unit) => unitCells(unit, r, c).forEach((k) => marks.unit.add(k)));
      }
    }
  } else if (/^Placed\b/.test(text)) {
    verdict = "ok";
    if (placed) marks.ok.add(key(...placed));
  } else if ((m = text.match(/^Hint: r(\d+)c(\d+) =/))) {
    verdict = "ok";
    marks.ok.add(key(...toCell(m)));
  } else if (/^Solved|^No mistakes/.test(text)) {
    verdict = "ok";
    allCells().forEach((k) => marks.ok.add(k));
  } else if ((m = text.match(/^\d+ wrong: (.*)$/)) || (m = text.match(/^(r\d+c\d+) is wrong/))) {
    verdict = "bad";
    for (const cell of m[1].matchAll(new RegExp(CELL, "g"))) marks.bad.add(key(...toCell(cell)));
  } else if (/is a given/.test(text)) {
    verdict = "refused";
    if (target) marks.refused.add(key(target.r, target.c));
  }

  // Restart the animations even if the same cells lit up last time.
  for (const cell of cells) cell.classList.remove("conflict", "conflict-unit", "flash-ok", "flash-refused");
  void els.grid.offsetWidth;
  marks.flashUntil = performance.now() + 1800;
  setTimeout(drawGrid, 1900);
  return verdict;
}

// ---- the performer, live ---------------------------------------------------------

function onStart(pending) {
  const row = el("li", "pending");
  row.append(signatureNode(pending.name, pending.inputs), el("span", "meta", "…"));
  const boards = boardsNode({ name: pending.name, inputs: pending.inputs });
  if (boards) row.append(boards);
  els.log.prepend(row);
  pending.row = row;

  const entry = { started: performance.now(), thinking: "", text: "", fallback: null, dirty: false };
  entry.el = el("article", `call call-${pending.name}`);
  const head = el("header", "call-head");
  head.append(el("b", "", pending.name), el("span", "gloss", gloss(pending)), el("span", "t", "0.0s"));
  entry.thinkingEl = el("p", "thinking");
  entry.thinkingEl.hidden = true;
  entry.answerEl = el("pre", "answer");
  entry.answerEl.hidden = true;
  entry.noteEl = el("p", "call-note");
  entry.noteEl.hidden = true;
  entry.el.append(head, entry.thinkingEl, entry.answerEl, entry.noteEl);
  els.live.prepend(entry.el);
  live.set(pending, entry);
  tick();
}

function onProgress(pending, { type, data }) {
  const entry = live.get(pending);
  if (!entry) return;
  if (type === "thinking") entry.thinking += data.text;
  else if (type === "text") entry.text += data.text;
  else if (type === "fallback") {
    entry.fallback = data.model;
    entry.text = ""; // the answer starts over on the stand-in
  }
  entry.dirty = true;
  scheduleFrame();
}

let frameQueued = false;
function scheduleFrame() {
  if (frameQueued) return;
  frameQueued = true;
  requestAnimationFrame(() => {
    frameQueued = false;
    let redrawBoard = false;
    for (const [pending, entry] of live) {
      if (!entry.dirty) continue;
      entry.dirty = false;
      if (entry.thinking) {
        entry.thinkingEl.hidden = false;
        entry.thinkingEl.textContent = tail(entry.thinking.trim(), 420);
      }
      if (entry.text) {
        entry.answerEl.hidden = false;
        entry.answerEl.textContent = tail(entry.text, 260);
      }
      if (entry.fallback !== null) {
        entry.noteEl.hidden = false;
        entry.noteEl.textContent = `A safety classifier stopped the performer; ${entry.fallback ?? "a stand-in"} took over.`;
      }
      const result = parsePartial(entry.text)?.result;
      if (pending.name === "new_game" && result && typeof result === "object") {
        const board = Array.isArray(result.board) && result.board.length ? result.board : result.puzzle;
        if (Array.isArray(board)) {
          draft = { pending, board, base: null };
          redrawBoard = true;
        }
      } else if (pending.name === "step" && Array.isArray(result?.state?.board)) {
        draft = { pending, board: result.state.board, base: state };
        redrawBoard = true;
      }
    }
    if (redrawBoard) drawGrid();
  });
}

function onCall(record) {
  const entry = live.get(record.pending);
  live.delete(record.pending);
  if (entry) {
    entry.el.classList.add("leaving");
    setTimeout(() => entry.el.remove(), 260);
  }
  if (draft?.pending === record.pending) {
    draft = null;
    drawGrid();
  }
  logRecord(record, entry?.thinking ?? "");
  tick();
}

function signatureNode(name, inputs) {
  const sig = el("span", "sig");
  sig.append(el("b", "", name), "(");
  Object.entries(inputs).forEach(([k, v], i) => {
    if (i) sig.append(", ");
    // A whole game state is drawn as a board below; the command is said in words.
    if (isState(v)) sig.append(el("span", "arg-name", k));
    else if (name === "step" && k === "command") sig.append(el("span", "act", describe(v)));
    else sig.append(`${k}=${short(v, 36)}`);
  });
  sig.append(")");
  return sig;
}

function logRecord(record, thinking) {
  const row = record.pending.row ?? el("li");
  row.className = record.error ? "failed" : record.agrees === false ? "wrong" : "";
  row.replaceChildren();
  const where = record.error ? "failed" : record.cached === "memo" ? "remembered"
    : record.cached ? "remembered by the gallery" : seconds(record.seconds * 1000);
  const meta = el("span", "meta", where);
  if (record.agrees === true || record.agrees === false) {
    const mark = el("span", record.agrees ? "verdict-yes" : "verdict-no", record.agrees ? "✓" : "✗");
    mark.title = record.faults ? "judged by its rules" : "compared with arithmetic";
    meta.append(" ", mark);
  }
  row.append(signatureNode(record.name, record.inputs), meta);
  const boards = record.error ? null : boardsNode(record);
  if (boards) {
    row.append(boards);
    // The exact text stays on the wall, folded: the boards are a reading of it.
    const raw = el("details", "raw");
    raw.append(el("summary", "", "as written"), el("span", "ret", `→ ${JSON.stringify(record.wire)}`));
    if (record.agrees === false && !record.faults) raw.append(el("span", "ref", `arithmetic says ${JSON.stringify(refWire(record))}`));
    row.append(raw);
  } else {
    row.append(el("span", "ret", record.error ? `‹${record.error}›` : `→ ${short(record.wire, 160)}`));
    if (record.agrees === false) row.append(el("span", "ref", `arithmetic says ${short(record.reference, 160)}`));
  }
  if (thinking.trim()) {
    const details = el("details", "thought");
    details.append(el("summary", "", "thinking"), el("p", "", thinking.trim()));
    row.append(details);
  }
  if (!row.isConnected) els.log.prepend(row);
  updateCatalogue();
}

// ---- the wall's small boards ----------------------------------------------------------
// A call that carries a game state is drawn as boards, not as JSON: the state it was
// given, with the move it was asked to perform marked on it, and the state it returned,
// with every cell it changed marked, and every cell where arithmetic would have written
// something else shown in red, arithmetic's digit in the corner.

const isState = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Array.isArray(v.board);
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function refWire(record) {
  if (record.reference === undefined || typeof record.reference === "string") return record.reference;
  try {
    return SHAPES[FUNCTIONS[record.name].returns].encode(record.reference);
  } catch {
    return record.reference;
  }
}

// The game state a call returned (or arithmetic would have), and the message with it.
function stateOut(name, wire) {
  if (name === "step") return { state: wire?.state, message: wire?.message };
  if (name === "new_game") return { state: wire, message: undefined };
  return null;
}

const nine = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const isDigit = (v) => Number.isInteger(v) && v >= 1 && v <= 9;
const isNine = (board) => Array.isArray(board) && board.length === 9 && board.every((row) => Array.isArray(row) && row.length === 9);

function cellsWhere(a, b, test = (x, y) => x !== y) {
  const out = [];
  for (const r of nine) for (const c of nine) if (test(at(a, r, c), at(b, r, c))) out.push([r, c]);
  return out;
}

// One small board. opts: { puzzle, target: {r, c, v}, changed: Set, wrong: Map(key -> arithmetic's value) }
function miniBoard(board, opts = {}) {
  const grid = el("div", "mini");
  grid.setAttribute("aria-hidden", "true");
  const puzzle = opts.puzzle;
  for (const r of nine) {
    for (const c of nine) {
      const k = key(r, c);
      const v = at(board, r, c);
      const cell = el("span", "mc");
      if (c % 3 === 2 && c < 8) cell.classList.add("bx");
      if (r % 3 === 2 && r < 8) cell.classList.add("by");
      if (v === 0) cell.textContent = "";
      else if (isDigit(v)) cell.textContent = String(v);
      else cell.textContent = "?";
      if (v !== 0 && !isDigit(v)) cell.classList.add("odd");
      else if (v !== 0 && isDigit(at(puzzle, r, c)) && at(puzzle, r, c) !== 0) cell.classList.add("given");
      else if (v !== 0) cell.classList.add("entry");
      if (opts.changed?.has(k)) cell.classList.add("changed");
      if (opts.target && opts.target.r === r && opts.target.c === c) {
        cell.classList.add("target");
        if (opts.target.v !== undefined) {
          // the digit asked for: in the empty cell, or small in the corner of a filled one
          cell.append(el("i", v === 0 ? "ask" : "ask small", opts.target.v === 0 ? "×" : isDigit(opts.target.v) ? String(opts.target.v) : "?"));
        }
      }
      if (opts.wrong?.has(k)) {
        cell.classList.add("wrong");
        const ref = opts.wrong.get(k);
        if (ref !== undefined) cell.append(el("i", "ref-digit", ref === 0 ? "·" : isDigit(ref) ? String(ref) : "?"));
      }
      grid.append(cell);
    }
  }
  return grid;
}

function figure(caption, board, opts) {
  const fig = el("figure", "board-fig");
  fig.append(miniBoard(board, opts), el("figcaption", "", caption));
  if (!isNine(board)) fig.append(el("span", "shape-warn", "not a 9×9 board"));
  return fig;
}

// record: { name, inputs, wire?, agrees?, reference? }. Returns null for calls without a board.
function boardsNode(record) {
  const { name, inputs } = record;
  const before = isState(inputs?.state) ? inputs.state : null;
  if (name !== "step" && name !== "new_game") return null;
  if (name === "step" && !before) return null;
  if (!before && !("wire" in record)) return null; // nothing to draw until new_game answers
  const wrap = el("div", "boards");
  const strip = el("div", "strip");
  wrap.append(strip);

  let target = null;
  const cmd = inputs.command;
  if (name === "step" && cmd && Number.isInteger(cmd.row) && Number.isInteger(cmd.col) &&
      (cmd.kind === "place" || cmd.kind === "erase")) {
    target = { r: cmd.row, c: cmd.col, v: cmd.kind === "erase" ? 0 : cmd.value };
  }
  if (before) {
    strip.append(figure("as given", before.board, { puzzle: before.puzzle, target }));
  }
  if (!("wire" in record)) {
    if (before) strip.append(el("span", "arrow pending-arrow", "→"));
    return wrap;
  }

  const out = stateOut(name, record.wire);
  if (!isState(out?.state)) {
    wrap.append(el("p", "says odd", "returned no board"));
    return wrap;
  }
  const after = out.state;
  // Judged calls were graded by their rules (judge.js), the rest against arithmetic.
  const judged = Array.isArray(record.faults);
  const ref = record.agrees === false && !judged ? stateOut(name, refWire(record)) : null;
  const refState = isState(ref?.state) ? ref.state : null;

  const changed = new Set(before ? cellsWhere(before.board, after.board).map(([r, c]) => key(r, c)) : []);
  const wrong = new Map();
  if (refState) for (const [r, c] of cellsWhere(after.board, refState.board)) wrong.set(key(r, c), at(refState.board, r, c));
  // A rule broken by the puzzle shows on the board; one broken by the hidden
  // solution gets the solution drawn beside it.
  const faultCells = (board) => {
    const m = new Map();
    for (const f of judged ? record.faults : []) {
      if (f.board !== board) continue;
      for (const [r, c] of f.cells ?? []) if (!m.has(key(r, c))) m.set(key(r, c), undefined);
      for (const [r, c, v] of f.right ?? []) m.set(key(r, c), v);
    }
    return m;
  };
  if (judged) for (const [k, v] of [...faultCells("board"), ...faultCells("puzzle")]) wrong.set(k, v);
  const solutionWrong = faultCells("solution");

  if (before) strip.append(el("span", "arrow", "→"));
  strip.append(figure(name === "new_game" ? "as returned (the puzzle)" : "as returned", after.board, {
    puzzle: before?.puzzle ?? after.puzzle, changed, wrong, target: target && { r: target.r, c: target.c },
  }));
  if (judged && solutionWrong.size && Array.isArray(after.solution)) {
    strip.append(figure("its hidden solution", after.solution, { wrong: solutionWrong }));
  }

  // What it said, and, where they part, what arithmetic would have said.
  const notes = el("div", "says");
  if (typeof out.message === "string") notes.append(el("p", "msg", `“${out.message}”`));
  if (judged) {
    for (const f of record.faults) notes.append(el("p", "differs", f.text));
    if (!record.faults.length) notes.append(el("p", "key", "keeps every rule its description states"));
    notes.append(el("p", "key", "judged by the rules, not against arithmetic’s own dice"));
  } else if (record.agrees === false) {
    if (!refState) {
      notes.append(el("p", "differs", `arithmetic says ${short(record.reference, 120)}`));
    } else {
      if (ref.message !== undefined && ref.message !== out.message) {
        notes.append(el("p", "differs", `arithmetic: “${ref.message}”`));
      }
      const parts = [];
      if (wrong.size) parts.push(`${wrong.size} cell${wrong.size > 1 ? "s" : ""} of the board`);
      const puzzleOff = cellsWhere(after.puzzle, refState.puzzle).length;
      if (puzzleOff) parts.push(`${puzzleOff} given${puzzleOff > 1 ? "s" : ""}`);
      const solutionOff = cellsWhere(after.solution, refState.solution).length;
      if (solutionOff) parts.push(`${solutionOff} cell${solutionOff > 1 ? "s" : ""} of the hidden solution`);
      if (!sameValue(after.moves, refState.moves)) parts.push(`moves ${short(after.moves, 12)}, not ${refState.moves}`);
      if (!sameValue(after.status, refState.status)) parts.push(`status ${short(after.status, 20)}, not "${refState.status}"`);
      if (parts.length) notes.append(el("p", "differs", `differs from arithmetic in ${parts.join(" · ")}`));
      else if (ref.message === out.message) {
        // Same cells, fields and words: the difference is in the writing itself
        // (key order, rows past the ninth…), which "as written" shows.
        notes.append(el("p", "differs", "differs from arithmetic only in how it is written"));
      }
    }
  }
  if (changed.size) notes.append(el("p", "key", `${changed.size} cell${changed.size > 1 ? "s" : ""} changed`));
  else if (before) notes.append(el("p", "key", "board unchanged"));
  strip.append(notes);
  return wrap;
}

function updateCatalogue() {
  const t = session?.transcript ?? [];
  const consulted = t.filter((r) => !r.cached && !r.error);
  const audited = t.filter((r) => r.agrees === true || r.agrees === false);
  const agreed = audited.filter((r) => r.agrees).length;
  const total = consulted.reduce((s, r) => s + r.seconds, 0);
  els.catalogue.textContent =
    `${t.length} function calls · the performer was consulted ${consulted.length} times, ` +
    `${total.toFixed(1)}s of deliberation` +
    (audited.length ? ` · agreement with arithmetic (or, for invented puzzles, with the rules): ${agreed}/${audited.length}` : "");
}

// The clocks: every live call's own timer, the stage's, and the phone ticker.
function tick() {
  const now = performance.now();
  let earliest = null;
  for (const [, entry] of live) {
    entry.el.querySelector(".t").textContent = seconds(now - entry.started);
    earliest = earliest === null ? entry.started : Math.min(earliest, entry.started);
  }
  const busy = live.size > 0;
  els.clock.textContent = busy ? `thinking · ${seconds(now - earliest)}` : "idle";
  els.clock.classList.toggle("busy", busy);
  els.idleNote.hidden = busy || queue.length > 0;
  const first = [...live.keys()].at(-1);
  els.ticker.hidden = !busy;
  if (first) els.ticker.textContent = `${first.name} — ${gloss(first)} · ${seconds(now - live.get(first).started)}`;
}
setInterval(() => { if (live.size) tick(); }, 100);

// ---- the game loop -------------------------------------------------------------------

async function attempt(token, thunk, fallback) {
  try {
    return await thunk();
  } catch (e) {
    if (isCurrent(token)) els.message.textContent = `[the function failed: ${e.message}]`;
    return fallback;
  }
}

function drawQueue() {
  els.queue.replaceChildren();
  queue.forEach((item, i) => {
    const li = el("li", i === 0 && pumping ? "now" : "");
    li.append(el("code", "", item.line || "(empty)"), el("span", "phase", i === 0 && pumping ? item.phase : "waiting its turn"));
    els.queue.append(li);
  });
  els.queue.hidden = queue.length === 0;
  tick();
}

function enqueue(line, target = null) {
  if (!session || !isPlaying()) return;
  if (queue.length >= MAX_QUEUE) {
    els.message.textContent = "The performer is behind. Let it catch up before asking for more.";
    return;
  }
  const token = session.token;
  // Reading a line depends on nothing but the line, so it can start right away.
  const item = { line, target, phase: "being read", parse: attempt(token, () => session.core.parse_command(line), null) };
  queue.push(item);
  drawQueue();
  drawGrid();
  pump();
}

async function pump() {
  if (pumping || !session) return;
  pumping = true;
  const token = session.token;
  const core = session.core;
  try {
    while (queue.length && isCurrent(token)) {
      const item = queue[0];
      item.phase = "being read";
      drawQueue();
      const command = await item.parse;
      if (!isCurrent(token)) return;
      if (command !== null) {
        item.phase = `being decided: ${describe(command)}`;
        drawQueue();
        const before = state;
        const [next, message] = await attempt(token, () => core.step(before, command), [before, null]);
        if (!isCurrent(token)) return;
        state = next;
        last = { line: item.line, target: item.target };
        const verdict = markStep(before, next, item.target, message);
        showMessage(message, verdict);
      }
      queue.shift();
      drawQueue();
      drawGrid();
    }
  } finally {
    if (isCurrent(token)) {
      pumping = false;
      drawQueue();
    }
  }
}

function showMessage(message, verdict = null) {
  if (message !== null) els.message.textContent = message;
  els.message.dataset.verdict = verdict ?? "";
  els.again.hidden = !last || !isPlaying();
}

// Seeds wrap into [0, SEED_RANGE) so every seed is one the server accepts.
function currentSeed() {
  const n = Number.parseInt(els.seed.value, 10) || 0;
  const seed = ((n % SEED_RANGE) + SEED_RANGE) % SEED_RANGE;
  els.seed.value = String(seed);
  return seed;
}

function makeOracle() {
  const seed = currentSeed();
  switch (els.oracle.value) {
    case "drunk": return drunkOracle(0.15, seed);
    case "reference": return referenceOracle();
    default: return claudeOracle();
  }
}

async function newGame() {
  const token = {};
  const only = (fn) => (...args) => (isCurrent(token) ? fn(...args) : undefined);
  session = {
    token,
    ...makeCore({
      oracle: makeOracle(), audit: els.audit.checked, memoize: (name) => REMEMBERED.has(name),
      onStart: only(onStart), onProgress: only(onProgress), onCall: only(onCall),
    }),
  };
  state = null;
  selected = null;
  queue = [];
  pumping = false;
  draft = null;
  marks = emptyMarks();
  last = null;
  live.clear();
  els.live.replaceChildren();
  els.log.replaceChildren();
  els.message.textContent = "";
  els.message.dataset.verdict = "";
  els.again.hidden = true;
  els.help.textContent = "";
  updateCatalogue();
  drawQueue();
  drawGrid();

  const seed = currentSeed();
  const difficulty = els.difficulty.value;
  attempt(token, () => session.core.help_text(), "").then((help) => { if (isCurrent(token)) els.help.textContent = help; });
  const opening = await attempt(token, () => session.core.new_game(seed, difficulty), null);
  if (!isCurrent(token)) return;
  if (opening === null) {
    els.message.textContent += " Press “New game” to ask again.";
    return;
  }
  state = opening;
  drawGrid();
}

// ---- input ----------------------------------------------------------------------------

els.grid.addEventListener("click", (e) => {
  const cell = e.target.closest(".cell");
  if (!cell || !isPlaying()) return;
  selected = [Number(cell.dataset.r), Number(cell.dataset.c)];
  drawGrid();
});

function playDigit(v) {
  if (!selected) {
    els.message.textContent = "Pick a cell first.";
    return;
  }
  const [r, c] = selected;
  enqueue(v === 0 ? `e ${r + 1} ${c + 1}` : `${r + 1} ${c + 1} ${v}`, { r, c, v });
}

els.pad.addEventListener("click", (e) => {
  const button = e.target.closest("button[data-v]");
  if (button) playDigit(Number(button.dataset.v));
});

els.actions.addEventListener("click", (e) => {
  const button = e.target.closest("button[data-cmd]");
  if (button) enqueue(button.dataset.cmd);
});

els.consoleForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const line = els.command.value.slice(0, 150);
  els.command.value = "";
  enqueue(line);
});

els.again.addEventListener("click", () => {
  if (last) enqueue(last.line, last.target);
});

document.addEventListener("keydown", (e) => {
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.metaKey || e.ctrlKey || e.altKey) return;
  if (!selected || !isPlaying()) return;
  const moves = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
  if (moves[e.key]) {
    e.preventDefault();
    selected = [(selected[0] + moves[e.key][0] + 9) % 9, (selected[1] + moves[e.key][1] + 9) % 9];
    cells[selected[0] * 9 + selected[1]].focus();
    drawGrid();
  } else if (/^[1-9]$/.test(e.key)) {
    playDigit(Number(e.key));
  } else if (e.key === "Backspace" || e.key === "Delete" || e.key === "0") {
    playDigit(0);
  }
});

els.settings.addEventListener("submit", (e) => {
  e.preventDefault();
  newGame();
});
els.audit.addEventListener("change", () => {
  if (session) els.message.textContent = "Grading applies from the next game.";
});

drawGrid();
newGame();
