import inspect
import json
from types import SimpleNamespace

import pytest

from llm_sudoku import core as lk
from llm_sudoku import llm
from sudoku import app
from sudoku import core as k


def public_functions(module):
    return {
        name: fn for name, fn in vars(module).items()
        if inspect.isfunction(fn) and not name.startswith("_") and fn.__module__ == module.__name__
    }


def test_every_function_is_replaced_with_identical_signature():
    pure, performed = public_functions(k), public_functions(lk)
    assert set(pure) == set(performed)
    for name in pure:
        assert inspect.signature(pure[name]) == inspect.signature(performed[name]), name
        src = inspect.getsource(performed[name])
        assert "llm.request(" in src and f'name="{name}"' in src, name


# ---- a tiny validator for the subset of JSON Schema the shapes use ----------

def conforms(value, schema):
    t = schema.get("type")
    if "enum" in schema and value not in schema["enum"]:
        return False
    if t == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if t == "boolean":
        return isinstance(value, bool)
    if t == "string":
        return isinstance(value, str)
    if t == "array":
        return isinstance(value, list) and all(conforms(v, schema["items"]) for v in value)
    if t == "object":
        return (isinstance(value, dict)
                and set(value) == set(schema["properties"]) == set(schema["required"])
                and schema.get("additionalProperties") is False
                and all(conforms(value[p], s) for p, s in schema["properties"].items()))
    raise AssertionError(f"unsupported schema {schema}")


class SchemaCheckingOracle:
    """The reference oracle, plus: every answer must match the schema the real model is given."""
    def __init__(self):
        self.calls = []

    def __call__(self, call):
        answer = llm.reference_answer(call)
        assert conforms({"result": answer}, llm.wrap_schema(call.returns.schema)), (call.name, answer)
        assert call.prompt.startswith("desc: ") and "; inputs: " in call.prompt
        json.loads(call.prompt.split("; inputs: ", 1)[1].split("; returns: ", 1)[0])
        self.calls.append(call)
        return answer


@pytest.fixture
def oracle():
    o = SchemaCheckingOracle()
    llm.configure(oracle=o, audit=True)
    yield o
    llm.configure()


GAME = k.new_game(11, "easy")
BOARD = k.place(GAME.puzzle, *k.empty_cells(GAME.puzzle)[0], 9)
CASES = [
    ("empty_board", ()), ("row_values", (BOARD, 3)), ("col_values", (BOARD, 4)),
    ("box_values", (BOARD, 4, 7)), ("peers", (4, 4)), ("place", (BOARD, 0, 0, 0)),
    ("empty_cells", (BOARD,)), ("filled_count", (BOARD,)), ("candidates", (GAME.puzzle, *k.empty_cells(GAME.puzzle)[0])),
    ("is_valid_move", (BOARD, 0, 0, 5)), ("conflicts", (BOARD,)), ("is_complete", (GAME.solution,)),
    ("is_solved", (BOARD,)), ("most_constrained", (GAME.puzzle,)), ("most_constrained", (GAME.solution,)),
    ("solve", (GAME.puzzle,)), ("solve", (k.place(GAME.solution, 0, 0, GAME.solution[0][1]),)),
    ("count_solutions", (GAME.puzzle, 2)), ("generate_solution", (3,)), ("dig_holes", (GAME.solution, 3, 45)),
    ("new_game", (4, "easy")), ("parse_command", ("5 3 7",)), ("parse_command", ("what",)),
    ("help_text", ()), ("cell_name", (4, 2)), ("wrong_cells", (GAME._replace(board=BOARD),)),
    ("step", (GAME, k.Command("hint"))), ("step", (GAME, k.Command("quit"))), ("render", (GAME,)),
]


@pytest.mark.parametrize("name,args", CASES, ids=[f"{n}-{i}" for i, (n, _) in enumerate(CASES)])
def test_round_trip_matches_pure_kernel(oracle, name, args):
    performed = getattr(lk, name)(*args)
    assert performed == getattr(k, name)(*args)
    assert type(performed) is type(getattr(k, name)(*args))
    record = llm.current().transcript[-1]
    assert record.name == name and record.agrees is True


def test_cases_cover_every_function():
    assert {n for n, _ in CASES} == set(public_functions(k))


def test_memoization_makes_the_oracle_referentially_transparent(oracle):
    lk.peers(1, 1)
    lk.peers(1, 1)
    assert len(oracle.calls) == 1
    assert [r.cached for r in llm.current().transcript] == [False, True]


def test_reference_oracle_plays_identically_to_the_kernel(oracle):
    g = k.new_game(5, "easy")
    moves = ["?", "zzz", "1 1 1", "check", "hint", "check"] + [
        f"{r + 1}{c + 1}{g.solution[r][c]}" for r, c in k.empty_cells(g.puzzle)
    ]
    pure_out, llm_out = [], []
    pure_final = app.run(k, seed=5, difficulty="easy", read=lambda _p, it=iter(moves): next(it), write=pure_out.append)
    llm_final = app.run(lk, seed=5, difficulty="easy", read=lambda _p, it=iter(moves): next(it), write=llm_out.append)
    assert llm_out == pure_out and llm_final == pure_final and pure_final.status == "won"


def test_drunk_oracle_never_crashes_the_shell():
    for seed in range(3):
        llm.configure(oracle=llm.DrunkOracle(error_rate=0.5, seed=seed), audit=True)
        lines = iter(["5 3 7", "hint", "check", "e 5 3", "?", "solve"])
        app.run(lk, seed=seed, difficulty="easy", read=lambda _: next(lines), write=lambda _: None,
                errors=(llm.OracleError,))
        assert any(r.agrees is False for r in llm.current().transcript)
    llm.configure()


def test_badly_shaped_answers_become_oracle_errors():
    llm.configure(oracle=lambda call: {"found": True})  # missing "cell"
    with pytest.raises(llm.OracleError):
        lk.most_constrained(GAME.puzzle)
    llm.configure()


def test_tool_calling_is_forbidden():
    with pytest.raises(ValueError):
        llm.request("add", {"a": 1}, llm.INT, name="add", tool_calling=True)


# ---- the Claude oracle, against a fake client -----------------------------

class FakeMessages:
    def __init__(self, reply, stop_reason="end_turn"):
        self.reply, self.stop_reason, self.kwargs = reply, stop_reason, None

    def create(self, **kwargs):
        self.kwargs = kwargs
        return SimpleNamespace(
            stop_reason=self.stop_reason,
            content=[SimpleNamespace(type="thinking", thinking=""), SimpleNamespace(type="text", text=self.reply)],
        )


def fake_client(reply, stop_reason="end_turn"):
    messages = FakeMessages(reply, stop_reason)
    return SimpleNamespace(beta=SimpleNamespace(messages=messages)), messages


def test_claude_oracle_request_shape():
    client, messages = fake_client(json.dumps({"result": True}))
    llm.configure(oracle=llm.ClaudeOracle(client=client, effort="low"))
    assert lk.is_valid_move(BOARD, 0, 0, 5) is True
    kw = messages.kwargs
    assert kw["model"] == "claude-opus-5-5"
    assert kw["output_config"]["effort"] == "low"
    assert kw["output_config"]["format"] == {"type": "json_schema", "schema": llm.wrap_schema({"type": "boolean"})}
    assert "tools" not in kw and "tool_choice" not in kw and "thinking" not in kw
    assert kw["fallbacks"] == "default" and kw["betas"] == ["server-side-fallback-2026-07-01"]
    assert kw["messages"][0]["content"].startswith("desc: return true iff v is a digit")
    llm.configure()


@pytest.mark.parametrize("reply,stop", [("{}", "end_turn"), ("not json", "end_turn"), ("", "refusal"), ("", "max_tokens")])
def test_claude_oracle_failures_are_oracle_errors(reply, stop):
    client, _ = fake_client(reply, stop)
    llm.configure(oracle=llm.ClaudeOracle(client=client))
    with pytest.raises(llm.OracleError):
        lk.is_solved(BOARD)
    llm.configure()


def test_help_constant_matches_kernel():
    assert lk.HELP == k.help_text()


def test_claude_oracle_reads_answer_after_fallback_block():
    blocks = [SimpleNamespace(type="text", text='{"result": 7'),
              SimpleNamespace(type="fallback"),
              SimpleNamespace(type="text", text='{"result": 8}')]
    messages = SimpleNamespace(create=lambda **kw: SimpleNamespace(stop_reason="end_turn", content=blocks))
    llm.configure(oracle=llm.ClaudeOracle(client=SimpleNamespace(beta=SimpleNamespace(messages=messages))))
    assert lk.filled_count(BOARD) == 8
    llm.configure()


def test_missing_credentials_become_oracle_error():
    def create(**kw):
        raise TypeError("Could not resolve authentication method. Expected one of api_key ...")
    messages = SimpleNamespace(create=create)
    llm.configure(oracle=llm.ClaudeOracle(client=SimpleNamespace(beta=SimpleNamespace(messages=messages))))
    with pytest.raises(llm.OracleError, match="credentials"):
        lk.is_solved(BOARD)
    llm.configure()


def _garbage(schema, rng):
    """A random value that satisfies the schema and means nothing."""
    if "enum" in schema:
        return rng.choice(schema["enum"])
    t = schema["type"]
    if t == "integer":
        return rng.randint(-50, 50)
    if t == "boolean":
        return rng.random() < 0.5
    if t == "string":
        return rng.choice(["", "∅", "r0c0", "the board is a metaphor", "\n" * 3, "Solved!"])
    if t == "array":
        return [_garbage(schema["items"], rng) for _ in range(rng.randint(0, 12))]
    return {p: _garbage(s, rng) for p, s in schema["properties"].items()}


@pytest.mark.parametrize("seed", range(25))
def test_shell_survives_any_schema_valid_hallucination(seed):
    """The only hard contract: schema-valid answers, however wrong, never crash the game."""
    import random
    rng = random.Random(seed)
    llm.configure(oracle=lambda call: _garbage(call.returns.schema, rng), audit=True)
    lines = iter(["5 3 7", "hint", "e 5 3", "check", "?", "solve", "zz", "q"] * 3)
    app.run(lk, seed=seed, difficulty="hard", read=lambda _: next(lines), write=lambda _: None,
            errors=(llm.OracleError,))
    llm.configure()
