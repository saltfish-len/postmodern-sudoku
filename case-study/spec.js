// spec.js — the score. Every function of the game, described in words, with
// the JSON shape its answer must take. Shared by the browser (to decode
// answers) and the server (which is the only place prompts are built, so the
// API endpoint can only ever be asked to *be* one of these functions).

const obj = (props) => ({
  type: "object",
  properties: props,
  required: Object.keys(props),
  additionalProperties: false,
});
const INT_S = { type: "integer" };
const INT_LIST_S = { type: "array", items: INT_S };
const BOARD_S = { type: "array", items: INT_LIST_S };
const STATUS_S = { type: "string", enum: ["playing", "won", "gave_up", "quit"] };
const KIND_S = { type: "string", enum: ["place", "erase", "hint", "check", "solve", "help", "quit", "invalid"] };
const STATE_S = obj({ puzzle: BOARD_S, board: BOARD_S, solution: BOARD_S, moves: INT_S, status: STATUS_S });
const COMMAND_S = obj({ kind: KIND_S, row: INT_S, col: INT_S, value: INT_S, note: { type: "string" } });

const id = (x) => x;

// A Shape: JSON schema of the wire value, a hint for the prompt, and
// decode (wire -> JS) / encode (JS -> wire) for the few non-trivial ones.
export const SHAPES = {
  INT: { schema: INT_S, hint: "an integer", decode: id, encode: id },
  BOOL: { schema: { type: "boolean" }, hint: "a boolean", decode: id, encode: id },
  STR: { schema: { type: "string" }, hint: "a string (newlines as \\n)", decode: id, encode: id },
  INTS: { schema: INT_LIST_S, hint: "a list of integers", decode: id, encode: id },
  BOARD: { schema: BOARD_S, hint: "a 9x9 board: a list of 9 rows, each a list of 9 integers, 0 = empty", decode: id, encode: id },
  CELLS: { schema: { type: "array", items: INT_LIST_S }, hint: "a list of [row, col] pairs (0-indexed)", decode: id, encode: id },
  OPTIONAL_CELL: {
    schema: obj({ found: { type: "boolean" }, cell: INT_LIST_S }),
    hint: 'an object {"found": bool, "cell": [row, col]}; found=false and cell=[] means None',
    decode: (x) => (x.found ? x.cell : null),
    encode: (v) => ({ found: v !== null, cell: v === null ? [] : v }),
  },
  OPTIONAL_BOARD: {
    schema: obj({ solvable: { type: "boolean" }, board: BOARD_S }),
    hint: 'an object {"solvable": bool, "board": 9x9 board}; solvable=false and board=[] means None',
    decode: (x) => (x.solvable ? x.board : null),
    encode: (v) => ({ solvable: v !== null, board: v === null ? [] : v }),
  },
  GAME_STATE: { schema: STATE_S, hint: "a GameState object {puzzle, board, solution, moves, status}", decode: id, encode: id },
  COMMAND: { schema: COMMAND_S, hint: "a Command object {kind, row, col, value, note}", decode: id, encode: id },
  STEP_RESULT: {
    schema: obj({ state: STATE_S, message: { type: "string" } }),
    hint: 'an object {"state": GameState, "message": string}',
    decode: (x) => [x.state, x.message],
    encode: ([state, message]) => ({ state, message }),
  },
};

// Input shapes, used by the server to reject anything that is not a plausible call.
export const INPUT_SCHEMAS = {
  INT: INT_S,
  STR: { type: "string" },
  BOARD: BOARD_S,
  GAME_STATE: STATE_S,
  COMMAND: COMMAND_S,
};

export const HELP = [
  "Commands:",
  "  r c v   place digit v at row r, column c (e.g. '5 3 7' or '537'); v=0 erases",
  "  e r c   erase the cell at row r, column c",
  "  hint    reveal one cell          check   count wrong entries",
  "  solve   give up, show solution   quit    leave",
  "  ?       this help",
].join("\n");

export const SYSTEM_PROMPT = `You are not a program that runs a function. You ARE the function.

Each message describes one pure function (desc), gives the arguments it was
called with (inputs, as JSON), and says what it returns. Work the answer out
yourself, carefully, and put only the return value in the "result" field.

Conventions: a Sudoku board is a list of 9 rows, each a list of 9 integers;
0 means an empty cell. Rows and columns are 0-indexed in data, but cells are
named 1-indexed in text meant for humans ("r5c3" is row index 4, column
index 2). Boxes are the nine 3x3 blocks.`;

// name -> { params: [[param, inputShape]], returns: shapeName, desc }
export const FUNCTIONS = {
  empty_board: { params: [], returns: "BOARD",
    desc: "return a 9x9 sudoku board in which every cell is 0" },
  row_values: { params: [["board", "BOARD"], ["r", "INT"]], returns: "INTS",
    desc: "return the 9 values of row r of the board, left to right" },
  col_values: { params: [["board", "BOARD"], ["c", "INT"]], returns: "INTS",
    desc: "return the 9 values of column c of the board, top to bottom" },
  box_values: { params: [["board", "BOARD"], ["r", "INT"], ["c", "INT"]], returns: "INTS",
    desc: "return the 9 values of the 3x3 box that contains cell (r, c), in row-major order" },
  peers: { params: [["r", "INT"], ["c", "INT"]], returns: "CELLS",
    desc: "return every cell that shares a row, a column or a 3x3 box with cell (r, c), excluding (r, c) itself; there are exactly 20; sort them by row, then column" },
  place: { params: [["board", "BOARD"], ["r", "INT"], ["c", "INT"], ["v", "INT"]], returns: "BOARD",
    desc: "return a copy of the board in which cell (r, c) holds v and every other cell is unchanged (v = 0 means erase)" },
  empty_cells: { params: [["board", "BOARD"]], returns: "CELLS",
    desc: "return the [row, col] of every cell whose value is 0, in row-major order" },
  filled_count: { params: [["board", "BOARD"]], returns: "INT",
    desc: "count the cells of the board whose value is not 0" },
  candidates: { params: [["board", "BOARD"], ["r", "INT"], ["c", "INT"]], returns: "INTS",
    desc: "if cell (r, c) is not 0, return []; otherwise return, in ascending order, the digits 1-9 that do not already appear in its row, its column or its 3x3 box" },
  is_valid_move: { params: [["board", "BOARD"], ["r", "INT"], ["c", "INT"], ["v", "INT"]], returns: "BOOL",
    desc: "return true iff v is a digit from 1 to 9 and no other cell in the same row, column or 3x3 box as (r, c) already holds v; ignore whatever (r, c) itself currently holds" },
  conflicts: { params: [["board", "BOARD"]], returns: "CELLS",
    desc: "return, sorted by row then column, every non-zero cell whose value also appears in another cell of the same row, column or 3x3 box" },
  is_complete: { params: [["board", "BOARD"]], returns: "BOOL",
    desc: "return true iff no cell of the board is 0" },
  is_solved: { params: [["board", "BOARD"]], returns: "BOOL",
    desc: "return true iff the board has no 0 cells and every row, every column and every 3x3 box contains each digit 1-9 exactly once" },
  most_constrained: { params: [["board", "BOARD"]], returns: "OPTIONAL_CELL",
    desc: "among the cells that are 0, find the one with the fewest legal digits (digits 1-9 not present in its row, column or box); break ties by taking the first in row-major order; if no cell is 0 there is no such cell" },
  solve: { params: [["board", "BOARD"]], returns: "OPTIONAL_BOARD",
    desc: "solve this sudoku: fill every 0 so that each row, column and 3x3 box holds 1-9 exactly once, never changing a non-zero cell; if the givens already conflict or no solution exists, it is not solvable; if several solutions exist, return the one found by depth-first search that always branches on the cell with the fewest legal digits and tries digits in ascending order" },
  count_solutions: { params: [["board", "BOARD"], ["limit", "INT"]], defaults: { limit: 2 }, returns: "INT",
    desc: "count how many different completed sudoku solutions this board has, but stop counting at limit (return at most limit); a board whose givens conflict has 0" },
  generate_solution: { params: [["seed", "INT"]], returns: "BOARD",
    desc: "using seed only as a source of inspiration, return a complete, valid sudoku solution (every row, column and 3x3 box holds 1-9 exactly once); different seeds should give different boards" },
  dig_holes: { params: [["solution", "BOARD"], ["seed", "INT"], ["clues", "INT"]], returns: "BOARD",
    desc: "starting from this complete sudoku solution, replace cells with 0 in an order inspired by seed, only removing a cell if the puzzle still has exactly one solution, and stop once only `clues` non-zero cells remain; return the resulting puzzle" },
  new_game: { params: [["seed", "INT"], ["difficulty", "STR"]], returns: "GAME_STATE",
    desc: "start a new sudoku game: invent a complete valid solution inspired by seed, then blank cells to make a puzzle with exactly one solution, keeping about 40 givens for easy, 32 for medium, 26 for hard. Return puzzle = the puzzle, board = the same puzzle, solution = the full solution, moves = 0, status = 'playing'" },
  parse_command: { params: [["text", "STR"]], returns: "COMMAND",
    desc: "parse a line typed by a sudoku player into a Command. First replace commas with spaces, strip surrounding whitespace and lowercase it; call the result s. Rows and columns are typed 1-9 but stored 0-8. Unused fields are row -1, col -1, value 0, note ''. Rules, in order: empty s -> invalid, note 'empty input; type ? for help'; s is exactly one of h/hint -> 'hint', c/check -> 'check', s/solve -> 'solve', ?/help -> 'help', q/quit/exit -> 'quit'; s starts with the word 'e' or 'erase' followed by two single ASCII digits (as '5 3' or '53') both 1-9 -> 'erase' at those row and column, otherwise invalid with note \"erase needs a row and a column, e.g. 'e 5 3'\"; s is three single ASCII digits r c v (as 'r c v' or 'rcv'): if r or c is not 1-9 -> invalid, note 'rows and columns go from 1 to 9'; if v is 0 -> 'erase'; else 'place' with row, col, value; anything else -> invalid with note \"cannot understand '<the original text stripped of surrounding whitespace>'; type ? for help\"" },
  help_text: { params: [], returns: "STR",
    desc: "return the help text of this terminal sudoku game, which is exactly the following JSON string: " + JSON.stringify(HELP) },
  cell_name: { params: [["r", "INT"], ["c", "INT"]], returns: "STR",
    desc: "name the 0-indexed cell (r, c) for humans as 'r<row+1>c<col+1>', e.g. (4, 2) -> 'r5c3'" },
  wrong_cells: { params: [["state", "GAME_STATE"]], returns: "CELLS",
    desc: "return, in row-major order, every cell where state.board is non-zero and differs from state.solution" },
  step: { params: [["state", "GAME_STATE"], ["command", "COMMAND"]], returns: "STEP_RESULT",
    desc: "advance a sudoku game by one command and return the new state and a one-line message. Rules, in order: "
      + "'help' -> state unchanged, message = exactly the JSON string " + JSON.stringify(HELP) + "; "
      + "'invalid' -> state unchanged, message = command.note; "
      + "if status is not 'playing' -> unchanged, 'The game is over.'; "
      + "'quit' -> status 'quit', 'Goodbye.'; "
      + "'solve' -> board = solution, status 'gave_up', 'Here is the solution.'; "
      + "'place'/'erase' at (row, col): if puzzle has a non-zero given there -> unchanged, 'r?c? is a given and cannot be changed.'; otherwise write value (0 for erase) into board, moves + 1; if the board is now full and correct -> status 'won', 'Solved in N moves!'; else for erase 'Erased r?c?.', for place 'Placed v at r?c?.', and if v already appears in other cells of that cell's row, column or box, put ' (conflicts with r?c? in its row, r?c? in its column, r?c? in its box)' before the period, naming every such cell: first those in its row (left to right), then its column (top to bottom), then the rest of its box (row by row); if v is not a digit from 1 to 9 put ' (not a digit from 1 to 9)' there instead; "
      + "'check' -> unchanged, 'No mistakes so far.' or 'K wrong: r?c?, ...' listing filled cells that differ from solution; "
      + "'hint' -> if some filled cell is wrong, unchanged and 'r?c? is wrong.' for the first one; otherwise fill the empty cell with the fewest legal digits (first in row-major order on ties) from solution, moves + 1, 'Hint: r?c? = v.' (status 'won' and append ' Solved!' if that completes the board). "
      + "Cells are named 1-indexed like r5c3" },
  render: { params: [["state", "GAME_STATE"]], returns: "STR",
    desc: "draw state.board as monospace text, exactly in this layout: a header line '     1 2 3   4 5 6   7 8 9'; a rule '   +-------+-------+-------+' before rows 1, 4, 7 and after row 9; each row as ' <n> | a b c | d e f | g h i |' with '.' for 0; then the line 'moves: <moves>   blanks: <number of 0 cells>   status: <status>'; then, only if some non-zero cells repeat a value in their row, column or box, 'conflicts: ' followed by those cells as r?c? (1-indexed), sorted by row then column, separated by ', '" },
};

export function buildPrompt(name, inputs) {
  const f = FUNCTIONS[name];
  return `desc: ${f.desc}; inputs: ${JSON.stringify(inputs)}; returns: ${SHAPES[f.returns].hint};`;
}

export const wrapSchema = (schema) => obj({ result: schema });

// Bounds on anything that travels from the browser to the server. The server
// rejects inputs outside them; the browser refuses to keep an answer it could
// not send back (so a schema-valid but enormous state can never wedge a game).
export const BOUNDS = { maxInt: 1_000_000, maxItems: 16, maxString: 400, maxDepth: 4 };

export function fits(value, schema, bounds = BOUNDS, depth = 0) {
  if (depth > bounds.maxDepth) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  switch (schema.type) {
    case "integer": return Number.isInteger(value) && Math.abs(value) <= bounds.maxInt;
    case "boolean": return typeof value === "boolean";
    case "string": return typeof value === "string" && value.length <= bounds.maxString;
    case "array":
      return Array.isArray(value) && value.length <= bounds.maxItems &&
        value.every((v) => fits(v, schema.items, bounds, depth + 1));
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value) &&
        Object.keys(value).length === schema.required.length &&
        schema.required.every((k) => Object.hasOwn(value, k)) &&
        Object.entries(schema.properties).every(([k, s]) => fits(value[k], s, bounds, depth + 1));
    default: return false;
  }
}

// For answers the browser will send back later: the part that gets recycled.
export const RECYCLED = {
  BOARD: (wire) => [wire, BOARD_S],
  GAME_STATE: (wire) => [wire, STATE_S],
  COMMAND: (wire) => [wire, COMMAND_S],
  STEP_RESULT: (wire) => [wire.state, STATE_S],
  OPTIONAL_BOARD: (wire) => [wire.board, BOARD_S],
};

export const SEED_RANGE = 1_000_000;

// The only answers that are remembered, by the gallery (KV) and within a game (the
// browser): a seed's opening, so it is the same for every visitor. Every other
// function is asked afresh on every call. A pure function may roll dice inside;
// asking again is how a player gets past a hallucination.
export const REMEMBERED = new Set(["new_game"]);
