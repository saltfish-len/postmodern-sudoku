"""python -m sudoku [--seed N] [--difficulty easy|medium|hard]  -- the plain, pure version."""

import argparse

from sudoku import app, core


def main() -> None:
    parser = argparse.ArgumentParser(prog="python -m sudoku", description="Functional Sudoku.")
    parser.add_argument("--seed", type=int, default=2026)
    parser.add_argument("--difficulty", choices=sorted(core.DIFFICULTY_CLUES), default="easy")
    args = parser.parse_args()
    app.run(core, seed=args.seed, difficulty=args.difficulty)


if __name__ == "__main__":
    main()
