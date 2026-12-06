"""python -m llm_sudoku -- the postmodern performance.

    python -m llm_sudoku                      # Claude plays every function (needs credentials)
    python -m llm_sudoku --audit              # ...and arithmetic grades each answer
    python -m llm_sudoku --oracle drunk       # offline preview: the kernel, with seeded mistakes
    python -m llm_sudoku --oracle reference   # offline: the kernel itself (plumbing check)
"""

from __future__ import annotations

import argparse
import json
import sys

from llm_sudoku import core, llm
from sudoku import app


def _short(value, limit: int = 80) -> str:
    text = json.dumps(llm.to_wire(value), separators=(",", ":"))
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _narrate(write):
    def on_call(rec: llm.CallRecord) -> None:
        args = ", ".join(f"{k}={_short(v, 40)}" for k, v in rec.inputs.items())
        verdict = "" if rec.agrees is None else ("  ✓" if rec.agrees else f"  ✗ arithmetic says {_short(rec.reference)}")
        source = "memo" if rec.cached else f"{rec.seconds:.1f}s"
        write(f"  ⟢ {rec.name}({args}) → {_short(rec.result)}  [{source}]{verdict}")
    return on_call


def _catalogue(cfg: llm.Config, write) -> None:
    calls = cfg.transcript
    live = [r for r in calls if not r.cached]
    audited = [r for r in calls if r.agrees is not None]
    write("")
    write("── catalogue note ──────────────────────────────")
    write(f"function calls performed: {len(calls)}  (oracle consulted {len(live)} times, "
          f"{sum(r.seconds for r in live):.1f}s of deliberation)")
    if audited:
        agreed = sum(r.agrees for r in audited)
        write(f"agreement with arithmetic: {agreed}/{len(audited)}")


def main() -> None:
    parser = argparse.ArgumentParser(prog="python -m llm_sudoku", description="Postmodern Sudoku: every function is a prompt.")
    parser.add_argument("--seed", type=int, default=2026)
    parser.add_argument("--difficulty", choices=sorted(core.DIFFICULTY_CLUES), default="easy")
    parser.add_argument("--oracle", choices=("claude", "drunk", "reference"), default="claude")
    parser.add_argument("--model", default="claude-opus-5-5")
    parser.add_argument("--effort", choices=("low", "medium", "high", "xhigh", "max"), default="medium")
    parser.add_argument("--error-rate", type=float, default=0.15, help="mistake rate of the drunk oracle")
    parser.add_argument("--audit", action="store_true", help="grade every answer against the pure kernel")
    parser.add_argument("--quiet", action="store_true", help="do not narrate each function call")
    parser.add_argument("--no-memo", action="store_true", help="ask the oracle again even for repeated calls")
    args = parser.parse_args()

    if args.oracle == "claude":
        oracle = llm.ClaudeOracle(model=args.model, effort=args.effort)
    elif args.oracle == "drunk":
        oracle = llm.DrunkOracle(error_rate=args.error_rate, seed=args.seed)
    else:
        oracle = llm.ReferenceOracle()

    write = print
    cfg = llm.configure(
        oracle=oracle,
        memoize=not args.no_memo,
        audit=args.audit,
        on_call=None if args.quiet else _narrate(lambda s: print(s, file=sys.stderr)),
    )
    try:
        app.run(core, seed=args.seed, difficulty=args.difficulty, write=write, errors=(llm.OracleError,))
    except KeyboardInterrupt:
        write("")
    _catalogue(cfg, write)


if __name__ == "__main__":
    main()
