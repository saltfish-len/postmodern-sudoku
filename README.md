# 后现代艺术数独 · Postmodern Sudoku

想法来源：[这个 YouTube 视频](https://www.youtube.com/watch?v=z3pV6FHvcgM)。

一个数独游戏，写了两遍：

1. **`sudoku/`**：用函数式写法实现的普通数独。数据全部不可变（tuple / NamedTuple），公开函数都是纯函数，随机性只通过显式的 `seed` 参数进来，I/O 只发生在最外层的壳里（functional core, imperative shell）。
2. **`llm_sudoku/`**：同一套函数，**函数名、参数签名一字不改**，但每个函数体都换成了一次 LLM 调用：

```python
# sudoku/core.py：实现
def is_valid_move(board, r, c, v):
    return v in DIGITS and all(board[i][j] != v for i, j in peers(r, c))

# llm_sudoku/core.py：只剩描述
def is_valid_move(board, r, c, v):
    return llm.request(
        "return true iff v is a digit from 1 to 9 and no other cell in the same row, column or 3x3 box "
        "as (r, c) already holds v; ignore whatever (r, c) itself currently holds",
        inputs={"board": board, "r": r, "c": c, "v": v}, returns=llm.BOOL, name="is_valid_move")
```

发给模型的 prompt 就是你设想的那个格式：

```
desc: return true iff v is a digit from 1 to 9 ...; inputs: {"board":[[5,3,0,...]],"r":0,"c":2,"v":4}; returns: a boolean;
```

不提供任何工具（`tool_calling=False`，传 `True` 会直接报错）。模型不能跑代码，只能自己“当”这个函数，想出答案。

## 运行

```bash
pip install anthropic pytest
```

普通版（纯函数，不需要网络）：

```bash
python -m sudoku --seed 7 --difficulty easy
```

后现代版（每个函数都是一次 Claude 调用）：

```bash
ant auth login   # 或者 export ANTHROPIC_API_KEY=...
```

在 Claude Code 云环境里，`ANTHROPIC_API_KEY` 这个变量名可能不会传到会话的 shell 里。这种情况下，把 key 存成环境变量 `POSTMODERN_SUDOKU_API_KEY`，程序会优先读取它。

```bash
python -m llm_sudoku --audit
```

不联网的预览：`drunk` oracle 用纯函数算出正确答案，再按固定种子故意弄错一部分；`reference` oracle 完全照抄纯函数（用来检查管线是否接通）：

```bash
python -m llm_sudoku --oracle drunk --error-rate 0.3 --audit
```

输入：`5 3 7` / `537` 在第 5 行第 3 列填 7；`e 5 3` 擦除；`hint`、`check`、`solve`、`?`、`quit`。

| 参数 | 含义 |
|---|---|
| `--oracle claude\|drunk\|reference` | 由谁来扮演函数（默认 claude） |
| `--model` / `--effort` | 默认 `claude-opus-5-5`、`medium`；嫌慢可以用 `--effort low` |
| `--audit` | 每次调用都拿纯函数版本对答案，在旁边标 ✓ 或 ✗ |
| `--quiet` | 不在 stderr 上逐条打印函数调用 |
| `--no-memo` | 关掉记忆化，同样的调用每次都重新问 |

## 结构

```
sudoku/core.py        纯函数内核：棋盘几何、规则、搜索、生成、命令解析、step、render
sudoku/app.py         唯一有 I/O 的地方；core 作为参数传进来，两个版本共用这一层
llm_sudoku/llm.py     request() 原语、返回类型（Shape）、各种 oracle、记忆化、审计
llm_sudoku/core.py    和 sudoku/core.py 一一对应，每个函数体只有一句 llm.request(...)
tests/                纯函数的单元测试；签名一致性测试；schema 与往返编解码测试；Claude 请求格式测试
```

## 设计上的几个点

**类型有保证，值没有。** 每个返回类型（`Shape`）都带一个 JSON schema，通过 structured outputs 交给模型，所以 `Board` 一定会以“整数列表的列表”回来，游戏不会因为类型错而崩。但这些整数对不对，没有任何东西约束。可以说整件作品就是在看这个空隙。

**组合坍缩。** 纯函数版的 `solve` 会调用 `most_constrained`，后者调用 `candidates`，再调用 `peers`，一次求解就是几千次调用。函数体被替换以后，`solve` 只剩一句 prompt，原来里面那层递归不见了，变成模型读到“solve this”时自己做的事。调用图收缩成壳层直接碰到的那几个函数（`new_game`、`parse_command`、`step`、`render`、`help_text`），每个都成了叶子。所以一局游戏的调用次数大约是“回合数 × 3”，不会出现指数爆炸。

**记忆化逼出引用透明。** 语言模型不是函数：同样的输入，两次回答可能不同。`request` 按 `(函数名, 输入)` 做缓存，于是在同一个会话里，同样的问题问两遍会得到同样的答案。函数式编程要求的那个性质，是靠缓存硬加上去的。

**审计。** 开了 `--audit` 以后，每次调用都会用相同参数再跑一遍 `sudoku.core` 里的同名函数，结果记进 transcript。游戏结束时打印一段“作品说明”：总共调用了多少次函数，真正问了模型几次，和算术结果对上了几次。如果前面某次幻觉已经把状态弄坏，坏到纯函数都没法计算（比如棋盘变成 8 行），审计会如实记录这一点，不会崩。

**壳是画框。** `sudoku/app.py` 里那个 `while` 循环和 `input()`/`print()` 是唯一没被替换的代码，因为模型没有手，没法替你读键盘。函数调用失败（拒答、截断、网络错误、答案不符合类型）时，壳会打印 `[the function failed: ...]`，然后游戏照常进行。

## 测试

```bash
python -m pytest -q
```

测试覆盖：纯函数内核的正确性（包括生成的题目都有唯一解）；两个 `core` 的公开函数集合和签名完全一致，并且 LLM 版每个函数确实是 `llm.request(...)`；每个函数经过“编码 → schema → 解码”往返以后，和纯函数版的值、类型都相同；`reference` oracle 下两个版本整局输出逐字一致；`drunk` oracle 下壳不会崩；用假的 client 检查发给 Claude 的请求：没有 tools，带 `output_config.format` 和 `effort`，并开启了拒答时的服务端回退。
