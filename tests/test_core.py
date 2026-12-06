import pytest

from sudoku import core as k

PUZZLE = (
    (5, 3, 0, 0, 7, 0, 0, 0, 0),
    (6, 0, 0, 1, 9, 5, 0, 0, 0),
    (0, 9, 8, 0, 0, 0, 0, 6, 0),
    (8, 0, 0, 0, 6, 0, 0, 0, 3),
    (4, 0, 0, 8, 0, 3, 0, 0, 1),
    (7, 0, 0, 0, 2, 0, 0, 0, 6),
    (0, 6, 0, 0, 0, 0, 2, 8, 0),
    (0, 0, 0, 4, 1, 9, 0, 0, 5),
    (0, 0, 0, 0, 8, 0, 0, 7, 9),
)
SOLUTION = (
    (5, 3, 4, 6, 7, 8, 9, 1, 2),
    (6, 7, 2, 1, 9, 5, 3, 4, 8),
    (1, 9, 8, 3, 4, 2, 5, 6, 7),
    (8, 5, 9, 7, 6, 1, 4, 2, 3),
    (4, 2, 6, 8, 5, 3, 7, 9, 1),
    (7, 1, 3, 9, 2, 4, 8, 5, 6),
    (9, 6, 1, 5, 3, 7, 2, 8, 4),
    (2, 8, 7, 4, 1, 9, 6, 3, 5),
    (3, 4, 5, 2, 8, 6, 1, 7, 9),
)


def test_geometry():
    assert k.empty_board() == tuple((0,) * 9 for _ in range(9))
    assert k.row_values(PUZZLE, 0) == (5, 3, 0, 0, 7, 0, 0, 0, 0)
    assert k.col_values(PUZZLE, 0) == (5, 6, 0, 8, 4, 7, 0, 0, 0)
    assert k.box_values(PUZZLE, 4, 4) == (0, 6, 0, 8, 0, 3, 0, 2, 0)
    for r in range(9):
        for c in range(9):
            ps = k.peers(r, c)
            assert len(ps) == 20 and (r, c) not in ps and list(ps) == sorted(ps)


def test_place_is_persistent():
    b = k.place(PUZZLE, 0, 2, 4)
    assert b[0][2] == 4 and PUZZLE[0][2] == 0
    assert k.place(b, 0, 2, 0) == PUZZLE


def test_rules():
    assert k.candidates(PUZZLE, 0, 2) == (1, 2, 4)
    assert k.candidates(PUZZLE, 0, 0) == ()
    assert k.is_valid_move(PUZZLE, 0, 2, 4)
    assert not k.is_valid_move(PUZZLE, 0, 2, 5)
    assert not k.is_valid_move(PUZZLE, 0, 2, 0)
    assert k.conflicts(PUZZLE) == ()
    bad = k.place(PUZZLE, 0, 2, 5)
    assert k.conflicts(bad) == ((0, 0), (0, 2))
    assert k.is_solved(SOLUTION) and not k.is_solved(PUZZLE)
    assert k.is_complete(SOLUTION) and not k.is_complete(PUZZLE)
    assert k.filled_count(PUZZLE) == 30


def test_search():
    assert k.solve(PUZZLE) == SOLUTION
    assert k.count_solutions(PUZZLE) == 1
    assert k.count_solutions(k.empty_board(), 3) == 3
    assert k.solve(k.place(PUZZLE, 0, 2, 5)) is None
    assert k.count_solutions(k.place(PUZZLE, 0, 2, 5)) == 0
    assert k.most_constrained(SOLUTION) is None
    assert k.solve(SOLUTION) == SOLUTION


@pytest.mark.parametrize("seed", [0, 1, 42])
@pytest.mark.parametrize("difficulty", ["easy", "medium", "hard"])
def test_generation(seed, difficulty):
    g = k.new_game(seed, difficulty)
    assert k.is_solved(g.solution)
    assert k.count_solutions(g.puzzle) == 1
    assert k.solve(g.puzzle) == g.solution
    assert all(p in (0, s) for pr, sr in zip(g.puzzle, g.solution) for p, s in zip(pr, sr))
    assert k.filled_count(g.puzzle) >= k.DIFFICULTY_CLUES[difficulty]
    assert g == k.new_game(seed, difficulty)  # deterministic in the seed


def test_parse_command():
    P = k.parse_command
    assert P("5 3 7") == k.Command("place", 4, 2, 7)
    assert P("537") == P("5,3,7") == P("  5 3 7 ")
    assert P("5 3 0") == k.Command("erase", 4, 2)
    assert P("e 5 3") == P("erase 53") == k.Command("erase", 4, 2)
    assert P("hint").kind == P("H").kind == "hint"
    assert P("?").kind == "help" and P("q").kind == "quit" and P("check").kind == "check"
    for junk in ("", "zz", "0 1 1", "10 1 1", "5 3", "e 0 1", "1234"):
        assert P(junk).kind == "invalid", junk


def _game():
    return k.GameState(PUZZLE, PUZZLE, SOLUTION, 0, "playing")


def test_step_place_erase_given():
    s, msg = k.step(_game(), k.Command("place", 0, 2, 4))
    assert s.board[0][2] == 4 and s.moves == 1 and msg == "Placed 4 at r1c3."
    s2, msg = k.step(s, k.Command("place", 0, 3, 4))
    assert msg == "Placed 4 at r1c4 (conflicts with r1c3 in its row, r8c4 in its column)."
    s3, msg = k.step(s2, k.Command("erase", 0, 3))
    assert s3.board[0][3] == 0 and msg == "Erased r1c4."
    same, msg = k.step(s3, k.Command("place", 0, 0, 1))
    assert same == s3 and "given" in msg


def test_step_check_hint_win():
    s, _ = k.step(_game(), k.Command("place", 0, 2, 1))
    assert k.step(s, k.Command("check"))[1] == "1 wrong: r1c3"
    assert k.step(s, k.Command("hint"))[1] == "r1c3 is wrong."
    s, msg = k.step(_game(), k.Command("hint"))
    assert msg.startswith("Hint: ") and s.moves == 1
    nearly = k.GameState(PUZZLE, k.place(SOLUTION, 8, 0, 0), SOLUTION, 50, "playing")
    won, msg = k.step(nearly, k.Command("place", 8, 0, 3))
    assert won.status == "won" and msg == "Solved in 51 moves!"
    assert k.step(won, k.Command("hint"))[1] == "The game is over."


def test_step_solve_quit_help_invalid():
    s, _ = k.step(_game(), k.Command("solve"))
    assert s.board == SOLUTION and s.status == "gave_up"
    assert k.step(_game(), k.Command("quit"))[0].status == "quit"
    assert k.step(_game(), k.Command("help")) == (_game(), k.help_text())
    assert k.step(_game(), k.Command("invalid", note="nope")) == (_game(), "nope")


def test_render():
    text = k.render(_game())
    lines = text.splitlines()
    assert lines[0] == "     1 2 3   4 5 6   7 8 9"
    assert lines[2] == " 1 | 5 3 . | . 7 . | . . . |"
    assert lines[-1] == "moves: 0   blanks: 51   status: playing"
    bad = _game()._replace(board=k.place(PUZZLE, 0, 2, 5))
    assert k.render(bad).splitlines()[-1] == "conflicts: r1c1, r1c3"


def test_app_plays_a_game():
    from sudoku import app
    g = k.new_game(5, "easy")
    moves = [f"{r + 1}{c + 1}{g.solution[r][c]}" for r, c in k.empty_cells(g.puzzle)]
    out = []
    final = app.run(k, seed=5, difficulty="easy", read=lambda _p, it=iter(moves): next(it), write=out.append)
    assert final.status == "won" and final.board == g.solution
    assert out[-2].startswith("Solved in")


def test_parse_command_rejects_non_ascii_digits():
    for text in ("5 3 ²", "¹²³", "e ²3", "５ ３ ７"):
        assert k.parse_command(text).kind == "invalid", text


def test_app_survives_eof_on_retry_prompt():
    from types import SimpleNamespace
    from sudoku import app

    class Boom(Exception):
        pass

    def fail(*_):
        raise Boom("no")

    def eof(_prompt):
        raise EOFError

    broken = SimpleNamespace(help_text=lambda: "", new_game=fail)
    assert app.run(broken, seed=1, difficulty="easy", read=eof, write=lambda _: None, errors=(Boom,)) is None
