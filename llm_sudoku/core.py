"""llm_sudoku.core -- the same Sudoku, performed by a language model.

Every public function of ``sudoku.core`` appears here with the identical
name and signature. Each body has been replaced by a single
``llm.request(...)``: the specification that used to be *implemented* is now
only *described*, and the description is all the machine gets.

Note what this does to composition. In the pure kernel ``solve`` calls
``most_constrained``, which calls ``candidates``, which calls ``peers`` --
thousands of calls per search. Here ``solve`` is one prompt; the recursion
it used to contain is gone, folded into whatever the model does when it
reads "solve this". The call graph collapses to the functions the shell
touches directly, and each of them is a leaf.
"""

from __future__ import annotations

import json
from typing import Optional

from llm_sudoku import llm
from sudoku.core import (  # data definitions are kept; only behaviour is outsourced
    BOX, DIFFICULTY_CLUES, DIGITS, EMPTY, SIZE,
    Board, Cell, Command, GameState, Row,
)

__all__ = [
    "BOX", "DIFFICULTY_CLUES", "DIGITS", "EMPTY", "SIZE",
    "Board", "Cell", "Command", "GameState", "Row", "HELP",
    "empty_board", "row_values", "col_values", "box_values", "peers", "place",
    "empty_cells", "filled_count", "candidates", "is_valid_move", "conflicts",
    "is_complete", "is_solved", "most_constrained", "solve", "count_solutions",
    "generate_solution", "dig_holes", "new_game", "parse_command", "help_text",
    "cell_name", "wrong_cells", "step", "render",
]


# --------------------------------------------------------------------------
# Board geometry
# --------------------------------------------------------------------------

def empty_board() -> Board:
    return llm.request(
        "return a 9x9 sudoku board in which every cell is 0",
        inputs={}, returns=llm.BOARD, name="empty_board")


def row_values(board: Board, r: int) -> Row:
    return llm.request(
        "return the 9 values of row r of the board, left to right",
        inputs={"board": board, "r": r}, returns=llm.INTS, name="row_values")


def col_values(board: Board, c: int) -> Row:
    return llm.request(
        "return the 9 values of column c of the board, top to bottom",
        inputs={"board": board, "c": c}, returns=llm.INTS, name="col_values")


def box_values(board: Board, r: int, c: int) -> Row:
    return llm.request(
        "return the 9 values of the 3x3 box that contains cell (r, c), in row-major order",
        inputs={"board": board, "r": r, "c": c}, returns=llm.INTS, name="box_values")


def peers(r: int, c: int) -> tuple[Cell, ...]:
    return llm.request(
        "return every cell that shares a row, a column or a 3x3 box with cell (r, c), "
        "excluding (r, c) itself; there are exactly 20; sort them by row, then column",
        inputs={"r": r, "c": c}, returns=llm.CELLS, name="peers")


def place(board: Board, r: int, c: int, v: int) -> Board:
    return llm.request(
        "return a copy of the board in which cell (r, c) holds v and every other cell is unchanged "
        "(v = 0 means erase)",
        inputs={"board": board, "r": r, "c": c, "v": v}, returns=llm.BOARD, name="place")


def empty_cells(board: Board) -> tuple[Cell, ...]:
    return llm.request(
        "return the [row, col] of every cell whose value is 0, in row-major order",
        inputs={"board": board}, returns=llm.CELLS, name="empty_cells")


def filled_count(board: Board) -> int:
    return llm.request(
        "count the cells of the board whose value is not 0",
        inputs={"board": board}, returns=llm.INT, name="filled_count")


# --------------------------------------------------------------------------
# Rules
# --------------------------------------------------------------------------

def candidates(board: Board, r: int, c: int) -> tuple[int, ...]:
    return llm.request(
        "if cell (r, c) is not 0, return []; otherwise return, in ascending order, the digits 1-9 "
        "that do not already appear in its row, its column or its 3x3 box",
        inputs={"board": board, "r": r, "c": c}, returns=llm.INTS, name="candidates")


def is_valid_move(board: Board, r: int, c: int, v: int) -> bool:
    return llm.request(
        "return true iff v is a digit from 1 to 9 and no other cell in the same row, column or 3x3 box "
        "as (r, c) already holds v; ignore whatever (r, c) itself currently holds",
        inputs={"board": board, "r": r, "c": c, "v": v}, returns=llm.BOOL, name="is_valid_move")


def conflicts(board: Board) -> tuple[Cell, ...]:
    return llm.request(
        "return, sorted by row then column, every non-zero cell whose value also appears in another cell "
        "of the same row, column or 3x3 box",
        inputs={"board": board}, returns=llm.CELLS, name="conflicts")


def is_complete(board: Board) -> bool:
    return llm.request(
        "return true iff no cell of the board is 0",
        inputs={"board": board}, returns=llm.BOOL, name="is_complete")


def is_solved(board: Board) -> bool:
    return llm.request(
        "return true iff the board has no 0 cells and every row, every column and every 3x3 box "
        "contains each digit 1-9 exactly once",
        inputs={"board": board}, returns=llm.BOOL, name="is_solved")


# --------------------------------------------------------------------------
# Search
# --------------------------------------------------------------------------

def most_constrained(board: Board) -> Optional[Cell]:
    return llm.request(
        "among the cells that are 0, find the one with the fewest legal digits (digits 1-9 not present "
        "in its row, column or box); break ties by taking the first in row-major order; "
        "if no cell is 0 there is no such cell",
        inputs={"board": board}, returns=llm.OPTIONAL_CELL, name="most_constrained")


def solve(board: Board) -> Optional[Board]:
    return llm.request(
        "solve this sudoku: fill every 0 so that each row, column and 3x3 box holds 1-9 exactly once, "
        "never changing a non-zero cell; if the givens already conflict or no solution exists, "
        "it is not solvable; if several solutions exist, return the one found by depth-first search "
        "that always branches on the cell with the fewest legal digits and tries digits in ascending order",
        inputs={"board": board}, returns=llm.OPTIONAL_BOARD, name="solve")


def count_solutions(board: Board, limit: int = 2) -> int:
    return llm.request(
        "count how many different completed sudoku solutions this board has, "
        "but stop counting at limit (return at most limit); a board whose givens conflict has 0",
        inputs={"board": board, "limit": limit}, returns=llm.INT, name="count_solutions")


# --------------------------------------------------------------------------
# Generation
# --------------------------------------------------------------------------

def generate_solution(seed: int) -> Board:
    return llm.request(
        "using seed only as a source of inspiration, return a complete, valid sudoku solution "
        "(every row, column and 3x3 box holds 1-9 exactly once); different seeds should give different boards",
        inputs={"seed": seed}, returns=llm.BOARD, name="generate_solution")


def dig_holes(solution: Board, seed: int, clues: int) -> Board:
    return llm.request(
        "starting from this complete sudoku solution, replace cells with 0 in an order inspired by seed, "
        "only removing a cell if the puzzle still has exactly one solution, and stop once only `clues` "
        "non-zero cells remain; return the resulting puzzle",
        inputs={"solution": solution, "seed": seed, "clues": clues}, returns=llm.BOARD, name="dig_holes")


def new_game(seed: int, difficulty: str) -> GameState:
    return llm.request(
        "start a new sudoku game: invent a complete valid solution inspired by seed, then blank cells to make "
        "a puzzle with exactly one solution, keeping about 40 givens for easy, 32 for medium, 26 for hard. "
        "Return puzzle = the puzzle, board = the same puzzle, solution = the full solution, moves = 0, "
        "status = 'playing'",
        inputs={"seed": seed, "difficulty": difficulty}, returns=llm.GAME_STATE, name="new_game")


# --------------------------------------------------------------------------
# Game logic
# --------------------------------------------------------------------------

def parse_command(text: str) -> Command:
    return llm.request(
        "parse a line typed by a sudoku player into a Command. First replace commas with spaces, strip "
        "surrounding whitespace and lowercase it; call the result s. Rows and columns are typed 1-9 but stored "
        "0-8. Unused fields are row -1, col -1, value 0, note ''. Rules, in order: "
        "empty s -> invalid, note 'empty input; type ? for help'; "
        "s is exactly one of h/hint -> 'hint', c/check -> 'check', s/solve -> 'solve', ?/help -> 'help', "
        "q/quit/exit -> 'quit'; "
        "s starts with the word 'e' or 'erase' followed by two single ASCII digits (as '5 3' or '53') both 1-9 "
        "-> 'erase' at those row and column, otherwise invalid with note \"erase needs a row and a column, "
        "e.g. 'e 5 3'\"; "
        "s is three single ASCII digits r c v (as 'r c v' or 'rcv'): if r or c is not 1-9 -> invalid, note "
        "'rows and columns go from 1 to 9'; if v is 0 -> 'erase'; else 'place' with row, col, value; "
        "anything else -> invalid with note \"cannot understand '<the original text stripped of surrounding "
        "whitespace>'; type ? for help\"",
        inputs={"text": text}, returns=llm.COMMAND, name="parse_command")


HELP = "\n".join((  # quoted verbatim in the descs below; the spec has to carry its own text
    "Commands:",
    "  r c v   place digit v at row r, column c (e.g. '5 3 7' or '537'); v=0 erases",
    "  e r c   erase the cell at row r, column c",
    "  hint    reveal one cell          check   count wrong entries",
    "  solve   give up, show solution   quit    leave",
    "  ?       this help",
))


def help_text() -> str:
    return llm.request(
        "return the help text of this terminal sudoku game, which is exactly the following JSON string: "
        + json.dumps(HELP),
        inputs={}, returns=llm.STR, name="help_text")


def cell_name(r: int, c: int) -> str:
    return llm.request(
        "name the 0-indexed cell (r, c) for humans as 'r<row+1>c<col+1>', e.g. (4, 2) -> 'r5c3'",
        inputs={"r": r, "c": c}, returns=llm.STR, name="cell_name")


def wrong_cells(state: GameState) -> tuple[Cell, ...]:
    return llm.request(
        "return, in row-major order, every cell where state.board is non-zero and differs from state.solution",
        inputs={"state": state}, returns=llm.CELLS, name="wrong_cells")


def step(state: GameState, command: Command) -> tuple[GameState, str]:
    return llm.request(
        "advance a sudoku game by one command and return the new state and a one-line message. Rules, in order: "
        "'help' -> state unchanged, message = exactly the JSON string " + json.dumps(HELP) + "; "
        "'invalid' -> state unchanged, message = command.note; "
        "if status is not 'playing' -> unchanged, 'The game is over.'; "
        "'quit' -> status 'quit', 'Goodbye.'; "
        "'solve' -> board = solution, status 'gave_up', 'Here is the solution.'; "
        "'place'/'erase' at (row, col): if puzzle has a non-zero given there -> unchanged, "
        "'r?c? is a given and cannot be changed.'; otherwise write value (0 for erase) into board, moves + 1; "
        "if the board is now full and correct -> status 'won', 'Solved in N moves!'; else for erase "
        "'Erased r?c?.', for place 'Placed v at r?c?.', and if v already appears in other cells of that cell's "
        "row, column or box, put ' (conflicts with r?c? in its row, r?c? in its column, r?c? in its box)' before "
        "the period, naming every such cell: first those in its row (left to right), then its column (top to "
        "bottom), then the rest of its box (row by row); if v is not a digit from 1 to 9 put "
        "' (not a digit from 1 to 9)' there instead; "
        "'check' -> unchanged, 'No mistakes so far.' or 'K wrong: r?c?, ...' listing filled cells that differ "
        "from solution; "
        "'hint' -> if some filled cell is wrong, unchanged and 'r?c? is wrong.' for the first one; otherwise fill "
        "the empty cell with the fewest legal digits (first in row-major order on ties) from solution, moves + 1, "
        "'Hint: r?c? = v.' (status 'won' and append ' Solved!' if that completes the board). "
        "Cells are named 1-indexed like r5c3",
        inputs={"state": state, "command": command}, returns=llm.STEP_RESULT, name="step")


def render(state: GameState) -> str:
    return llm.request(
        "draw state.board as monospace text, exactly in this layout: a header line '     1 2 3   4 5 6   7 8 9'; "
        "a rule '   +-------+-------+-------+' before rows 1, 4, 7 and after row 9; each row as "
        "' <n> | a b c | d e f | g h i |' with '.' for 0; then the line "
        "'moves: <moves>   blanks: <number of 0 cells>   status: <status>'; then, only if some non-zero cells "
        "repeat a value in their row, column or box, 'conflicts: ' followed by those cells as r?c? "
        "(1-indexed), sorted by row then column, separated by ', '",
        inputs={"state": state}, returns=llm.STR, name="render")
