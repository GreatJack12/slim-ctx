# slim-ctx

Cuts passing tests, progress bars, and filler out of command output so your AI coding agent only reads what matters — every error, file path, line number, and summary.

**[Try it live in your browser →](https://greatjack12.github.io/slim-ctx/)** · [Glama](https://glama.ai/mcp/servers/GreatJack12/slim-ctx) · Zero dependencies · Node 20+ · [MIT](./LICENSE)

[![slim-ctx MCP server](https://glama.ai/mcp/servers/GreatJack12/slim-ctx/badge)](https://glama.ai/mcp/servers/GreatJack12/slim-ctx)

![Before and after comparison showing slim-ctx cutting noisy pytest output from 2,254 tokens to 201 tokens while keeping the failure](./assets/side-by-side.jpg)

## Quick start

**1. Add to your AI tool** (auto-detects 18 tools: Claude Code, Claude Desktop, Cursor, Codex CLI, Gemini CLI, Antigravity, Copilot CLI, VS Code, Windsurf, OpenCode, Cline, Roo Code, Zed, LM Studio, Amazon Q):

```bash
npx github:GreatJack12/slim-ctx init
```

Restart your AI app afterward. This backs up any existing config to `.bak` and keeps your other MCP servers.

**2. Use from any terminal folder** *(optional)*:

```bash
npm install -g github:GreatJack12/slim-ctx
```

```bash
slim-ctx -- npm test       # wrap any command (keeps exit code; add --raw to skip)
slim-ctx stats --since 7 --json  # today and six previous UTC days, using daily counters recorded since upgrade
slim-ctx stats             # view local token savings (no telemetry)
slim-ctx expand --query <text>  # inspect omitted lines from the last run (or --lines 10-40)
slim-ctx doctor            # check detected AI tools, PATH, hook & updates
slim-ctx update            # check GitHub and update to the latest commit
```

You can also pipe straight into it: `docker logs api --tail 500 | slim-ctx`.

## Supported outputs

`pytest` · `cargo test` · `vitest` · `jest` · `node --test` · `go test` · `tsc` · `eslint` · `ruff` · `unity` / `dotnet` · `roblox` · `git log` · `git diff` · `git status` · `rg`/`grep` · Playwright snapshots · build logs · Docker build logs · GitHub Actions logs (`gh-actions`) · NDJSON logs · timestamped logs

GitHub Actions compression strips transport timestamps and folds only recognized clean runner metadata; custom, incomplete, nested and diagnostic groups remain readable.

*(Measured live on `slim-ctx`'s own `npm test` run: `444 → 43 tokens (-90.3%)`, exit `0`.)*

<details>
<summary>Installer options &amp; uninstall</summary>

```bash
npx github:GreatJack12/slim-ctx init --dry-run                     # preview edits first
npx github:GreatJack12/slim-ctx init --target claude-code,skill    # pick specific targets
npx github:GreatJack12/slim-ctx init --target claude-hook          # auto-wrap noisy Bash calls in Claude Code
npx github:GreatJack12/slim-ctx uninstall                          # remove from AI configs
```

Available `--target` values: `claude-code`, `claude-hook`, `claude-desktop`, `cursor`, `codex`, `gemini`, `antigravity`, `copilot`, `vscode`, `vscode-user`, `windsurf`, `opencode`, `cline`, `roo-code`, `zed`, `lmstudio`, `amazonq`, `skill`, `agy-skill`.
</details>

<details>
<summary>MCP tools &amp; manual config (if you skip <code>init</code>)</summary>

Tools exposed by the MCP server: `run_slim`, `compress_text`, `compress_file` (reads only the trailing chunk of large log files like Unity `Editor.log` or `%LOCALAPPDATA%\Roblox\logs\*.log` without loading the whole file into memory), `expand_output` (searches or slices omitted lines from the last 5 buffered runs), and `get_savings`.

```json
{
  "mcpServers": {
    "slim-ctx": {
      "command": "npx",
      "args": ["-y", "github:GreatJack12/slim-ctx", "--mcp"]
    }
  }
}
```

Or copy [`SKILL.md`](./SKILL.md) to `.claude/skills/slim-ctx/SKILL.md`.
</details>

<details>
<summary>All CLI flags</summary>

```text
-f, --format <fmt>   auto | pytest | cargo-test | js-test | go-test | lint | unity-dotnet | roblox | git-diff | git-log | git-status | search | snapshot | build | docker-build | gh-actions | json-lines | generic
--max-lines <n>      Soft line cap for generic fallback (default: 120)
--max-tokens <n>     Soft token cap for output, preserving diagnostics and summaries
--context <n>        Unchanged lines kept around git diff hunks (default: 2)
--quiet-on-pass      Keep only a passing command's final summary line
--no-stats           Omit the token-savings header line
--json               Output structured JSON { format, output, stats, exitCode }
--raw                Pass output through uncompressed
--since <days>       Show stats for the last N UTC days including today. Older lifetime totals have no daily history.
--reset              Clear saved local stats (with slim-ctx stats)
--query <text>       With expand: search the last raw output (2 lines of context)
--lines <a>-<b>      With expand: show raw lines a-b (max 200 per call)
--check              Check for updates without applying them
--hook               Claude Code PreToolUse Bash auto-wrap hook
--mcp                Start stdio MCP server
```
</details>

Use `slim-ctx --max-tokens 500 -- npm test` to limit the compressed body to about
500 tokens (estimated at four characters per token). The stats header stays
outside the budget. Diagnostics and summaries take priority and can exceed a
small cap. Omit the flag to keep the default output. The same positive integer
option is available as `maxTokens` in `compressOutput()`, `run_slim`, `compress_text`,
and `compress_file`.

## Development

```bash
npm test
npm run bench
```
