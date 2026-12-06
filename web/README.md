# 后现代艺术数独 · 网页版

部署在 Cloudflare Pages（`*.pages.dev`）上，不需要构建步骤：

```
public/                   静态页面
  index.html, style.css
  app.js                  唯一操作 DOM 的地方（壳）：把点击转成玩家会输入的命令，显示演出者返回的东西
  oracle.js               makeCore()：每个函数都变成一次 request(name, inputs)；另有离线的 drunk / reference 演出者
  spec.js                 乐谱：每个函数的 desc、参数、返回值的 JSON schema（浏览器和服务器共用）
  kernel.js               纯函数内核（sudoku/core.py 的 JS 移植），用于“和算术对答案”
  case-study/             案例介绍（/case-study/），和游戏同一个部署、同一个域名；The Score 直接读 ../spec.js
functions/api/fn/[name].js  Pages Function：唯一持有 API key 的地方
tests/                    node --test：和 Python 内核逐条对照、schema、壳的抗幻觉测试、服务端请求格式与校验
```

## API key 怎么处理

Key 只存在 Cloudflare 的加密 secret 里，浏览器永远拿不到。

浏览器只发 `POST /api/fn/<函数名>`，请求体是这个函数的参数，比如 `{"r":4,"c":2}`。prompt 在服务器上用 `spec.js` 拼出来，所以这个接口只能被要求“扮演这 25 个函数之一”，不能当通用的 Claude 代理用。服务器还会做这些检查：

- **参数校验**：参数名必须完全一致，类型必须符合 schema，字符串不超过 200 字，数组不超过 16 项，请求体不超过 8 KB。
- **每日上限（D1 数据库 `DB`，必需）**：每次真正调用 Claude 前，先在 D1 里做一次原子的 `UPDATE … RETURNING`。并发的一批请求各自拿到不同的计数，所以没法一起绕过上限。`DAILY_CALL_LIMIT` 默认 2000，超出后返回 429，页面会提示改用离线的 drunk 演出者。**没绑 `DB` 时接口直接拒绝调用 Claude（fail closed）**；确实不想要上限，要显式设置 `ALLOW_UNCAPPED=1`。
- **共享记忆化（KV `STORE`，可选）**：只记住 `new_game`：同一个 seed、同一个难度只问 Claude 一次，所以同一个 seed 的开局对每个人都一样。其他函数每次调用都重新问（浏览器里同一局也不记），纯函数内部也可以掷骰子：遇到幻觉卡住时，再试一次就可能得到不同的答案。要记住哪些函数，改 `spec.js` 里的 `REMEMBERED`。
- **出入一致**：如果某个答案大到之后没法再发回服务器（比如 `moves` 超过一百万、棋盘有 17 行），服务器和浏览器都会拒收，所以一次幻觉不会让一局游戏卡死。
- **默认 `EFFORT=low`**：每一步更快，也更便宜。

建议再在 Cloudflare 后台的 Security → WAF → Rate limiting rules 里，给 `/api/fn/*` 加一条按 IP 的限速（比如每分钟 60 次），防止单个访客把一天的额度用完。

真正兜底的是 Anthropic Console 里给这个 key 设的月度消费上限。公开之前一定要设。

## 部署

```bash
cd web && npm install
```

```bash
npx wrangler login
```

创建计数用的 D1，把输出里的 `database_id` 填进 `wrangler.toml`：

```bash
npx wrangler d1 create postmodern-sudoku
```

（可选）创建做记忆化的 KV，把 id 填进 `wrangler.toml` 里被注释掉的 `[[kv_namespaces]]` 段，并取消注释：

```bash
npx wrangler kv namespace create STORE
```

```bash
npx wrangler pages project create postmodern-sudoku --production-branch main
```

```bash
npx wrangler pages secret put ANTHROPIC_API_KEY --project-name postmodern-sudoku
```

```bash
npm run deploy
```

部署完成后的地址是 `https://postmodern-sudoku.pages.dev`。模型、effort 和每日上限在 `wrangler.toml` 的 `[vars]` 里改。

也可以不用命令行：把仓库连到 Cloudflare Pages（Build command 留空，Build output directory 填 `web/public`，Root directory 填 `web`），然后在 Settings → Variables and Secrets 里加 `ANTHROPIC_API_KEY`，在 Bindings 里加 D1 `DB`（以及可选的 KV `STORE`）。

## 本地运行

不需要 key，服务器直接用纯函数内核来回答：

```bash
npm run dev
```

用真实的 Claude：把 `ANTHROPIC_API_KEY=...` 写进 `web/.dev.vars`（已经在 .gitignore 里）。本地会自动模拟 D1，然后：

```bash
npm run dev:claude
```

测试：

```bash
npm test
```
