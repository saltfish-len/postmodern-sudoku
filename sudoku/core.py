"""sudoku.core -- a purely functional Sudoku kernel.

House rules
-----------
* All data is immutable: boards are tuples of tuples, records are NamedTuples.
* Every public function is pure: same inputs -> same output, no side effects.
* Randomness only enters as an explicit ``seed`` argument.
* Rows / columns are 0-indexed internally; the UI speaks 1-indexed.

The public functions of this module are the "score" that ``llm_sudoku.core``
performs: it has exactly the same functions with exactly the same signatures,
but every body is replaced by a request to a language model.
"""

from __future__ import annotations

import random
from functools import reduce
from typing import NamedTuple, Optional

SIZE = 9
BOX = 3
DIGITS: tuple[int, ...] = tuple(range(1, SIZE + 1))
EMPTY = 0

Row = tuple[int, ...]
Board = tuple[Row, ...]
Cell = tuple[int, int]

DIFFICULTY_CLUES = {"easy": 40, "medium": 32, "hard": 26}


class GameState(NamedTuple):
    puzzle: Board    # the givens (0 = blank); never changes during a game
    board: Board     # the player's current board (givens + entries)
    solution: Board  # the unique solution of ``puzzle``
    moves: int       # number of accepted moves so far
    status: str      # "playing" | "won" | "gave_up" | "quit"


class Command(NamedTuple):
    kind: str        # place | erase | hint | check | solve | help | quit | invalid
    row: int = -1    # 0-indexed, -1 when unused
    col: int = -1    # 0-indexed, -1 when unused
    value: int = 0   # 1..9 for "place", 0 otherwise
    note: str = ""   # explanation for "invalid"


# --------------------------------------------------------------------------
# Board geometry
# --------------------------------------------------------------------------

def empty_board() -> Board:
    """A 9x9 board filled with zeros."""
    return tuple(tuple(EMPTY for _ in range(SIZE)) for _ in range(SIZE))


def row_values(board: Board, r: int) -> Row:
    """The 9 values of row ``r`` (left to right)."""
    return board[r]


def col_values(board: Board, c: int) -> Row:
    """The 9 values of column ``c`` (top to bottom)."""
    return tuple(board[r][c] for r in range(SIZE))


def box_values(board: Board, r: int, c: int) -> Row:
    """The 9 values of the 3x3 box containing (r, c), row-major order."""
    r0, c0 = BOX * (r // BOX), BOX * (c // BOX)
    return tuple(board[i][j] for i in range(r0, r0 + BOX) for j in range(c0, c0 + BOX))


def peers(r: int, c: int) -> tuple[Cell, ...]:
    """All 20 cells sharing a row, column or box with (r, c), sorted, excluding (r, c)."""
    r0, c0 = BOX * (r // BOX), BOX * (c // BOX)
    same_row = {(r, j) for j in range(SIZE)}
    same_col = {(i, c) for i in range(SIZE)}
    same_box = {(i, j) for i in range(r0, r0 + BOX) for j in range(c0, c0 + BOX)}
    return tuple(sorted((same_row | same_col | same_box) - {(r, c)}))


def place(board: Board, r: int, c: int, v: int) -> Board:
    """A new board equal to ``board`` except that cell (r, c) holds ``v`` (0 erases)."""
    return tuple(
        tuple(v if (i, j) == (r, c) else x for j, x in enumerate(row))
        for i, row in enumerate(board)
    )


def empty_cells(board: Board) -> tuple[Cell, ...]:
    """Coordinates of every 0 cell, in row-major order."""
    return tuple((r, c) for r in range(SIZE) for c in range(SIZE) if board[r][c] == EMPTY)


def filled_count(board: Board) -> int:
    """How many cells are non-zero."""
    return SIZE * SIZE - len(empty_cells(board))


# --------------------------------------------------------------------------
# Rules
# --------------------------------------------------------------------------

def candidates(board: Board, r: int, c: int) -> tuple[int, ...]:
    """Digits (ascending) that could go in empty cell (r, c) without repeating a peer.

    A cell that is already filled has no candidates.
    """
    if board[r][c] != EMPTY:
        return ()
    taken = {board[i][j] for i, j in peers(r, c)}
    return tuple(v for v in DIGITS if v not in taken)


def is_valid_move(board: Board, r: int, c: int, v: int) -> bool:
    """True iff ``v`` is a digit 1..9 that no peer of (r, c) already holds.

    The current content of (r, c) itself is ignored.
    """
    return v in DIGITS and all(board[i][j] != v for i, j in peers(r, c))


def _clashes(board: Board, r: int, c: int, v: int) -> tuple[str, ...]:
    """The peers of (r, c) that already hold ``v``, each named with where it meets
    (r, c): its row (left to right), then its column (top to bottom), then the
    rest of its box (row-major). E.g. ("r2c7 in its row",)."""
    found = [f"{cell_name(r, j)} in its row" for j in range(9) if j != c and board[r][j] == v]
    found += [f"{cell_name(i, c)} in its column" for i in range(9) if i != r and board[i][c] == v]
    br, bc = r - r % 3, c - c % 3
    found += [f"{cell_name(i, j)} in its box" for i in range(br, br + 3) for j in range(bc, bc + 3)
              if i != r and j != c and board[i][j] == v]
    return tuple(found)


def conflicts(board: Board) -> tuple[Cell, ...]:
    """Sorted cells whose non-zero value is repeated by at least one peer."""
    return tuple(
        (r, c)
        for r in range(SIZE)
        for c in range(SIZE)
        if board[r][c] != EMPTY and any(board[i][j] == board[r][c] for i, j in peers(r, c))
    )


def is_complete(board: Board) -> bool:
    """True iff no cell is 0."""
    return not empty_cells(board)


def is_solved(board: Board) -> bool:
    """True iff the board is full and has no conflicts."""
    return is_complete(board) and not conflicts(board)


# --------------------------------------------------------------------------
# Search
# --------------------------------------------------------------------------

def most_constrained(board: Board) -> Optional[Cell]:
    """The empty cell with the fewest candidates (first in row-major order on ties), or None if full."""
    cells = empty_cells(board)
    return min(cells, key=lambda rc: len(candidates(board, *rc))) if cells else None


def solve(board: Board) -> Optional[Board]:
    """A completed, conflict-free board extending ``board``, or None if impossible.

    Depth-first search, always branching on the most constrained cell and
    trying candidates in ascending order (so the result is deterministic).
    """
    def search(b: Board) -> Optional[Board]:
        cell = most_constrained(b)
        if cell is None:
            return b
        r, c = cell
        attempts = (search(place(b, r, c, v)) for v in candidates(b, r, c))
        return next((s for s in attempts if s is not None), None)

    return None if conflicts(board) else search(board)


def count_solutions(board: Board, limit: int = 2) -> int:
    """Number of distinct solutions of ``board``, counting stops at ``limit``."""
    def go(b: Board, budget: int) -> int:
        cell = most_constrained(b)
        if cell is None:
            return 1
        r, c = cell
        return reduce(
            lambda acc, v: acc if acc >= budget else acc + go(place(b, r, c, v), budget - acc),
            candidates(b, r, c),
            0,
        )

    return 0 if conflicts(board) else min(go(board, limit), limit)


# --------------------------------------------------------------------------
# Generation (pure given a seed)
# --------------------------------------------------------------------------

def generate_solution(seed: int) -> Board:
    """A full valid board, derived deterministically from ``seed``.

    Start from the canonical pattern ``(3*(r%3) + r//3 + c) % 9`` and apply
    seeded symmetry-preserving shuffles: bands, rows within bands, stacks,
    columns within stacks, and a relabelling of the digits.
    """
    rng = random.Random(seed)

    def shuffled(xs) -> tuple[int, ...]:
        return tuple(rng.sample(list(xs), len(xs)))

    rows = tuple(b * BOX + r for b in shuffled(range(BOX)) for r in shuffled(range(BOX)))
    cols = tuple(s * BOX + c for s in shuffled(range(BOX)) for c in shuffled(range(BOX)))
    digits = shuffled(DIGITS)

    def pattern(r: int, c: int) -> int:
        return (BOX * (r % BOX) + r // BOX + c) % SIZE

    return tuple(tuple(digits[pattern(r, c)] for c in cols) for r in rows)


def dig_holes(solution: Board, seed: int, clues: int) -> Board:
    """Blank cells of ``solution`` in a seeded order while the puzzle keeps a unique solution.

    Stops removing once only ``clues`` givens remain (it may stop above that
    if no further cell can be removed without losing uniqueness).
    """
    order = random.Random(seed).sample([(r, c) for r in range(SIZE) for c in range(SIZE)], SIZE * SIZE)

    def try_remove(b: Board, cell: Cell) -> Board:
        if filled_count(b) <= clues:
            return b
        attempt = place(b, *cell, EMPTY)
        return attempt if count_solutions(attempt, 2) == 1 else b

    return reduce(try_remove, order, solution)


def new_game(seed: int, difficulty: str) -> GameState:
    """A fresh game: puzzle dug from a seeded solution; difficulty is easy|medium|hard."""
    solution = generate_solution(seed)
    puzzle = dig_holes(solution, seed + 1, DIFFICULTY_CLUES.get(difficulty, DIFFICULTY_CLUES["medium"]))
    return GameState(puzzle=puzzle, board=puzzle, solution=solution, moves=0, status="playing")


# --------------------------------------------------------------------------
# Game logic
# --------------------------------------------------------------------------

def parse_command(text: str) -> Command:
    """Turn a line typed by the player into a Command.

    Accepted forms (rows/cols typed 1-indexed, stored 0-indexed):
      ``r c v`` or ``rcv``          place v (1-9) at row r, column c; v = 0 erases
      ``e r c`` / ``erase r c``      erase a cell
      ``h`` / ``hint``               reveal one cell
      ``c`` / ``check``              count wrong entries
      ``s`` / ``solve``              give up and show the solution
      ``?`` / ``help``               show help
      ``q`` / ``quit``               leave
    Anything else is ``Command("invalid", note=...)``.
    """
    tokens = tuple(text.replace(",", " ").strip().lower().split())
    keywords = {
        "h": "hint", "hint": "hint", "c": "check", "check": "check",
        "s": "solve", "solve": "solve", "?": "help", "help": "help",
        "q": "quit", "quit": "quit", "exit": "quit",
    }

    def digits_of(ts: tuple[str, ...]) -> Optional[tuple[int, ...]]:
        joined = ts[0] if len(ts) == 1 else None
        parts = tuple(joined) if joined is not None else ts
        return tuple(int(p) for p in parts) if all(len(p) == 1 and p in "0123456789" for p in parts) else None

    if not tokens:
        return Command("invalid", note="empty input; type ? for help")
    if len(tokens) == 1 and tokens[0] in keywords:
        return Command(keywords[tokens[0]])
    if tokens[0] in ("e", "erase"):
        nums = digits_of(tokens[1:]) if len(tokens) > 1 else None
        if nums is None or len(nums) != 2 or not all(1 <= n <= SIZE for n in nums):
            return Command("invalid", note="erase needs a row and a column, e.g. 'e 5 3'")
        return Command("erase", row=nums[0] - 1, col=nums[1] - 1)
    nums = digits_of(tokens)
    if nums is None or len(nums) != 3:
        return Command("invalid", note=f"cannot understand {text.strip()!r}; type ? for help")
    r, c, v = nums
    if not (1 <= r <= SIZE and 1 <= c <= SIZE):
        return Command("invalid", note="rows and columns go from 1 to 9")
    if v == 0:
        return Command("erase", row=r - 1, col=c - 1)
    return Command("place", row=r - 1, col=c - 1, value=v)


def help_text() -> str:
    """The instructions shown to the player."""
    return "\n".join((
        "Commands:",
        "  r c v   place digit v at row r, column c (e.g. '5 3 7' or '537'); v=0 erases",
        "  e r c   erase the cell at row r, column c",
        "  hint    reveal one cell          check   count wrong entries",
        "  solve   give up, show solution   quit    leave",
        "  ?       this help",
    ))


def cell_name(r: int, c: int) -> str:
    """Human name of a 0-indexed cell, e.g. (4, 2) -> 'r5c3'."""
    return f"r{r + 1}c{c + 1}"


def wrong_cells(state: GameState) -> tuple[Cell, ...]:
    """Player-filled cells whose value differs from the solution, row-major."""
    return tuple(
        (r, c)
        for r in range(SIZE)
        for c in range(SIZE)
        if state.board[r][c] != EMPTY and state.board[r][c] != state.solution[r][c]
    )


def step(state: GameState, command: Command) -> tuple[GameState, str]:
    """Apply one Command to a GameState, returning (new state, message for the player)."""
    kind = command.kind
    if kind == "help":
        return state, help_text()
    if kind == "invalid":
        return state, command.note
    if state.status != "playing":
        return state, "The game is over."
    if kind == "quit":
        return state._replace(status="quit"), "Goodbye."
    if kind == "solve":
        return state._replace(board=state.solution, status="gave_up"), "Here is the solution."

    if kind in ("place", "erase"):
        r, c = command.row, command.col
        if state.puzzle[r][c] != EMPTY:
            return state, f"{cell_name(r, c)} is a given and cannot be changed."
        value = command.value if kind == "place" else EMPTY
        board = place(state.board, r, c, value)
        moved = state._replace(board=board, moves=state.moves + 1)
        if is_solved(board):
            return moved._replace(status="won"), f"Solved in {moved.moves} moves!"
        if kind == "erase":
            return moved, f"Erased {cell_name(r, c)}."
        named = _clashes(state.board, r, c, value)
        clash = (f" (conflicts with {', '.join(named)})" if named
                 else "" if is_valid_move(state.board, r, c, value) else " (not a digit from 1 to 9)")
        return moved, f"Placed {value} at {cell_name(r, c)}{clash}."

    if kind == "check":
        wrong = wrong_cells(state)
        return state, ("No mistakes so far." if not wrong
                       else f"{len(wrong)} wrong: " + ", ".join(cell_name(*rc) for rc in wrong))

    if kind == "hint":
        wrong = wrong_cells(state)
        if wrong:
            r, c = wrong[0]
            return state, f"{cell_name(r, c)} is wrong."
        cell = most_constrained(state.board)
        if cell is None:
            return state, "Nothing left to hint."
        r, c = cell
        v = state.solution[r][c]
        board = place(state.board, r, c, v)
        moved = state._replace(board=board, moves=state.moves + 1)
        if is_solved(board):
            return moved._replace(status="won"), f"Hint: {cell_name(r, c)} = {v}. Solved!"
        return moved, f"Hint: {cell_name(r, c)} = {v}."

    return state, f"Unknown command {kind!r}."


def render(state: GameState) -> str:
    """Draw the board as text: 1-indexed headers, '.' for blanks, box borders,
    then a status line and, if any, the list of conflicting cells."""
    rule = "   +-------+-------+-------+"
    header = "     " + "   ".join(" ".join(str(c + 1) for c in range(s, s + BOX)) for s in range(0, SIZE, BOX))

    def cell(v: int) -> str:
        return "." if v == EMPTY else str(v)

    def line(r: int) -> str:
        groups = (" ".join(cell(state.board[r][c]) for c in range(s, s + BOX)) for s in range(0, SIZE, BOX))
        return f" {r + 1} | " + " | ".join(groups) + " |"

    grid = tuple(
        text
        for r in range(SIZE)
        for text in ((rule, line(r)) if r % BOX == 0 else (line(r),))
    ) + (rule,)
    clashing = conflicts(state.board)
    footer = (f"moves: {state.moves}   blanks: {len(empty_cells(state.board))}   status: {state.status}",) + (
        ("conflicts: " + ", ".join(cell_name(*rc) for rc in clashing),) if clashing else ()
    )
    return "\n".join((header,) + grid + footer)
