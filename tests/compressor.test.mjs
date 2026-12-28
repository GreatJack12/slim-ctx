import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanTerminalText, compressOutput } from '../src/compressor.js';
import { handleRpcMessage } from '../src/mcp.js';
import { buildFixtures } from '../scripts/benchmark.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = resolve(ROOT, 'bin/slim-ctx.mjs');

test('cleanTerminalText strips ANSI codes and collapses CR progress bars', () => {
  const raw = '\x1b[32mDownloading\x1b[0m\r10%\r50%\r100% done\nnext line';
  assert.equal(cleanTerminalText(raw), '100% done\nnext line');
});

test('compresses pytest output by >80% while preserving exact failure and summary', () => {
  const f = buildFixtures().find((x) => x.name.startsWith('pytest'));
  const res = compressOutput(f.raw);
  assert.equal(res.format, 'pytest');
  assert.ok(res.stats.savedPct > 80, `expected >80% saved, got ${res.stats.savedPct}%`);
  assert.match(res.output, /tests\/auth\/test_token\.py:84/);
  assert.match(res.output, /AssertionError: assert 200 == 401/);
  assert.match(res.output, /1 failed, 120 passed/);
  assert.doesNotMatch(res.output, /test_case_50 PASSED/);
});

test('compresses cargo test output while keeping panic file:line and compiling count', () => {
  const f = buildFixtures().find((x) => x.name.startsWith('cargo test'));
  const res = compressOutput(f.raw);
  assert.equal(res.format, 'cargo-test');
  assert.ok(res.stats.savedPct > 75);
  assert.match(res.output, /src\/colors\.rs:142:9/);
  assert.match(res.output, /140 passed; 1 failed/);
  assert.match(res.output, /compiling\/downloading lines omitted/);
});

test('compresses vitest output while keeping assertion failure and totals', () => {
  const f = buildFixtures().find((x) => x.name.startsWith('vitest'));
  const res = compressOutput(f.raw);
  assert.equal(res.format, 'js-test');
  assert.ok(res.stats.savedPct > 70);
  assert.match(res.output, /AssertionError: expected "\/login"/);
  assert.match(res.output, /1 failed \| 80 passed/);
});

test('compacts Bun passing tests while preserving mixed failure details', () => {
  const failure = [
    '(fail) validates expired token [2.00ms]',
    'error: expect(received).toBe(expected)',
    'Expected: 401',
    'Received: 200',
    '    at tests/auth.test.ts:42:18',
  ];
  const raw = [
    'bun test v1.2.0',
    'tests/auth.test.ts:',
    ...Array.from({ length: 80 }, (_, i) => `(pass) accepts valid token ${i} [1.00ms]`),
    ...failure,
    ...Array.from({ length: 80 }, (_, i) => `(pass) refreshes valid token ${i} [1.00ms]`),
    ' 160 pass',
    ' 1 fail',
    ' 161 expect() calls',
    'Ran 161 tests across 1 file. [190.00ms]',
  ].join('\n');
  const res = compressOutput(raw);
  for (const line of failure) assert.ok(res.output.includes(line), `missing: ${line}`);
  assert.ok(res.output.includes(' 160 pass'));
  assert.ok(res.output.includes(' 1 fail'));
  assert.ok(res.output.includes('Ran 161 tests across 1 file. [190.00ms]'));
  assert.doesNotMatch(res.output, /accepts valid token 40/);
  assert.doesNotMatch(res.output, /refreshes valid token 40/);
});

test('compacts Deno passing tests while preserving mixed failure details', () => {
  const failure = [
    'rejects expired token ... FAILED (2ms)',
    ' ERRORS ',
    'error: AssertionError: Values are not equal.',
    '    actual: 200',
    '    actual output ... ok (1ms)',
    'actual output ... ok (1ms)',
    '  expected: 401',
    '    at file:///workspace/tests/auth_test.ts:42:9',
  ];
  const raw = [
    'running 41 tests from ./tests/auth_test.ts',
    '------- pre-test output -------',
    'pre-test output ... ok (1ms)',
    '    pre-test detail ... ok (1ms)',
    '----- output end -----',
    ...Array.from({ length: 20 }, (_, i) => `accepts valid token ${i} ... ok (1ms)`),
    failure[0],
    '------- output -------',
    'test output ... ok (1ms)',
    '    test detail ... ok (1ms)',
    '----- output end -----',
    ...Array.from({ length: 20 }, (_, i) => `refreshes valid token ${i} ... ok (1ms)`),
    '------- post-test output -------',
    'post-test output ... ok (1ms)',
    '    post-test detail ... ok (1ms)',
    '----- output end -----',
    ...failure.slice(1),
    ' FAILURES ',
    '    rejects expired token => ./tests/auth_test.ts:42:9',
    'FAILED | 40 passed | 1 failed (50ms)',
    'error: Test failed',
  ].join('\n');
  const res = compressOutput(raw);
  for (const line of failure) assert.ok(res.output.includes(line), `missing: ${line}`);
  for (const line of ['pre-test output ... ok (1ms)', '    pre-test detail ... ok (1ms)',
    'test output ... ok (1ms)', '    test detail ... ok (1ms)',
    'post-test output ... ok (1ms)', '    post-test detail ... ok (1ms)']) {
    assert.ok(res.output.includes(line), `missing: ${line}`);
  }
  assert.ok(res.output.includes('    rejects expired token => ./tests/auth_test.ts:42:9'));
  assert.ok(res.output.includes('FAILED | 40 passed | 1 failed (50ms)'));
  assert.ok(res.output.includes('error: Test failed'));
  assert.doesNotMatch(res.output, /accepts valid token 10/);
  assert.doesNotMatch(res.output, /refreshes valid token 10/);
});

test('preserves mypy diagnostics and final summary', () => {
  const diagnostics = [
    'src/auth.py:42: error: Incompatible return value type (got "str", expected "int")  [return-value]',
    'src/api.py:17: error: Argument 1 has incompatible type "None"; expected "str"  [arg-type]',
  ];
  const summary = 'Found 2 errors in 2 files (checked 20 source files)';
  const res = compressOutput([...diagnostics, summary].join('\n'));
  for (const line of diagnostics) assert.ok(res.output.includes(line), `missing: ${line}`);
  assert.ok(res.output.includes(summary));
});

test('compresses git log into 1-line commit summaries', () => {
  const f = buildFixtures().find((x) => x.name.startsWith('git log'));
  const res = compressOutput(f.raw);
  assert.equal(res.format, 'git-log');
  assert.ok(res.stats.savedPct > 65);
  assert.match(res.output, /fix\(core\): handle edge case #200/);
  assert.equal(res.output.split('\n').length, 30);
});

test('compresses git diff context while keeping every changed line', () => {
  const f = buildFixtures().find((x) => x.name.startsWith('git diff'));
  const res = compressOutput(f.raw);
  assert.equal(res.format, 'git-diff');
  assert.ok(res.stats.savedPct > 65);
  assert.match(res.output, /\- const timeout = 5000;/);
  assert.match(res.output, /\+ const timeout = config\.timeoutMs \?\? 10000;/);
  assert.match(res.output, /unchanged context lines/);
});

test('compresses NDJSON logs while preserving warn and error lines', () => {
  const f = buildFixtures().find((x) => x.name.startsWith('NDJSON'));
  const res = compressOutput(f.raw);
  assert.equal(res.format, 'json-lines');
  assert.ok(res.stats.savedPct > 90);
  assert.match(res.output, /\[info\] healthcheck ok \(×180\)/);
  assert.match(res.output, /database pool exhausted/);
  assert.match(res.output, /retrying upstream webhook/);
});

test('compresses go test output while keeping failure details and package summary', () => {
  const f = buildFixtures().find((x) => x.name.startsWith('go test'));
  const res = compressOutput(f.raw);
  assert.equal(res.format, 'go-test');
  assert.ok(res.stats.savedPct > 75, `expected >75% saved, got ${res.stats.savedPct}%`);
  assert.match(res.output, /TestTokenRefreshExpired/);
  assert.match(res.output, /token_test\.go:64: expected status 401, got 200/);
  assert.match(res.output, /FAIL\tgithub\.com\/example\/api\/auth/);
  assert.doesNotMatch(res.output, /TestServiceHandler_40/);
});

test('compresses tsc, eslint, and ruff lint output while keeping every diagnostic', () => {
  const tsc = [
    'Checking tsconfig.json',
    'src/auth.ts(18,5): error TS2322: Type "string" is not assignable to type "number".',
    'src/api.ts(42,10): error TS2345: Argument of type "null" is not assignable.',
    '',
    'Found 2 errors in 2 files.',
  ].join('\n');
  const tscRes = compressOutput(tsc);
  assert.equal(tscRes.format, 'lint');
  assert.match(tscRes.output, /error TS2322/);
  assert.match(tscRes.output, /error TS2345/);
  assert.match(tscRes.output, /Found 2 errors in 2 files/);

  const eslint = buildFixtures().find((x) => x.name.startsWith('eslint'));
  const eslintRes = compressOutput(eslint.raw);
  assert.equal(eslintRes.format, 'lint');
  assert.ok(eslintRes.stats.savedPct > 55, `expected >55% saved, got ${eslintRes.stats.savedPct}%`);
  assert.match(eslintRes.output, /src\/api\/client\.ts/);
  assert.match(eslintRes.output, /@typescript-eslint\/no-explicit-any/);
  assert.match(eslintRes.output, /✖ 2 problems/);
  assert.doesNotMatch(eslintRes.output, /panel_10\.ts/);

  const ruff = [
    'Checking src/',
    'src/app.py:12:1: F401 `os` imported but unused',
    'src/app.py:29:5: E501 Line too long (104 > 88)',
    'Found 2 errors.',
  ].join('\n');
  const ruffRes = compressOutput(ruff);
  assert.equal(ruffRes.format, 'lint');
  assert.match(ruffRes.output, /F401/);
  assert.match(ruffRes.output, /E501/);
  assert.match(ruffRes.output, /Found 2 errors\./);
});

test('compresses Unity Editor.log and dotnet build output while preserving CS errors and filename lines', () => {
  const unity = [
    'Mono path[0] = "C:/Unity/Editor/Data/Managed"',
    'Initialize engine version: 6000.0.1f1',
    ...Array.from({ length: 40 }, (_, i) => `Start importing Assets/Textures/tex_${i}.png using Guid(abc${i})`),
    'Assets/Scripts/Player.cs(42,13): error CS0103: The name "jumpForce" does not exist in the current context',
    'NullReferenceException: Object reference not set to an instance of an object',
    '(Filename: Assets/Scripts/Player.cs Line: 55)',
    'Build FAILED.',
  ].join('\n');
  const res = compressOutput(unity);
  assert.equal(res.format, 'unity-dotnet');
  assert.ok(res.stats.savedPct > 60, `expected >60% saved, got ${res.stats.savedPct}%`);
  assert.match(res.output, /error CS0103/);
  assert.match(res.output, /NullReferenceException/);
  assert.match(res.output, /Assets\/Scripts\/Player\.cs Line: 55/);
  assert.match(res.output, /Build FAILED\./);
  assert.doesNotMatch(res.output, /tex_20\.png/);
});

test('generic fallback collapses repeated info lines with different timestamps while keeping errors', () => {
  const log = [
    ...Array.from({ length: 30 }, (_, i) => `2026-12-26T12:00:${String(i).padStart(2, '0')}Z INFO healthcheck ok`),
    '2026-12-26T12:00:31Z ERROR database connection refused',
    '2026-12-26T12:00:32Z INFO healthcheck ok',
  ].join('\n');
  const res = compressOutput(log);
  assert.equal(res.format, 'generic');
  assert.match(res.output, /similar lines with different timestamps omitted/);
  assert.match(res.output, /database connection refused/);
});

test('compresses git status by stripping instructional hints and grouping sections', () => {
  const status = [
    'On branch main',
    "Your branch is ahead of 'origin/main' by 1 commit.",
    '  (use "git push" to publish your local commits)',
    '',
    'Changes to be committed:',
    '  (use "git restore --staged <file>..." to unstage)',
    '\tmodified:   src/app.js',
    '',
    'Changes not staged for commit:',
    '  (use "git add <file>..." to update what will be committed)',
    '  (use "git restore <file>..." to discard changes in working directory)',
    '\tmodified:   README.md',
    '',
    'Untracked files:',
    '  (use "git add <file>..." to include in what will be committed)',
    ...Array.from({ length: 20 }, (_, i) => `\ttmp/artifact_${i}.log`),
  ].join('\n');
  const res = compressOutput(status);
  assert.equal(res.format, 'git-status');
  assert.match(res.output, /Staged \(1\):/);
  assert.match(res.output, /Modified \(1\):/);
  assert.match(res.output, /Untracked \(20\):/);
  assert.match(res.output, /more untracked entries omitted/);
  assert.doesNotMatch(res.output, /use "git add/);
});

test('compresses rg/grep search output by grouping by file and truncating minified lines', () => {
  const lines = [
    ...Array.from({ length: 14 }, (_, i) => `src/components/dashboard/panel.tsx:${i + 10}:  const token = getValue(${i});`),
    `dist/bundle.min.js:1:${'a=b;'.repeat(120)}`,
  ].join('\n');
  const res = compressOutput(lines);
  assert.equal(res.format, 'search');
  assert.ok(res.stats.savedPct > 45, `expected >45% saved, got ${res.stats.savedPct}%`);
  assert.match(res.output, /src\/components\/dashboard\/panel\.tsx \(14\)/);
  assert.match(res.output, /4 more matches in this file omitted/);
  assert.match(res.output, /minified\/long line truncated/);
});

test('compresses Playwright accessibility snapshots while preserving interactive refs and labels', () => {
  const snap = [
    '- document [ref=e1]:',
    ...Array.from({ length: 30 }, (_, i) => `  - generic [ref=e${i + 2}]:`),
    '  - navigation [ref=e50]:',
    '    - link "Sign in" [ref=e51] [cursor=pointer]:',
    '      - /url: https://example.com/login?utm_source=newsletter&utm_campaign=very_long_tracking_id',
    '  - button "Submit order" [ref=e52] [cursor=pointer]',
  ].join('\n');
  const res = compressOutput(snap);
  assert.equal(res.format, 'snapshot');
  assert.ok(res.stats.savedPct > 55, `expected >55% saved, got ${res.stats.savedPct}%`);
  assert.match(res.output, /link "Sign in" \[ref=e51\]/);
  assert.match(res.output, /button "Submit order" \[ref=e52\]/);
  assert.match(res.output, /empty wrapper nodes omitted/);
  assert.doesNotMatch(res.output, /utm_campaign/);
});

test('CLI preserves piped compression and JSON output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slim-ctx-cli-'));
  try {
    const sample = Array.from({ length: 40 }, () => 'info ok').join('\n') + '\nERROR: boom at app.js:9\n';
    const out = execFileSync(process.execPath, [BIN, '--json'], {
      input: sample,
      encoding: 'utf8',
      env: { ...process.env, SLIM_CTX_STATS_PATH: join(dir, 'stats.json') },
    });
    const parsed = JSON.parse(out);
    assert.match(parsed.output, /ERROR: boom at app\.js:9/);
    assert.match(parsed.output, /repeated 39 more times/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compresses Roblox FLog and Studio Output while preserving Stack Begin/End and script errors', () => {
  const robloxLog = [
    ...Array.from({ length: 40 }, (_, i) => `2026-12-26T20:10:${String(i).padStart(2, '0')}.123Z,1.${i},2954,6 [FLog::LocalStorage] Save key=${i}`),
    ...Array.from({ length: 20 }, () => '2026-12-26T20:11:00.000Z,20.0,2954,6 [FLog::Output] Heartbeat tick'),
    '2026-12-26T20:11:01.000Z,21.0,2954,6 [FLog::Error] ReplicatedStorage.Combat.Hitbox:42: attempt to index nil with "Health"',
    'Stack Begin',
    "Script 'ReplicatedStorage.Combat.Hitbox', Line 42 - function applyDamage",
    "Script 'ServerScriptService.GameLoop', Line 118",
    'Stack End',
    "Infinite yield possible on 'Workspace.Arena:WaitForChild(\"SpawnPad\")'",
  ].join('\n');
  const res = compressOutput(robloxLog);
  assert.equal(res.format, 'roblox');
  assert.ok(res.stats.savedPct > 75, `expected >75% saved, got ${res.stats.savedPct}%`);
  assert.match(res.output, /internal FLog lines omitted/);
  assert.match(res.output, /Heartbeat tick \(×20\)/);
  assert.match(res.output, /attempt to index nil with "Health"/);
  assert.match(res.output, /Stack Begin/);
  assert.match(res.output, /Script 'ReplicatedStorage\.Combat\.Hitbox', Line 42/);
  assert.match(res.output, /Stack End/);
  assert.match(res.output, /Infinite yield possible/);
});

test('MCP server responds to initialize, tools/list, compress_text, compress_file, and get_savings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slim-ctx-mcp-'));
  const prev = process.env.SLIM_CTX_STATS_PATH;
  process.env.SLIM_CTX_STATS_PATH = join(dir, 'stats.json');
  try {
    const init = await handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.result.serverInfo.name, 'slim-ctx');

    const list = await handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual(
      list.result.tools.map((t) => t.name),
      ['run_slim', 'compress_text', 'compress_file', 'expand_output', 'get_savings'],
    );

    const call = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'compress_text',
        arguments: { text: `${'ok\n'.repeat(30)}ERROR: failed at main.py:12` },
      },
    });
    assert.match(call.result.content[0].text, /ERROR: failed at main\.py:12/);
    assert.match(call.result.content[0].text, /repeated 29 more times/);

    const logFile = join(dir, 'studio.log');
    writeFileSync(
      logFile,
      [
        ...Array.from({ length: 20 }, (_, i) => `2026-12-26T20:10:00.000Z,1.${i},12,6 [FLog::Graphics] frame ${i}`),
        '2026-12-26T20:10:05.000Z,5.0,12,6 [FLog::Error] ServerScriptService.Main:10: boom',
      ].join('\n'),
    );
    const fileCall = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'compress_file', arguments: { path: logFile } },
    });
    assert.equal(fileCall.result.isError, undefined);
    assert.match(fileCall.result.content[0].text, /\[slim-ctx:roblox\]/);
    assert.match(fileCall.result.content[0].text, /ServerScriptService\.Main:10: boom/);

    const missing = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'compress_file', arguments: { path: join(dir, 'missing.log') } },
    });
    assert.equal(missing.result.isError, true);

    const savings = await handleRpcMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'get_savings', arguments: {} },
    });
    assert.match(savings.result.content[0].text, /slim-ctx local stats \(2 runs\)/);
  } finally {
    if (prev === undefined) delete process.env.SLIM_CTX_STATS_PATH;
    else process.env.SLIM_CTX_STATS_PATH = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
