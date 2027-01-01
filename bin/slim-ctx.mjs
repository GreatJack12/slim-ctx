#!/usr/bin/env node
import { compressOutput, formatStatsLine, isValidTokenBudget } from '../src/compressor.js';
import { runCommand } from '../src/runner.js';
import { startMcpServer } from '../src/mcp.js';
import { runInstall, runUninstall } from '../src/installer.js';
import { formatStatsReport, loadStats, recordRun, resetStats } from '../src/stats.js';
import { checkForUpdate, getCachedUpdateInfo, performUpdate } from '../src/updater.js';
import { handlePreToolUseHook } from '../src/hook.js';
import { formatDoctorReport, runDoctor } from '../src/doctor.js';
import { expandRaw, loadLastRaw, parseLineRange, saveLastRaw } from '../src/expand.js';

function parseArgs(argv) {
  const opts = {
    subcommand: null,
    targets: [],
    dryRun: false,
    reset: false,
    checkOnly: false,
    format: 'auto',
    maxLines: 120,
    contextLines: 2,
    stats: true,
    json: false,
    raw: false,
    mcp: false,
    hook: false,
    help: false,
    query: null,
    lines: null,
    expandError: null,
    command: [],
  };

  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (afterDoubleDash) {
      opts.command.push(arg);
      continue;
    }
    if (i === 0 && ['init', 'install', 'uninstall', 'stats', 'update', 'doctor', 'expand'].includes(arg)) {
      opts.subcommand = arg === 'install' ? 'init' : arg;
      continue;
    }
    if (arg === '--') {
      afterDoubleDash = true;
    } else if (arg === '--mcp') {
      opts.mcp = true;
    } else if (arg === '--hook') {
      opts.hook = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--since') {
      const days = argv[++i];
      if (opts.subcommand !== 'stats' || !/^[1-9]\d*$/.test(days) || !Number.isSafeInteger(Number(days))) {
        throw new Error('stats --since requires a positive whole number of days');
      }
      opts.since = Number(days);
    } else if (arg === '--reset') {
      opts.reset = true;
    } else if (arg === '--check') {
      opts.checkOnly = true;
    } else if ((arg === '--target' || arg === '-t') && argv[i + 1]) {
      opts.targets.push(...argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean));
      i += 1;
    } else if (arg === '--quiet-on-pass') {
      opts.quietOnPass = true;
    } else if (arg === '--no-stats') {
      opts.stats = false;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--raw') {
      opts.raw = true;
    } else if ((arg === '-f' || arg === '--format') && argv[i + 1]) {
      opts.format = argv[i + 1];
      i += 1;
    } else if (arg === '--max-lines' && argv[i + 1]) {
      opts.maxLines = Number(argv[i + 1]) || 120;
      i += 1;
    } else if (arg === '--max-tokens') {
      opts.maxTokens = Number(argv[i + 1]);
      i += 1;
      if (!isValidTokenBudget(opts.maxTokens)) throw new Error('--max-tokens requires a positive integer');
    } else if (arg === '--context' && argv[i + 1]) {
      opts.contextLines = Math.max(0, Number(argv[i + 1]) || 2);
      i += 1;
    } else if (arg === '--query') {
      if (argv[i + 1] === undefined) opts.expandError = '--query needs a value';
      else { opts.query = argv[i + 1]; i += 1; }
    } else if (arg === '--lines') {
      if (argv[i + 1] === undefined) opts.expandError = '--lines needs a value like 10-40';
      else { opts.lines = argv[i + 1]; i += 1; }
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else {
      opts.command.push(arg);
    }
  }
  return opts;
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function printHelp() {
  console.log(`Usage:
  slim-ctx init [--dry-run] [--target <ids>]  Auto-install into detected AI tools
  slim-ctx uninstall [--dry-run]              Remove slim-ctx from AI tool configs
  slim-ctx stats [--json] [--since <days> | --reset]  Show local token savings
  slim-ctx doctor [--json]                    Check detected AI tools, PATH, hook & updates
  slim-ctx expand [--query <text>] [--lines <start>-<end>]  Inspect omitted lines from the last run
  slim-ctx update [--check] [--json]          Check GitHub and refresh cached copy
  slim-ctx [options] -- <command>             Run a command and compress its output
  <command> | slim-ctx [options]              Compress piped stdout/stderr
  slim-ctx --mcp                              Start zero-dep stdio MCP server
  slim-ctx --hook                             Claude Code PreToolUse Bash auto-wrap hook

Installer targets (--target):
  claude-code, claude-hook, claude-desktop, cursor, codex, gemini, antigravity,
  copilot, vscode, vscode-user, windsurf, opencode, cline, roo-code, zed,
  lmstudio, amazonq, skill, agy-skill

Options:
  -f, --format <fmt>   auto | pytest | cargo-test | js-test | go-test | lint | unity-dotnet | roblox | git-diff | git-log | git-status | search | snapshot | build | docker-build | gh-actions | json-lines | generic
  --max-lines <n>      Soft line cap for generic fallback (default: 120)
  --max-tokens <n>     Soft token cap for output, preserving diagnostics and summaries
  --context <n>        Unchanged lines kept around git diff hunks (default: 2)
--quiet-on-pass      Keep only a passing command's final summary line
--no-stats           Omit the token-savings header line
  --json               Output structured JSON { format, output, stats }
  --raw                Disable compression (pass output straight through)
  --dry-run            Preview config edits without writing files
  --check              Only check for updates without refreshing cache
  --reset              Reset saved local stats (with \`slim-ctx stats\`)
  --query <text>       With \`expand\`: search the last raw output (2 lines of context)
  --lines <a>-<b>      With \`expand\`: show raw lines a-b (max 200 per call)
  -h, --help           Show this help`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (opts.mcp) {
    startMcpServer();
    return;
  }
  if (opts.hook) {
    const raw = await readStdin();
    try {
      const payload = JSON.parse(raw);
      const out = handlePreToolUseHook(payload);
      if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
    } catch {
      // Never block a Claude Code tool call on malformed input.
    }
    process.exit(0);
  }
  if (opts.subcommand === 'init') {
    const { detected, results } = runInstall({ targetIds: opts.targets, dryRun: opts.dryRun });
    if (!detected) {
      console.log('No supported AI tool configs detected automatically.');
      console.log('Specify one explicitly, e.g.: slim-ctx init --target claude-code,cursor,skill');
      process.exit(0);
    }
    for (const r of results) {
      const detail = r.message ? ` (${r.message})` : '';
      console.log(`[${r.action}] ${r.name}: ${r.path}${detail}`);
    }
    console.log('\nRestart your AI app to pick up the new slim-ctx MCP server.');
    process.exit(0);
  }
  if (opts.subcommand === 'uninstall') {
    const { results } = runUninstall({ targetIds: opts.targets, dryRun: opts.dryRun });
    const changed = results.filter((r) => r.action !== 'not-found');
    if (changed.length === 0) {
      console.log('No slim-ctx entries found.');
    } else {
      for (const r of changed) console.log(`[${r.action}] ${r.name}: ${r.path}`);
    }
    process.exit(0);
  }

  if (opts.subcommand === 'expand') {
    let range = null;
    if (opts.lines !== null) {
      range = parseLineRange(opts.lines);
      if (!range) opts.expandError = `--lines must look like 10-40, got "${opts.lines}"`;
    }
    if (opts.expandError) {
      console.error(`slim-ctx expand: ${opts.expandError}`);
      process.exit(1);
    }
    const raw = loadLastRaw();
    if (raw === null) {
      console.error('No previous raw output saved yet. Run a command with `slim-ctx -- <cmd>` first, then `slim-ctx expand`.');
      process.exit(1);
    }
    console.log(expandRaw(raw, { query: opts.query, startLine: range?.startLine, endLine: range?.endLine }));
    process.exit(0);
  }
  if (opts.subcommand === 'doctor') {
    const report = runDoctor();
    console.log(opts.json ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
    process.exit(0);
  }
  if (opts.subcommand === 'stats') {
    if (opts.reset && opts.since) throw new Error('Cannot combine --since with --reset');
    if (opts.reset) {
      resetStats();
      console.log('Local slim-ctx stats reset.');
      process.exit(0);
    }
    const stats = loadStats(opts.since);
    if (opts.json) {
      console.log(JSON.stringify(stats, null, 2));
    } else {
      console.log(formatStatsReport(stats));
      const upd = getCachedUpdateInfo();
      if (upd.updateAvailable) {
        console.log(`\nUpdate available: ${upd.localShortSha || 'local'} -> ${upd.remoteShortSha}. Run \`slim-ctx update\`.`);
      }
    }
    process.exit(0);
  }
  if (opts.subcommand === 'update') {
    if (opts.checkOnly) {
      const info = await checkForUpdate({ force: true });
      if (opts.json) {
        console.log(JSON.stringify(info, null, 2));
      } else if (info.updateAvailable) {
        console.log(`Update available: ${info.localShortSha || 'local'} -> ${info.remoteShortSha}${info.remoteMessage ? ` (${info.remoteMessage})` : ''}`);
        console.log('Run `slim-ctx update` to refresh.');
      } else if (info.ok) {
        console.log(`Up to date with GitHub main (${info.remoteShortSha}).`);
      } else {
        console.log(`Could not check for updates: ${info.error}`);
      }
      process.exit(info.ok ? 0 : 1);
    }
    const result = await performUpdate();
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(result.message);
    }
    process.exit(result.ok ? 0 : 1);
  }

  let rawOutput = '';
  let exitCode = null;

  if (opts.command.length > 0) {
    const run = await runCommand(opts.command);
    rawOutput = run.output;
    exitCode = run.exitCode;
  } else {
    rawOutput = await readStdin();
    if (!rawOutput) {
      printHelp();
      process.exit(1);
    }
  }

  saveLastRaw(rawOutput);

  if (opts.raw) {
    process.stdout.write(rawOutput);
    process.exit(exitCode ?? 0);
  }

  const result = compressOutput(rawOutput, {
    format: opts.format,
    maxLines: opts.maxLines,
    maxTokens: opts.maxTokens,
    contextLines: opts.contextLines,
    quietOnPass: opts.quietOnPass,
    exitCode,
  });
  recordRun(result);

  if (opts.json) {
    console.log(JSON.stringify({ ...result, exitCode }, null, 2));
  } else {
    if (opts.stats) {
      console.log(formatStatsLine(result, exitCode));
    }
    if (result.output) {
      console.log(result.output);
    }
  }

  process.exit(exitCode ?? 0);
}

main().catch((err) => {
  console.error(`slim-ctx: ${err.message}`);
  process.exit(1);
});
