<div align="center">

# slim-ctx

**Keep the error. Drop the rest.**

Cuts passing tests, progress bars, and repetitive filler from command output so your AI coding agent only reads what matters — every error, file path, line number, and summary.

[Live Playground](https://greatjack12.github.io/slim-ctx/) · [Releases](https://github.com/GreatJack12/slim-ctx/releases) · [Glama](https://glama.ai/mcp/servers/GreatJack12/slim-ctx) · [Contributing](./CONTRIBUTING.md)

[![Release](https://img.shields.io/github/v/release/GreatJack12/slim-ctx?style=flat-square&color=22c55e)](https://github.com/GreatJack12/slim-ctx/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/GreatJack12/slim-ctx/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/GreatJack12/slim-ctx/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](./LICENSE)
[![Node 20+](https://img.shields.io/badge/node-%E2%89%A520-339933?style=flat-square)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-18181b?style=flat-square)](./package.json)
[![Glama](https://glama.ai/mcp/servers/GreatJack12/slim-ctx/badge)](https://glama.ai/mcp/servers/GreatJack12/slim-ctx)

</div>

<p align="center">
  <img src="./assets/side-by-side.svg" alt="Before and after comparison showing slim-ctx cutting noisy pytest output from 2,254 tokens to 201 tokens while keeping the failure" width="100%" />
</p>

## Why slim-ctx

- **Zero dependencies, local-only** — pure Node 20+ ESM with no external runtime packages and no telemetry.
- **Exact failure preservation** — keeps every error, warning, stack frame header, file path, line number, exit code, and summary.
- **Never loses omitted context** — buffers raw output so you or your agent can inspect any skipped line with `slim-ctx expand` or MCP `expand_output`.

*(Measured live on `slim-ctx`'s own `npm test` run: `444 → 43 tokens (-90.3%)`, exit `0`.)*

## Quick start

### 1. Connect your AI tool

Auto-detects and configures 18 tools (Claude Code, Claude Desktop, Cursor, Codex CLI, Gemini CLI, Antigravity, Copilot CLI, VS Code, Windsurf, OpenCode, Cline, Roo Code, Zed, LM Studio, Amazon Q):

```bash
npx github:GreatJack12/slim-ctx init
```

Restart your AI app afterward. Existing configs are backed up to `.bak`, and other MCP servers are left untouched.

### 2. Use from any terminal *(optional)*

```bash
npm install -g github:GreatJack12/slim-ctx
```

```bash
slim-ctx -- npm test                 # wrap any command (keeps exit code; --raw to skip)
docker logs api --tail 500 | slim-ctx  # compress piped stdout/stderr
slim-ctx --file Editor.log             # compress only the tail of a large log file
slim-ctx expand --query "Error"        # inspect omitted lines from the last run (or --lines 10-40)
slim-ctx stats --since 7               # view local token savings (supports --json, --csv, --format)
slim-ctx doctor                        # check detected AI tools, PATH, hook & updates
slim-ctx update                        # check GitHub and update to the latest commit
```

## Supported outputs

| Category | Formats |
| --- | --- |
| **Test runners** | `pytest` (includes pytest-cov and standalone coverage.py tables) · `cargo-test` · `js-test` (`vitest`, `jest`, `node --test`, Bun, Deno) · `playwright-test` · `cypress` · `go-test` · `elixir` (ExUnit) |
| **Builds & bundlers** | `build` (Gradle, Maven, package installs) · `bundler` (webpack, esbuild) · `zig` · `unity-dotnet` · `bazel` · `docker-build` |
| **Infrastructure & CI** | `terraform` (Terraform & OpenTofu plans) · `gh-actions` (GitHub Actions) · `dbt` (`dbt run` / `dbt test`) · `load-test` (`k6`, `wrk`) |
| **Git & code** | `git-diff` · `git-log` · `git-status` · `git-transfer` (`clone`/`fetch`/`push --progress`) · `search` (`rg`/`grep`) · `lint` (`tsc`, `eslint`, `ruff`, Prettier, Biome) |
| **Logs, traces & UI** | `python-traceback` (folds 4+ `site-packages`/`dist-packages` frames) · `json-lines` (NDJSON) · `roblox` · `snapshot` (Playwright accessibility) · `curl-verbose` · `security-scan` (Semgrep, Bandit) · `generic` |

- **Terraform / OpenTofu** folds pre-plan refresh/read status and simple unchanged scalar attributes while keeping every resource action, sensitive notice, and diagnostic — even under `--max-tokens` or `--quiet-on-pass`.
- **GitHub Actions** strips transport timestamps and folds only recognized clean runner metadata; custom, incomplete, nested, and diagnostic groups remain readable.
- **Git transfer** folds numeric object progress while retaining final phase summaries, remote messages, rejected refs, and diagnostics.
- **Python tracebacks** collapse runs of 4+ consecutive `site-packages` or `dist-packages` frames into one line while keeping the first and last calls in full.

## Controls & safety

```bash
slim-ctx --redact -- npm test                  # mask common tokens/keys before compression & storage
slim-ctx --keep-pattern "AUDIT" -- app         # always preserve raw lines matching regex (repeatable)
slim-ctx --drop-pattern "^GET /healthz" -- app # strip noisy lines except errors & keep-patterns
slim-ctx --max-tokens 500 -- npm test          # soft token cap (~4 chars/tok); diagnostics take priority
slim-ctx --timeout 300000 -- npm test          # wrapped command timeout in ms (0 disables; exit 124)
slim-ctx --stats-only -- npm test              # print only the savings line (or JSON without output)
```

> **Note on `--redact`:** Opt-in best-effort filtering (also available via `redact: true` in `compressOutput()` and MCP tools). Strips ANSI styling and masks common bearer tokens, GitHub tokens, `sk-` keys, AWS `AKIA` access key IDs, passwords in connection URLs (`postgres://`, `mysql://`, `redis://`, `mongodb://`, `amqp://`), and `password=`, `secret=`, or `api_key=` values before compression, `--raw` output, and `last-run.txt` / MCP history. Short, unfamiliar, encoded, or multiline secrets may remain — inspect sensitive logs before sharing.

## MCP server

| Tool | Description |
| --- | --- |
| `run_slim` | Run a shell command and return compressed output (supports `cwd`, `format`, `redact`, `maxLines`, `maxTokens`, `timeoutMs`). |
| `compress_text` | Compress already-captured logs, diffs, or stack traces without running a command. |
| `compress_file` | Read and compress only the trailing lines of a large log file (e.g. Unity `Editor.log`, Roblox logs). |
| `expand_output` | Search or slice omitted lines from the last 5 buffered runs; `listRuns: true` lists IDs, sizes, and labels without raw text. |
| `get_savings` | Return aggregate local token-savings totals. |

<details>
<summary>Manual MCP config &amp; disabling shell execution</summary>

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

To disable shell commands over MCP, add `"env": { "SLIM_CTX_DISABLE_RUN": "1" }` alongside `"args"` and restart your MCP host. This hides `run_slim` from `tools/list` and rejects direct calls while keeping the other four tools available.

Or copy [`SKILL.md`](./SKILL.md) to `.claude/skills/slim-ctx/SKILL.md`.
</details>

<details>
<summary>Installer options &amp; uninstall</summary>

```bash
npx github:GreatJack12/slim-ctx init --dry-run                  # preview edits first
npx github:GreatJack12/slim-ctx init --target claude-code,skill # pick specific targets
npx github:GreatJack12/slim-ctx init --target claude-hook       # auto-wrap noisy Bash calls in Claude Code
npx github:GreatJack12/slim-ctx uninstall                       # remove from AI configs
```

Available `--target` values: `claude-code`, `claude-hook`, `claude-desktop`, `cursor`, `codex`, `gemini`, `antigravity`, `copilot`, `vscode`, `vscode-user`, `windsurf`, `opencode`, `cline`, `roo-code`, `zed`, `lmstudio`, `amazonq`, `skill`, `agy-skill`.
</details>

<details>
<summary>All CLI flags</summary>

```text
-f, --format <fmt>   auto | pytest | python-traceback | cargo-test | js-test | playwright-test | cypress | zig | elixir | curl-verbose | go-test | lint | unity-dotnet | roblox | git-diff | git-log | git-status | git-transfer | search | snapshot | build | docker-build | gh-actions | bazel | bundler | load-test | dbt | terraform | security-scan | json-lines | generic
--max-lines <n>      Soft line cap for generic fallback (default: 120)
--max-tokens <n>     Soft token cap for output, preserving diagnostics and summaries
--timeout <ms>       Wrapped command timeout in milliseconds (default: 120000, 0 disables)
--file <path>        Compress a log file instead of a command or stdin (reads only the tail)
--tail-lines <n>     With --file: number of trailing lines to read (default: 4000)
--context <n>        Unchanged lines kept around git diff hunks (default: 2)
--keep-pattern <re>  Always keep raw lines matching this regex (repeatable)
--drop-pattern <re>  Drop raw lines matching this regex, except error lines (repeatable)
--no-stats           Omit the token-savings header line
--stats-only         Print only the token-savings line (with --json: stats without the output)
--json               Output structured JSON { format, output, stats, exitCode }
--redact             Mask common secrets before compression and storage
--raw                Pass output through uncompressed
--quiet-on-pass      Keep only the concise summary when a clean command passes
--since <days>       Show stats for the last N UTC days including today (with slim-ctx stats)
--csv                Export daily stats buckets as CSV (with slim-ctx stats)
--reset              Clear saved local stats (with slim-ctx stats)
--query <text>       With expand: search the last raw output (2 lines of context)
--regex              With expand: treat --query as a regular expression
--lines <a>-<b>      With expand: show raw lines a-b (max 200 per call)
--check              Check for updates without applying them
--hook               Claude Code PreToolUse Bash auto-wrap hook
--mcp                Start stdio MCP server
```
</details>

<details>
<summary>Shell tab completion (Bash, Zsh, Fish, PowerShell)</summary>

Generation only prints the script; it never edits your shell config or runs commands.

```bash
# Bash
source <(slim-ctx completions bash)

# Zsh (after compinit)
source <(slim-ctx completions zsh)
```

```fish
slim-ctx completions fish | source
```

```powershell
slim-ctx completions pwsh > slim-ctx-completions.ps1
. ./slim-ctx-completions.ps1
```
</details>

## Development

```bash
npm test      # run all 132 unit & CLI tests (Node 20+)
npm run bench # regenerate benchmark summary across fixtures
```

See [CONTRIBUTING.md](./CONTRIBUTING.md), [SECURITY.md](./SECURITY.md), [ACCESSIBILITY.md](./ACCESSIBILITY.md), and [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md). Licensed under [MIT](./LICENSE).
