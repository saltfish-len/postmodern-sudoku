"""sudoku.app -- the imperative shell ("functional core, imperative shell").

This is the only place where I/O happens. It is written against an
abstract *core* -- any module exposing ``new_game``, ``render``,
``parse_command``, ``step`` and ``help_text`` -- so the very same frame
can hang either the pure kernel (``sudoku.core``) or its LLM performance
(``llm_sudoku.core``).
"""

from __future__ import annotations

from types import ModuleType
from typing import Callable


def run(
    core: ModuleType,
    *,
    seed: int,
    difficulty: str,
    read: Callable[[str], str] = input,
    write: Callable[[str], None] = print,
    errors: tuple[type[BaseException], ...] = (),
) -> object:
    """Play one game until the core reports a status other than "playing".

    ``errors`` lists exception types that should be reported to the player
    instead of crashing the game (used by the LLM version, whose functions
    can fail in ways arithmetic never does). Returns the final state.
    """
    def attempt(thunk, fallback):
        try:
            return thunk()
        except errors as exc:  # an empty tuple catches nothing
            write(f"[the function failed: {exc}]")
            return fallback

    write(attempt(core.help_text, ""))
    state = None
    while state is None:
        state = attempt(lambda: core.new_game(seed, difficulty), None)
        if state is None:
            try:
                answer = read("new_game failed; press Enter to retry or type q: ")
            except EOFError:
                return None
            if answer.strip().lower() == "q":
                return None
    write(attempt(lambda: core.render(state), repr(state)))

    while state.status == "playing":
        try:
            line = read("> ")
        except EOFError:
            write("")
            break
        command = attempt(lambda: core.parse_command(line), None)
        if command is None:
            continue
        state, message = attempt(lambda: core.step(state, command), (state, ""))
        if message:
            write(message)
        write(attempt(lambda: core.render(state), repr(state)))
    return state
