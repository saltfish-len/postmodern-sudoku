"""llm_sudoku.llm -- the oracle.

``request(desc, inputs, returns, name=...)`` is the one primitive the LLM
version of the game is written in. It turns a function call into a prompt::

    desc: <what the function does>; inputs: {"a": 1, "b": 2}; returns: an integer

sends it to a model *with no tools* (the oracle has no hands: it cannot run
code, it can only answer), and decodes the answer back into Python values.

Structured outputs constrain the *shape* of the answer to a JSON schema, so a
``Board`` always comes back as a list of lists of integers -- but nothing
constrains whether those integers are right. That gap is the artwork.

Three design notes
------------------
* **Memoization.** Calls are cached on ``(name, inputs)``. A language model is
  not a function, but caching forces referential transparency on it: within
  one session, asking the same question twice gets the same answer.
* **Audit.** With ``audit=True`` every answer is compared against the pure
  kernel in ``sudoku.core`` (same function name, same arguments), and the
  verdict is recorded in the transcript.
* **Oracles are pluggable.** ``ClaudeOracle`` asks Claude; ``ReferenceOracle``
  answers with the pure kernel (to test the plumbing offline);
  ``DrunkOracle`` is the reference with deliberate, seeded mistakes (an
  offline preview of the aesthetic).
"""

from __future__ import annotations

import json
import random
import time
from dataclasses import dataclass, field
from typing import Any, Callable, NamedTuple, Optional, Protocol

from sudoku import core as reference_core


# --------------------------------------------------------------------------
# Shapes: JSON schema + Python <-> wire conversion for each return type
# --------------------------------------------------------------------------

def to_wire(value: Any) -> Any:
    """Python value -> JSON-compatible value (NamedTuple -> object, tuple -> list)."""
    if isinstance(value, tuple) and hasattr(value, "_asdict"):
        return {k: to_wire(v) for k, v in value._asdict().items()}
    if isinstance(value, (tuple, list)):
        return [to_wire(v) for v in value]
    if isinstance(value, (set, frozenset)):
        return [to_wire(v) for v in sorted(value)]
    if isinstance(value, dict):
        return {k: to_wire(v) for k, v in value.items()}
    return value


@dataclass(frozen=True)
class Shape:
    """A return type the oracle must produce."""
    schema: dict                                  # JSON schema of the wire value
    decode: Callable[[Any], Any]                  # wire -> Python
    hint: str                                     # plain-language description for the prompt
    encode: Callable[[Any], Any] = to_wire        # Python -> wire (used by offline oracles and the audit)


def _object(**props: dict) -> dict:
    return {"type": "object", "properties": props, "required": list(props), "additionalProperties": False}


def _ints(x) -> tuple[int, ...]:
    return tuple(int(v) for v in x)


def _board(x) -> tuple[tuple[int, ...], ...]:
    return tuple(_ints(row) for row in x)


_INT = {"type": "integer"}
_INT_LIST = {"type": "array", "items": _INT}
_BOARD = {"type": "array", "items": _INT_LIST}
_STATUS = {"type": "string", "enum": ["playing", "won", "gave_up", "quit"]}
_KIND = {"type": "string", "enum": ["place", "erase", "hint", "check", "solve", "help", "quit", "invalid"]}
_STATE = _object(puzzle=_BOARD, board=_BOARD, solution=_BOARD, moves=_INT, status=_STATUS)
_COMMAND = _object(kind=_KIND, row=_INT, col=_INT, value=_INT, note={"type": "string"})


def _state(x) -> reference_core.GameState:
    return reference_core.GameState(
        puzzle=_board(x["puzzle"]), board=_board(x["board"]), solution=_board(x["solution"]),
        moves=int(x["moves"]), status=str(x["status"]),
    )


def _command(x) -> reference_core.Command:
    return reference_core.Command(
        kind=str(x["kind"]), row=int(x["row"]), col=int(x["col"]), value=int(x["value"]), note=str(x["note"]),
    )


INT = Shape(_INT, int, "an integer")
BOOL = Shape({"type": "boolean"}, bool, "a boolean")
STR = Shape({"type": "string"}, str, "a string (newlines as \\n)")
INTS = Shape(_INT_LIST, _ints, "a list of integers")
BOARD = Shape(_BOARD, _board, "a 9x9 board: a list of 9 rows, each a list of 9 integers, 0 = empty")
CELLS = Shape(
    {"type": "array", "items": _INT_LIST},
    lambda x: tuple(_ints(rc) for rc in x),
    "a list of [row, col] pairs (0-indexed)",
)
OPTIONAL_CELL = Shape(
    _object(found={"type": "boolean"}, cell=_INT_LIST),
    lambda x: _ints(x["cell"]) if x["found"] else None,
    'an object {"found": bool, "cell": [row, col]}; found=false and cell=[] means None',
    encode=lambda v: {"found": v is not None, "cell": list(v) if v is not None else []},
)
OPTIONAL_BOARD = Shape(
    _object(solvable={"type": "boolean"}, board=_BOARD),
    lambda x: _board(x["board"]) if x["solvable"] else None,
    'an object {"solvable": bool, "board": 9x9 board}; solvable=false and board=[] means None',
    encode=lambda v: {"solvable": v is not None, "board": to_wire(v) if v is not None else []},
)
GAME_STATE = Shape(
    _STATE, _state,
    "a GameState object {puzzle, board, solution, moves, status}",
)
COMMAND = Shape(
    _COMMAND, _command,
    "a Command object {kind, row, col, value, note}",
)
STEP_RESULT = Shape(
    _object(state=_STATE, message={"type": "string"}),
    lambda x: (_state(x["state"]), str(x["message"])),
    'an object {"state": GameState, "message": string}',
    encode=lambda v: {"state": to_wire(v[0]), "message": v[1]},
)


# --------------------------------------------------------------------------
# Calls, oracles and configuration
# --------------------------------------------------------------------------

class OracleError(RuntimeError):
    """The oracle could not produce an answer (refusal, truncation, API failure)."""


class Call(NamedTuple):
    name: str          # the function being impersonated, e.g. "is_valid_move"
    desc: str          # natural-language specification
    inputs: dict       # Python arguments, keyed by parameter name
    returns: Shape
    prompt: str        # the exact text sent to the model


class Oracle(Protocol):
    def __call__(self, call: Call) -> Any:  # returns the *wire* value of the result
        ...


SYSTEM_PROMPT = """\
You are not a program that runs a function. You ARE the function.

Each message describes one pure function (desc), gives the arguments it was
called with (inputs, as JSON), and says what it returns. Work the answer out
yourself, carefully, and put only the return value in the "result" field.

Conventions: a Sudoku board is a list of 9 rows, each a list of 9 integers;
0 means an empty cell. Rows and columns are 0-indexed in data, but cells are
named 1-indexed in text meant for humans ("r5c3" is row index 4, column
index 2). Boxes are the nine 3x3 blocks."""


def build_prompt(desc: str, payload: dict, returns: Shape) -> str:
    """The user's original format: ``desc: ...; inputs: ...;`` plus the return type."""
    return f"desc: {desc}; inputs: {json.dumps(payload, separators=(',', ':'))}; returns: {returns.hint};"


def wrap_schema(schema: dict) -> dict:
    """Structured outputs need an object at the root; the answer lives in ``result``."""
    return _object(result=schema)


@dataclass
class ClaudeOracle:
    """Ask Claude. Credentials come from ANTHROPIC_API_KEY (or an ``ant auth login`` profile)."""
    model: str = "claude-opus-5-5"
    effort: str = "medium"
    max_tokens: int = 16000
    client: Any = None

    def __post_init__(self):
        if self.client is None:
            import os
            import anthropic
            # Cloud sessions may withhold ANTHROPIC_API_KEY from the shell, so a separately named
            # variable is honoured first; otherwise the SDK's usual credential resolution applies.
            key = os.environ.get("POSTMODERN_SUDOKU_API_KEY")
            self.client = anthropic.Anthropic(api_key=key) if key else anthropic.Anthropic()

    def __call__(self, call: Call) -> Any:
        import anthropic

        try:
            response = self.client.beta.messages.create(
                model=self.model,
                max_tokens=self.max_tokens,
                # If a safety classifier declines, the API re-runs the request on a fallback model.
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
                system=SYSTEM_PROMPT,
                messages=[{"role": "user", "content": call.prompt}],
                output_config={
                    "effort": self.effort,
                    "format": {"type": "json_schema", "schema": wrap_schema(call.returns.schema)},
                },
                # tool_calling=False: no tools are offered. The oracle may only think and answer.
            )
        except anthropic.APIConnectionError as exc:
            raise OracleError(f"could not reach the API: {exc}") from exc
        except anthropic.RateLimitError as exc:
            raise OracleError(f"rate limited: {exc}") from exc
        except anthropic.APIStatusError as exc:
            raise OracleError(f"API error {exc.status_code}: {exc.message}") from exc
        except TypeError as exc:  # the SDK raises a plain TypeError when no credentials resolve
            if "authentication" not in str(exc):
                raise
            raise OracleError("no Anthropic credentials (set POSTMODERN_SUDOKU_API_KEY or ANTHROPIC_API_KEY, "
                              "or run `ant auth login`; or play offline with --oracle drunk)") from exc

        if response.stop_reason == "refusal":
            raise OracleError(f"{call.name}: the model declined to answer")
        if response.stop_reason == "max_tokens":
            raise OracleError(f"{call.name}: the answer was cut off at max_tokens")
        # After a server-side fallback, content is [declined model's text, fallback, served answer]:
        # only the text after the last fallback block is the answer.
        blocks = list(response.content)
        last_fallback = max((i for i, b in enumerate(blocks) if b.type == "fallback"), default=-1)
        text = "".join(b.text for b in blocks[last_fallback + 1:] if b.type == "text") or None
        if text is None:
            raise OracleError(f"{call.name}: no text in the response")
        try:
            return json.loads(text)["result"]
        except (json.JSONDecodeError, KeyError, TypeError) as exc:
            raise OracleError(f"{call.name}: malformed answer {text[:200]!r}") from exc


def reference_answer(call: Call) -> Any:
    """What the pure kernel says, in wire format."""
    return call.returns.encode(getattr(reference_core, call.name)(**call.inputs))


@dataclass
class ReferenceOracle:
    """Answers with the pure kernel. For testing the plumbing without a model."""
    def __call__(self, call: Call) -> Any:
        return reference_answer(call)


@dataclass
class DrunkOracle:
    """The pure kernel, but with seeded mistakes in a fraction of its answers."""
    error_rate: float = 0.1
    seed: int = 0

    def __call__(self, call: Call) -> Any:
        answer = reference_answer(call)
        rng = random.Random(f"{self.seed}:{call.prompt}")
        return _blur(answer, rng) if rng.random() < self.error_rate else answer


def _blur(value: Any, rng: random.Random) -> Any:
    """Perturb one leaf of a wire value, keeping it schema-valid."""
    if isinstance(value, bool):
        return not value
    if isinstance(value, int):
        return value + rng.choice((-1, 1)) if 0 < value < 9 else (8 if value >= 9 else 1)
    if isinstance(value, str):
        words = value.split(" ")
        return " ".join(words[:-1] + ["...probably."]) if words else value
    if isinstance(value, list) and value:
        i = rng.randrange(len(value))
        return value[:i] + [_blur(value[i], rng)] + value[i + 1:]
    if isinstance(value, dict) and value:
        key = rng.choice(sorted(k for k in value if k not in ("status", "kind", "found", "solvable")) or sorted(value))
        return {**value, key: _blur(value[key], rng)}
    return value


@dataclass
class CallRecord:
    name: str
    inputs: dict
    result: Any            # decoded Python value the oracle produced
    seconds: float
    cached: bool
    reference: Any = None  # decoded Python value the pure kernel produces (audit only)
    agrees: Optional[bool] = None


@dataclass
class Config:
    oracle: Oracle = field(default_factory=ReferenceOracle)
    memoize: bool = True
    audit: bool = False
    on_call: Optional[Callable[[CallRecord], None]] = None
    cache: dict = field(default_factory=dict)
    transcript: list = field(default_factory=list)


_config = Config()


def configure(**changes: Any) -> Config:
    """Replace the global configuration (fresh cache and transcript)."""
    global _config
    _config = Config(**changes)
    return _config


def current() -> Config:
    return _config


# --------------------------------------------------------------------------
# The primitive
# --------------------------------------------------------------------------

def request(desc: str, inputs: dict, returns: Shape, *, name: str, tool_calling: bool = False) -> Any:
    """Execute a function by asking the oracle to *be* it.

    ``inputs`` must be keyed by the parameter names of the impersonated
    function, so the audit can call ``sudoku.core.<name>(**inputs)``.
    """
    if tool_calling:
        raise ValueError("tool_calling must stay False: the oracle answers, it does not compute")

    cfg = _config
    payload = to_wire(inputs)
    key = (name, json.dumps(payload, sort_keys=True))
    cached = cfg.memoize and key in cfg.cache

    started = time.monotonic()
    if cached:
        wire = cfg.cache[key]
    else:
        call = Call(name=name, desc=desc, inputs=inputs, returns=returns,
                    prompt=build_prompt(desc, payload, returns))
        wire = cfg.oracle(call)
        if cfg.memoize:
            cfg.cache[key] = wire
    elapsed = time.monotonic() - started

    try:
        result = returns.decode(wire)
    except (KeyError, TypeError, ValueError, IndexError) as exc:
        raise OracleError(f"{name}: answer does not fit its type ({exc}): {wire!r}") from exc

    record = CallRecord(name=name, inputs=inputs, result=result, seconds=elapsed, cached=cached)
    if cfg.audit:
        try:
            record.reference = getattr(reference_core, name)(**inputs)
            record.agrees = returns.encode(record.reference) == returns.encode(result)
        except Exception as exc:  # earlier hallucinations can hand the kernel inputs it cannot digest
            record.reference = f"<arithmetic cannot evaluate this: {type(exc).__name__}: {exc}>"
    cfg.transcript.append(record)
    if cfg.on_call is not None:
        cfg.on_call(record)
    return result
