import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanTerminalText, compressOutput, estimateTokens, redactSecrets } from '../src/compressor.js';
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

test('Gradle drops only completed task noise and keeps failing test output', () => {
  const keep = [
    '> Task :app:compileKotlin',
    'w: src/Main.kt:11:8: unused variable',
    '> Task :app:test FAILED',
    'CacheTest > expires FAILED',
    '    java.lang.AssertionError at CacheTest.java:42',
    'FAILURE: Build failed with an exception.',
    '* What went wrong:',
    "Execution failed for task ':app:test'.",
    'BUILD FAILED in 2s',
    '3 actionable tasks: 1 executed, 2 up-to-date',
  ];
  const raw = [
    '> Task :app:classes UP-TO-DATE',
    '> Task :app:processResources NO-SOURCE',
    ...keep,
  ].join('\n');
  const result = compressOutput(raw);
  assert.equal(result.format, 'build');
  assert.equal(result.output.split('\n').length, keep.length + 1);
  assert.deepEqual(result.output.split('\n').slice(1), keep);
  assert.match(result.output, /^\.\.\. \(2 .*omitted\)/);
});

test('Maven folds transfers but keeps warnings, compiler errors and the build summary', () => {
  const keep = [
    '[INFO] Downloaded with a warning: checksum mismatch',
    '[WARNING] src/App.java:[2,3] deprecated method',
    '[ERROR] src/App.java:[4,9] cannot find symbol',
    '    at org.example.App.main(App.java:4)',
    '[INFO] BUILD FAILURE',
    '[INFO] Total time: 0.3 s',
  ];
  const raw = [
    '[INFO] Downloading from central: https://example.org/lib.jar',
    '[INFO] Downloaded from central: https://example.org/lib.jar (12 kB at 50 kB/s)',
    ...keep,
  ].join('\n');
  const result = compressOutput(raw);
  assert.equal(result.format, 'build');
  assert.match(result.output, /^\.\.\. \(2 .*omitted\)/);
  assert.deepEqual(result.output.split('\n').slice(1), keep);
});

test('build keeps successful summaries and task lines with a diagnostic suffix', () => {
  const raw = [
    '> Task :app:test UP-TO-DATE warning: check config',
    'BUILD SUCCESSFUL in 1s',
    '[INFO] BUILD SUCCESS',
  ].join('\n');
  assert.equal(compressOutput(raw, { format: 'build' }).output, raw);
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

test('token budget trims a wide line without changing uncapped output', () => {
  const raw = 'progress '.repeat(500) + 'done';
  const full = compressOutput(raw);
  assert.equal(full.output, raw);
  assert.deepEqual(compressOutput(raw, { maxTokens: full.stats.slimTokens }), full);
  const small = compressOutput(raw, { maxTokens: 20 });
  assert.match(small.output, /^progress .*\.\.\.$/);
  assert.equal(small.stats.slimTokens, estimateTokens(small.output));
  assert.ok(small.stats.slimTokens <= 20);
  assert.equal(compressOutput(raw, { maxTokens: 1 }).stats.slimTokens, 1);
  assert.equal(compressOutput('😀😀😀', { maxTokens: 1 }).output, '...');
  assert.throws(() => compressOutput(raw, { maxTokens: 0 }), /positive integer/);
});

test('token budget reserves diagnostics and totals even in the middle of long output', () => {
  const diagnostics = ['WARN: check input', 'TypeError: bad value', '    at read (src/io.js:4:7)', 'Tests: 1 failed'];
  const noise = Array.from({ length: 30 }, (_, i) => 'reading file ' + i);
  const raw = [...noise, ...diagnostics, ...noise].join('\n');
  const options = { format: 'generic', maxLines: 10 };
  const res = compressOutput(raw, { ...options, maxTokens: 28 });
  assert.ok(res.stats.slimTokens <= 28);
  assert.ok(res.output.includes(diagnostics.join('\n')));
  assert.equal(res.stats.slimLines, res.output.split('\n').length);
  const tight = compressOutput(raw, { ...options, maxTokens: 2 });
  assert.equal(tight.output, diagnostics.join('\n'));
});

test('token budget keeps lint paths and pytest totals ahead of progress markers', () => {
  const fixtures = buildFixtures();
  const tiny = (name) => compressOutput(fixtures.find((f) => f.name.startsWith(name)).raw, { maxTokens: 1 }).output;
  assert.match(tiny('eslint'), /src\/api\/client\.ts\n\s*42:13\s+error/);
  const pytest = tiny('pytest');
  assert.match(pytest, /1 failed, 120 passed/);
  assert.doesNotMatch(pytest, /passed test lines omitted/);
});

test('CLI --max-tokens reports bounded stats and rejects invalid values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slim-ctx-budget-'));
  try {
    const options = {
      input: 'one wide line ' + 'x'.repeat(500) + '\nERROR: broken',
      encoding: 'utf8',
      env: { ...process.env, SLIM_CTX_STATS_PATH: join(dir, 'stats.json') },
    };
    const json = JSON.parse(execFileSync(process.execPath, [BIN, '--json', '--max-tokens', '12'], options));
    assert.ok(json.stats.slimTokens <= 12);
    assert.match(json.output, /ERROR: broken/);
    const header = execFileSync(process.execPath, [BIN, '--max-tokens', '12'], options);
    assert.match(header, /^\[slim-ctx:/);
    for (const args of [[], ['0'], ['-1'], ['2.5'], ['abc']]) {
      const invalid = spawnSync(process.execPath, [BIN, '--max-tokens', ...args], options);
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, /--max-tokens.*positive integer/);
      assert.equal(invalid.stdout, '');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test('quiet-on-pass keeps only clean summaries and falls back for diagnostics', () => {
  const passing = compressOutput('running checks\nAll tests passed\n', {
    quietOnPass: true,
    exitCode: 0,
  });
  assert.equal(passing.output, 'All tests passed');

  const warning = compressOutput('running checks\nwarning: deprecated option\nAll tests passed\n', {
    quietOnPass: true,
    exitCode: 0,
  });
  assert.match(warning.output, /warning: deprecated option/);

  const failed = compressOutput('running checks\n1 failed, 2 passed\n', {
    quietOnPass: true,
    exitCode: 1,
  });
  assert.equal(failed.output, 'running checks\n1 failed, 2 passed');
});

test('CLI --quiet-on-pass emits the summary and preserves nonzero output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slim-ctx-quiet-'));
  try {
    const env = { ...process.env, SLIM_CTX_STATS_PATH: join(dir, 'stats.json') };
    const pass = execFileSync(process.execPath, [BIN, '--quiet-on-pass'], {
      input: 'running checks\nAll tests passed\n',
      encoding: 'utf8',
      env,
    });
    assert.match(pass, /All tests passed/);
    assert.doesNotMatch(pass, /running checks/);

    const script = "console.error('error: broken'); process.exit(1)";
    const failed = spawnSync(process.execPath, [BIN, '--quiet-on-pass', '--', process.execPath, '-e', script], {
      encoding: 'utf8',
      env,
    });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stdout, /error: broken/);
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

test('package installs fold progress without losing summaries or dependency warnings', () => {
  for (const [progress, ...keep] of [
    ['npm http fetch GET 200 https://registry.npmjs.org/a 21ms', 'npm WARN ERESOLVE overriding peer dependency',
      'added 20 packages, and audited 21 packages in 1s', '2 high severity vulnerabilities'],
    ['Progress: resolved 40, reused 8, downloaded 2, added 1',
      'Progress: resolved 40, reused 8, downloaded 32, added 40, done', 'ERR_PNPM_PEER_DEP_ISSUES'],
    ['Collecting widget==1.0', 'Using cached widget: WARNING conflict with other',
      'ERROR: Cannot install widget because these package versions have conflicting dependencies.'],
    ['Using cached widget-1.0.whl', 'Successfully installed widget-1.0'],
    ['Downloading widget (1.2MiB)', 'Installed 12 packages in 80ms'],
  ]) {
    const result = compressOutput([progress, ...keep].join('\n'));
    assert.equal(result.format, 'build');
    assert.ok(!result.output.includes(progress));
    for (const line of keep) assert.ok(result.output.includes(line), line);
  }
});

test('Prettier check retains warning paths and the final summary', () => {
  const result = compressOutput([
    'Checking formatting...',
    'src/ok.js 21ms (unchanged)',
    '[warn] src/needs space.js',
    '[warn] Code style issues found in the above file. Run Prettier with --write to fix.',
  ].join('\n'));
  assert.equal(result.format, 'lint');
  assert.doesNotMatch(result.output, /src\/ok|Checking formatting/);
  assert.match(result.output, /\[warn\] src\/needs space\.js/);
  assert.match(result.output, /Code style issues found/);
  const clean = compressOutput('Checking formatting...\nAll matched files use Prettier code style!');
  assert.match(clean.output, /All matched files use Prettier code style!/);
});

test('Biome preserves file positions, code frames and summaries', () => {
  const diagnostics = [
    'src/a.ts:12:8 lint/suspicious/noDoubleEquals  FIXABLE',
    '  × Use === instead of ==.',
    '  > 12 │ if (a == b) {',
    'Checked 12 files in 14ms. No fixes applied.',
    'Found 1 error.',
  ];
  const result = compressOutput(['src/ok.ts 4ms (unchanged)', ...diagnostics].join('\n'));
  assert.equal(result.format, 'lint');
  assert.doesNotMatch(result.output, /src\/ok/);
  for (const line of diagnostics) assert.ok(result.output.includes(line));
});

test('detects and compresses completed Docker BuildKit transfers without losing summaries', () => {
  const raw = [
    '#1 [internal] load build definition from Dockerfile',
    '#1 transferring dockerfile: 592B done',
    '#1 DONE 0.0s',
    '#2 [1/2] FROM docker.io/library/node:22',
    '#2 sha256:abcdef0123 1.05MB / 9.83MB 0.1s',
    '#2 sha256:abcdef0123 9.83MB / 9.83MB 0.5s',
    '#2 extracting sha256:abcdef0123 0.4s',
    '#2 DONE 1.2s',
    '#3 [2/2] RUN npm ci',
    '#3 0.2 npm WARN deprecated package@example',
    '#3 DONE 0.4s',
    '#4 exporting to image',
    '#4 writing image sha256:abcdef0123 done',
    '#4 naming to docker.io/library/demo:latest done',
    '#4 DONE 0.1s',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'docker-build');
  assert.match(output, /Docker build progress lines omitted/);
  assert.doesNotMatch(output, /1\.05MB \/ 9\.83MB/);
  assert.match(output, /npm WARN deprecated/);
  assert.match(output, /writing image sha256:abcdef0123 done/);
  assert.match(output, /naming to docker\.io\/library\/demo:latest done/);
  assert.match(output, /#4 DONE 0\.1s/);
});

test('keeps incomplete and failed Docker build steps and stderr, with interleaved progress', () => {
  const raw = [
    '#3 [internal] load build context',
    '#4 [2/3] RUN npm test',
    '#3 transferring context: 32kB done',
    '#4 0.1 reading stdout from a test',
    '#4 0.2 src/a.js:42: warning: unexpected token',
    '#3 DONE 0.0s',
    '#5 [3/3] COPY . /app',
    '#4 0.4 Error: test failed',
    '#4 ERROR: process "/bin/sh -c npm test" did not complete successfully: exit code: 1',
    '#5 sha256:1234abcd 2MB / 3MB 0.3s',
    'ERROR: failed to solve: process "/bin/sh -c npm test" did not complete successfully: exit code: 1',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'docker-build');
  assert.doesNotMatch(output, /#3 transferring context/);
  assert.match(output, /#4 \[2\/3\] RUN npm test/);
  assert.match(output, /#4 0\.1 reading stdout/);
  assert.match(output, /src\/a\.js:42: warning/);
  assert.match(output, /#4 ERROR: process/);
  assert.match(output, /#5 sha256:1234abcd 2MB \/ 3MB/);
  assert.match(output, /ERROR: failed to solve/);
});

test('compresses legacy Docker pull progress while retaining commands and final tags', () => {
  const raw = [
    'Sending build context to Docker daemon  3.4MB',
    'Step 1/2 : FROM alpine:3',
    '3af632a3e2f1: Pulling fs layer',
    '3af632a3e2f1: Downloading [====> ] 1.2MB/3.4MB',
    '3af632a3e2f1: Download complete',
    '3af632a3e2f1: Pull complete',
    'Digest: sha256:abc123',
    'Step 2/2 : RUN echo warning',
    ' ---> Running in bbcdef910001',
    'warning: plain stdout',
    'Successfully built 1234abcd',
    'Successfully tagged demo:latest',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'docker-build');
  assert.doesNotMatch(output, /3af632a3e2f1: Downloading/);
  assert.match(output, /Step 2\/2 : RUN echo warning/);
  assert.match(output, /warning: plain stdout/);
  assert.match(output, /Digest: sha256:abc123/);
  assert.match(output, /Successfully tagged demo:latest/);
});

test('Docker application logs are still generic or NDJSON, not build logs', () => {
  const generic = '#1 request received\n#1 DONE processing request\n#2 loading cache';
  assert.equal(compressOutput(generic).format, 'generic');
  const json = Array.from({ length: 8 }, () => JSON.stringify({ level: 'info', message: '#1 DONE' })).join('\n');
  assert.equal(compressOutput(json).format, 'json-lines');
});

test('recognizes BuildKit failures when the only step has no DONE marker', () => {
  const raw = '#1 [1/1] RUN npm test\n#1 0.2 ordinary output\n#1 ERROR: command failed';
  const result = compressOutput(raw);
  assert.equal(result.format, 'docker-build');
  assert.equal(result.output, raw);
});

test('GitHub Actions strips transport timestamps and folds known runner metadata only', () => {
  const lines = [
    '##[group]Runner Image Provisioner',
    'Hosted Compute Agent',
    'Version: 20261215.1',
    'Commit: abcdef123456',
    'Build Date: 2026-12-15T12:00:00Z',
    '##[endgroup]',
    '##[group]Run npm test',
    'npm test',
    'src/check.js:42:7: unexpected value',
    '##[warning]Retrying dependency',
    'Error: expected true',
    '    at run (src/check.js:42:7)',
    '##[error]Process completed with exit code 1.',
    '##[error]Process completed with exit code 1.',
    '##[error]Process completed with exit code 1.',
    '##[endgroup]',
    'Job completed: failure',
  ];
  const raw = lines.map((line, i) => `2026-12-29T06:24:13.${String(i).padStart(9, '0')}Z ${line}`).join('\n');
  const result = compressOutput(raw);
  assert.equal(result.format, 'gh-actions');
  assert.doesNotMatch(result.output, /^2026-12-29T06:24:13\./m);
  assert.match(result.output, /Runner Image Provisioner: Hosted Compute Agent; Version: 20261215\.1/);
  assert.match(result.output, /Commit: abcdef123456/);
  for (const line of lines.slice(6)) {
    assert.ok(result.output.includes(line), line);
  }
  assert.equal(result.output.split('\n').filter((line) => line === lines[12]).length, 3);
});

test('GitHub Actions keeps diagnostics, malformed/nested groups and generic timestamp logs safe', () => {
  const lines = [
    '##[group]Runner Image',
    'Image: ubuntu-24.04',
    '##[warning]unexpected setup state',
    '##[endgroup]',
    '##[group]Runner Image',
    '##[group]inner',
    'unknown output with diagnostics at x.js:1:2',
    '##[endgroup]',
    '##[endgroup]',
    '##[group]Runner Image Provisioner',
    'Version: 1.2.3',
  ];
  const raw = lines.map((line) => '2026-12-29T06:24:13.1234567Z ' + line).join('\n');
  const result = compressOutput(raw);
  assert.equal(result.format, 'gh-actions');
  assert.equal(result.output, lines.join('\n'));
  assert.notEqual(compressOutput('2026-12-29T06:24:13.1234567Z application error').format, 'gh-actions');
  assert.equal(compressOutput('2026-12-29T06:24:13.123Z ##[error]failed', {format: 'gh-actions'}).output, '##[error]failed');
});

test('GitHub Actions is available through both CLI and MCP format override', async () => {
  const raw = '2026-12-29T06:24:13.1234567Z ##[error]step failed';
  const env = { ...process.env, SLIM_CTX_NO_SAVE: '1', SLIM_CTX_DATA_DIR: mkdtempSync(join(tmpdir(), 'slim-gh-')) };
  try {
    const result = JSON.parse(execFileSync(process.execPath, [BIN, '--format', 'gh-actions', '--json'], {input: raw, env, encoding: 'utf8'}));
    assert.equal(result.format, 'gh-actions');
    assert.equal(result.output, '##[error]step failed');
    const list = await handleRpcMessage({jsonrpc: '2.0', id: 93, method: 'tools/list'});
    const tool = list.result.tools.find((t) => t.name === 'compress_text');
    assert.ok(tool.inputSchema.properties.format.enum.includes('gh-actions'));
    const prevStats = process.env.SLIM_CTX_STATS_PATH;
    process.env.SLIM_CTX_STATS_PATH = join(env.SLIM_CTX_DATA_DIR, 'stats.json');
    try {
      const call = await handleRpcMessage({
        jsonrpc: '2.0', id: 94, method: 'tools/call',
        params: {name: 'compress_text', arguments: {text: raw, format: 'gh-actions'}},
      });
      assert.match(call.result.content[0].text, /##\[error\]step failed/);
      assert.doesNotMatch(call.result.content[0].text, /2026-12-29T06:24/);
    } finally {
      if (prevStats === undefined) delete process.env.SLIM_CTX_STATS_PATH;
      else process.env.SLIM_CTX_STATS_PATH = prevStats;
    }
  } finally {
    rmSync(env.SLIM_CTX_DATA_DIR, {recursive: true, force: true});
  }
});


test('detects and compresses passing Bazel build progress without losing summaries', () => {
  const raw = [
    'Loading: 0 packages loaded',
    'Loading: 24 packages loaded',
    'Analyzing: target //app:server (25 packages loaded, 140 targets configured)',
    '[1,200 / 2,400] [Prepa] Compiling app/service.cc',
    '[2,400 / 2,400] Linking app/server',
    'INFO: Analyzed target //app:server (32 packages loaded, 210 targets configured).',
    'INFO: Found 1 target...',
    'WARNING: /home/dev/app/BUILD:14:11: in cc_library rule //app:core: unused dependency //lib:legacy',
    'Target //app:server up-to-date:',
    '  bazel-bin/app/server',
    'INFO: Elapsed time: 4.512s, Critical Path: 3.81s',
    'INFO: 40 processes: 12 internal, 28 linux-sandbox.',
    'INFO: Build completed successfully, 321 total actions',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'bazel');
  assert.match(output, /Bazel progress lines omitted/);
  assert.doesNotMatch(output, /\[1,200 \/ 2,400\]/);
  assert.doesNotMatch(output, /Loading: 24 packages loaded/);
  assert.match(output, /WARNING: \/home\/dev\/app\/BUILD:14:11/);
  assert.match(output, /bazel-bin\/app\/server/);
  assert.match(output, /INFO: Elapsed time: 4\.512s/);
  assert.match(output, /INFO: 40 processes: 12 internal, 28 linux-sandbox\./);
  assert.match(output, /INFO: Build completed successfully, 321 total actions/);
});

test('Bazel failures keep errors, warnings, failing targets and test log paths', () => {
  const raw = [
    'Loading: 0 packages loaded',
    'Analyzing: target //app:core (12 packages loaded)',
    ...Array.from({ length: 12 }, (_, i) => `[${i + 1},100 / 2,400] Compiling app/unit_${i}.cc`),
    'INFO: Analyzed target //app:core (14 packages loaded, 90 targets configured).',
    'INFO: Found 1 target and 1 test target...',
    ...Array.from({ length: 8 }, (_, i) => `app/unit_${i}.cc:42:9: error: expected ';' before 'return'`),
    'ERROR: /home/dev/app/BUILD:12:11: in cc_library rule //app:core: Compilation of target failed',
    'WARNING: /home/dev/app/BUILD:14:11: in cc_library rule //app:core: unused dependency //lib:legacy',
    'INFO: From Testing //app:core_tests:',
    '==================== Test output for //app:core_tests:',
    '//app:util_tests (cached) PASSED in 0.4s',
    'FAIL: //app:core_tests (see /home/dev/.cache/bazel/_bazel_dev/out/execroot/app/bazel-out/k8-fastbuild/testlogs/app/core_tests/test.log)',
    '//app:core_tests FAILED in 2.3s',
    'Executed 2 out of 3 tests: 2 tests pass and 1 fails locally.',
    'INFO: Elapsed time: 18.452s, Critical Path: 12.31s',
    'FAILED: Build did NOT complete successfully (45 packages loaded, 210 targets configured)',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'bazel');
  assert.match(output, /app\/unit_7\.cc:42:9: error: expected ';' before 'return'/);
  assert.match(output, /ERROR: \/home\/dev\/app\/BUILD:12:11/);
  assert.match(output, /WARNING: \/home\/dev\/app\/BUILD:14:11/);
  assert.match(output, /FAIL: \/\/app:core_tests \(see .*core_tests\/test\.log\)/);
  assert.match(output, /\/\/app:core_tests FAILED in 2\.3s/);
  assert.match(output, /Executed 2 out of 3 tests: 2 tests pass and 1 fails locally\./);
  assert.match(output, /FAILED: Build did NOT complete successfully/);
  assert.doesNotMatch(output, /\/\/app:util_tests/);
  assert.doesNotMatch(output, /\[1,100 \/ 2,400\]/);
});

test('Bazel logs with ordinary application output stay generic', () => {
  const generic = 'INFO: start\nLoading: 5 items\n[1 / 2] step done\nINFO: finished';
  assert.notEqual(compressOutput(generic).format, 'bazel');
});

test('Bazel is available through CLI and MCP format override', async () => {
  const raw = 'Loading: 0 packages loaded\nINFO: Analyzed target //a:b (1 package loaded)\nINFO: Build completed successfully, 1 total action';
  const env = { ...process.env, SLIM_CTX_NO_SAVE: '1', SLIM_CTX_DATA_DIR: mkdtempSync(join(tmpdir(), 'slim-bazel-')) };
  try {
    const result = JSON.parse(execFileSync(process.execPath, [BIN, '--format', 'bazel', '--json'], {input: raw, env, encoding: 'utf8'}));
    assert.equal(result.format, 'bazel');
    assert.match(result.output, /INFO: Build completed successfully/);
    const list = await handleRpcMessage({jsonrpc: '2.0', id: 95, method: 'tools/list'});
    const tool = list.result.tools.find((t) => t.name === 'compress_text');
    assert.ok(tool.inputSchema.properties.format.enum.includes('bazel'));
  } finally {
    rmSync(env.SLIM_CTX_DATA_DIR, {recursive: true, force: true});
  }
});

test('Bazel benchmark fixture folds progress chatter while keeping the failed target', () => {
  const fixture = buildFixtures().find((item) => item.name.startsWith('Bazel'));
  const result = compressOutput(fixture.raw);
  assert.equal(result.format, 'bazel');
  assert.ok(result.stats.savedPct > 30, `expected >30% saved, got ${result.stats.savedPct}%`);
  assert.match(result.output, /FAIL: \/\/app:core_tests \(see .*core_tests\/test\.log\)/);
  assert.match(result.output, /Executed 2 out of 3 tests: 2 tests pass and 1 fails locally\./);
  assert.match(result.output, /app\/service_7\.cc:42:9: warning/);
});

test('GitHub Actions benchmark fixture reduces timestamp overhead while keeping the failed step', () => {
  const fixture = buildFixtures().find((item) => item.name.startsWith('GitHub Actions'));
  const result = compressOutput(fixture.raw);
  assert.equal(result.format, 'gh-actions');
  assert.ok(result.stats.savedPct > 30);
  assert.match(result.output, /Runner Image: Image: ubuntu-24\.04/);
  assert.match(result.output, /##\[error\]Process completed with exit code 1\./);
  assert.match(result.output, /    at run \(src\/check\.js:42:7\)/);
  assert.match(result.output, /Job completed: failure/);
});

test('folds passing Playwright test runner lines and keeps failures, retries and the summary', () => {
  const pass = Array.from({ length: 6 }, (_, i) => `  ✓  ${i + 1} [chromium] › tests/app.spec.ts:${i + 3}:5 › case ${i} (${i + 1}.2s)`);
  const raw = [
    'Running 9 tests using 2 workers',
    '',
    ...pass,
    '  ✘  7 [chromium] › tests/app.spec.ts:40:5 › login fails (5.0s)',
    '  ✓  8 [chromium] › tests/app.spec.ts:50:5 › flaky one (retry #1) (1.1s)',
    '  -  9 [chromium] › tests/app.spec.ts:60:5 › skipped one',
    '',
    '  1) [chromium] › tests/app.spec.ts:40:5 › login fails ─────────────────',
    '',
    '    Error: expect(received).toBe(expected) // Object.is equality',
    '',
    '    Expected: "Welcome"',
    '    Received: "Sign in"',
    '',
    '      at tests/app.spec.ts:42:31',
    '',
    '    Error Context: test-results/app-login-fails/error-context.md',
    '',
    '  1 failed',
    '    [chromium] › tests/app.spec.ts:40:5 › login fails',
    '  1 flaky',
    '    [chromium] › tests/app.spec.ts:50:5 › flaky one',
    '  1 skipped',
    '  6 passed (12.3s)',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'playwright-test');
  assert.match(output, /\.\.\. \(6 passing test lines omitted\)/);
  assert.doesNotMatch(output, /case 3/);
  for (const kept of [
    '✘  7 [chromium] › tests/app.spec.ts:40:5 › login fails',
    'flaky one (retry #1)',
    'skipped one',
    'Expected: "Welcome"',
    'Received: "Sign in"',
    'at tests/app.spec.ts:42:31',
    'test-results/app-login-fails/error-context.md',
    '1 failed',
    '1 flaky',
    '6 passed (12.3s)',
  ]) {
    assert.ok(output.includes(kept), `missing: ${kept}`);
  }
});

test('folds Playwright line reporter progress and leaves an all-passing run summary', () => {
  const raw = [
    'Running 4 tests using 1 worker',
    ...Array.from({ length: 4 }, (_, i) => `[${i + 1}/4] [firefox] › a.spec.ts:${i + 1}:1 › test ${i}`),
    '  4 passed (3.0s)',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'playwright-test');
  assert.match(output, /4 passing test lines omitted/);
  assert.match(output, /4 passed \(3\.0s\)/);
});

test('does not treat ordinary check-marked output as a Playwright run', () => {
  const raw = ['  ✓ works (12ms)', '  ✓ also works (3ms)', '  ✓ more (1ms)', 'Tests 3 passed'].join('\n');
  assert.notEqual(compressOutput(raw).format, 'playwright-test');
});

test('folds curl -v chatter but keeps the request, status, key headers, errors and body', () => {
  const raw = [
    '*   Trying 93.184.216.34:443...',
    '* Connected to api.example.com (93.184.216.34) port 443',
    '* ALPN: curl offers h2,http/1.1',
    '* TLSv1.3 (OUT), TLS handshake, Client hello (1):',
    '* SSL connection using TLSv1.3 / TLS_AES_256_GCM_SHA384',
    '* Server certificate:',
    '*  subject: CN=api.example.com',
    '> GET /v1/items HTTP/2',
    '> Host: api.example.com',
    '> User-Agent: curl/8.4.0',
    '> Accept: */*',
    '>',
    '< HTTP/2 429',
    '< content-type: application/json',
    '< retry-after: 30',
    '< x-ratelimit-remaining: 0',
    '< server: nginx',
    '< date: Fri, 01 Jan 2027 00:00:00 GMT',
    '<',
    '{ [120 bytes data]',
    '{"error":"rate limited"}',
    '* Connection #0 to host api.example.com left intact',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'curl-verbose');
  for (const kept of [
    '> GET /v1/items HTTP/2',
    '< HTTP/2 429',
    '< content-type: application/json',
    '< retry-after: 30',
    '< x-ratelimit-remaining: 0',
    '{"error":"rate limited"}',
    'connection and header lines omitted',
  ]) {
    assert.ok(output.includes(kept), `missing: ${kept}`);
  }
  for (const dropped of ['User-Agent', 'Client hello', '< server:', 'bytes data']) {
    assert.ok(!output.includes(dropped), `should fold: ${dropped}`);
  }
});

test('keeps curl connection and TLS errors from a failed verbose request', () => {
  const raw = [
    '* Host bad.example.com:443 was resolved.',
    '*   Trying 10.0.0.1:443...',
    '* Failed to connect to bad.example.com port 443 after 5000 ms: Couldn\'t connect to server',
    '* SSL certificate problem: unable to get local issuer certificate',
    '> GET / HTTP/1.1',
    '> Host: bad.example.com',
    '< HTTP/1.1 401 Unauthorized',
    '< www-authenticate: Bearer realm="api"',
    'curl: (35) error:0A000086:SSL routines::certificate verify failed',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'curl-verbose');
  for (const kept of ['Failed to connect', 'SSL certificate problem', '401 Unauthorized', 'www-authenticate', 'curl: (35)']) {
    assert.ok(output.includes(kept), `missing: ${kept}`);
  }
});

test('does not detect curl-verbose without request and response markers', () => {
  const raw = ['* bullet one', '* bullet two', '* bullet three'].join('\n');
  assert.notEqual(compressOutput(raw).format, 'curl-verbose');
});

test('folds passing zig test lines and build steps but keeps compiler errors, notes and the summary', () => {
  const raw = [
    ...Array.from({ length: 5 }, (_, i) => `Test [${i + 1}/6] test.case ${i}... OK`),
    'Test [6/6] test.broken... FAIL (TestUnexpectedResult)',
    "src/main.zig:10:5: error: expected type 'u32', found 'i32'",
    '    const x: u32 = y;',
    'src/main.zig:3:1: note: function declared here',
    'Build Summary: 1/3 steps succeeded; 1 failed; 5/6 tests passed; 1 failed',
    'test transitive failure',
    '+- run test 5 passed 1 failed',
    '   +- zig test Debug native success 1s',
    '   +- zig test Debug native 1 errors',
    'error: the following command exited with error code 1:',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'zig');
  assert.match(output, /passing test and build step lines omitted/);
  assert.doesNotMatch(output, /test\.case 2/);
  for (const kept of [
    'test.broken... FAIL',
    'src/main.zig:10:5: error:',
    'src/main.zig:3:1: note:',
    'Build Summary: 1/3 steps succeeded',
    '+- run test 5 passed 1 failed',
    'zig test Debug native 1 errors',
    'error: the following command exited with error code 1',
  ]) {
    assert.ok(output.includes(kept), `missing: ${kept}`);
  }
});

test('an all-passing zig test run keeps its final line', () => {
  const raw = [
    ...Array.from({ length: 4 }, (_, i) => `${i + 1}/4 main.test.case ${i}...OK`),
    'All 4 tests passed.',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'zig');
  assert.match(output, /All 4 tests passed\./);
  assert.doesNotMatch(output, /case 1\.\.\./);
});

test('does not detect zig for unrelated progress fractions', () => {
  const raw = ['1/3 done...OK', 'misc line'].join('\n');
  assert.notEqual(compressOutput(raw).format, 'zig');
});

test('folds Cypress banners and passing rows but keeps failures, screenshots and counts', () => {
  const raw = [
    '  (Run Starting)',
    '  ┌────────────────────────┐',
    '  │ Cypress:   13.6.0      │',
    '  │ Browser:   Electron    │',
    '  └────────────────────────┘',
    '  Running:  login.cy.js                    (1 of 2)',
    '  Login',
    '    ✓ shows form (120ms)',
    '    ✓ accepts input (80ms)',
    '    1) fails on bad pw',
    '  2 passing (2s)',
    '  1 failing',
    '  1) Login',
    '       fails on bad pw:',
    "     AssertionError: expected 'a' to equal 'b'",
    '      at Context.eval (webpack:///./cypress/e2e/login.cy.js:12:0)',
    '  (Screenshots)',
    '  -  /app/cypress/screenshots/login.cy.js/fails (failed).png   (1280x720)',
    '  (Run Finished)',
    '  │ ✔  home.cy.js                  00:01        3        3        -        -        - │',
    '  │ ✖  login.cy.js                 00:02        3        2        1        -        - │',
    '    ✖  1 of 2 failed (50%)',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'cypress');
  assert.doesNotMatch(output, /shows form/);
  assert.doesNotMatch(output, /Electron/);
  assert.doesNotMatch(output, /home\.cy\.js/);
  for (const kept of [
    'Running:  login.cy.js',
    '1) fails on bad pw',
    "AssertionError: expected 'a' to equal 'b'",
    'login.cy.js:12:0',
    '/app/cypress/screenshots/login.cy.js/fails (failed).png',
    '2 passing (2s)',
    '1 failing',
    '✖  login.cy.js',
    '1 of 2 failed (50%)',
    'passing test and banner lines omitted',
  ]) {
    assert.ok(output.includes(kept), `missing: ${kept}`);
  }
});

test('an all-passing Cypress run keeps the final summary', () => {
  const raw = [
    '  Running:  a.cy.js                    (1 of 1)',
    '    ✓ works (10ms)',
    '  1 passing (1s)',
    '  (Run Finished)',
    '  │ ✔  a.cy.js    00:01    1    1    -    -    - │',
    '    ✔  All specs passed!    00:01    1    1    -    -    -',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'cypress');
  assert.match(output, /1 passing \(1s\)/);
  assert.match(output, /All specs passed!/);
});

test('does not detect cypress for a bare Running: line', () => {
  assert.notEqual(compressOutput('Running: tests now\nok').format, 'cypress');
});

test('folds Elixir compile chatter and passing dots but keeps failures, warnings and the summary', () => {
  const raw = [
    '==> myapp',
    'Compiling 3 files (.ex)',
    'warning: variable "x" is unused',
    '  lib/my_app.ex:3: MyApp.run/0',
    'Generated myapp app',
    'Running ExUnit with seed: 42, max_cases: 8',
    '',
    '..........',
    '.....F....',
    '..........',
    '',
    '  1) test greets (MyTest)',
    '     test/my_test.exs:5',
    '     Assertion with == failed',
    '     code:  assert 1 == 2',
    '     left:  1',
    '     right: 2',
    '     stacktrace:',
    '       test/my_test.exs:6: (test)',
    '',
    'Finished in 0.03 seconds (0.01s async, 0.02s sync)',
    '30 tests, 1 failure',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'elixir');
  assert.doesNotMatch(output, /Compiling 3 files/);
  assert.doesNotMatch(output, /^\.{10}$/m);
  for (const kept of [
    'warning: variable "x" is unused',
    'lib/my_app.ex:3',
    '.....F....',
    '1) test greets (MyTest)',
    'test/my_test.exs:5',
    'left:  1',
    'right: 2',
    'test/my_test.exs:6: (test)',
    '30 tests, 1 failure',
  ]) {
    assert.ok(output.includes(kept), `missing: ${kept}`);
  }
});

test('an all-passing ExUnit run keeps the Finished and count lines', () => {
  const raw = ['Compiling 1 file (.ex)', 'Generated app app', '....', '', 'Finished in 0.01 seconds', '4 tests, 0 failures'].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'elixir');
  assert.match(output, /4 tests, 0 failures/);
  assert.match(output, /Finished in 0\.01 seconds/);
});

test('does not detect elixir for a count-like line without ExUnit context', () => {
  assert.notEqual(compressOutput('Compiling the report\nno tests here').format, 'elixir');
});

test('CLI --file reads only the requested tail of a log file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slim-ctx-file-'));
  try {
    const file = join(dir, 'app.log');
    const lines = Array.from({ length: 300 }, (_, i) => `line ${i} ok`);
    lines.push('ERROR: boom at app.js:9');
    writeFileSync(file, lines.join('\n') + '\n');
    const env = { ...process.env, SLIM_CTX_STATS_PATH: join(dir, 'stats.json') };
    const json = JSON.parse(execFileSync(process.execPath, [BIN, '--json', '--file', file, '--tail-lines', '5'], { encoding: 'utf8', env }));
    assert.match(json.output, /ERROR: boom at app\.js:9/);
    assert.doesNotMatch(json.output, /line 10 ok/);
    assert.ok(json.stats.rawLines <= 7);
    const all = JSON.parse(execFileSync(process.execPath, [BIN, '--json', '--file', file], { encoding: 'utf8', env }));
    assert.ok(all.stats.rawLines > 100);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --file and --tail-lines reject invalid input with a non-zero exit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slim-ctx-file-bad-'));
  try {
    const file = join(dir, 'app.log');
    writeFileSync(file, 'hello\n');
    const env = { ...process.env, SLIM_CTX_STATS_PATH: join(dir, 'stats.json') };
    const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
    let r = run('--file', join(dir, 'missing.log'));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--file: not a readable file/);
    for (const bad of ['0', '-3', '2.5', 'abc']) {
      r = run('--file', file, '--tail-lines', bad);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /--tail-lines requires a positive integer/);
    }
    r = run('--tail-lines', '5');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--tail-lines requires --file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('playground format selector lists auto plus every format the compressor accepts', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
  const select = html.match(/<select id="fmtSelect"[^>]*>([\s\S]*?)<\/select>/);
  assert.ok(select, 'fmtSelect missing');
  const values = [...select[1].matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(values[0], 'auto');
  assert.ok(html.includes('id="maxTokensInput"'));
  for (const value of values.filter((v) => v !== 'auto')) {
    assert.equal(compressOutput('sample line', { format: value }).format, value);
  }
  const { format } = compressOutput('sample line', { format: 'auto' });
  assert.equal(format, 'generic');
});

test('CLI --stats-only prints just the stats line, keeps the exit code and saves raw output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slim-ctx-stats-only-'));
  try {
    const env = { ...process.env, SLIM_CTX_DATA_DIR: dir, SLIM_CTX_STATS_PATH: join(dir, 'stats.json') };
    const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, input });
    const sample = Array.from({ length: 40 }, (_, i) => `info ok ${i}`).join('\n') + '\nERROR: boom at app.js:9\n';

    const piped = run(['--stats-only'], sample);
    assert.equal(piped.status, 0);
    assert.match(piped.stdout, /^\[slim-ctx:[^\]]+\] .* tok .* lines\n$/);
    assert.doesNotMatch(piped.stdout, /boom/);

    const script = join(dir, 'fail.mjs');
    writeFileSync(script, 'console.log("ERROR: x at a.js:1"); process.exit(3);\n');
    const wrapped = run(['--stats-only', '--', process.execPath, script]);
    assert.equal(wrapped.status, 3);
    assert.match(wrapped.stdout, /^\[slim-ctx:[^\]]*exit 3\]/);
    assert.equal(wrapped.stdout.trim().split('\n').length, 1);

    const expanded = run(['expand', '--query', 'ERROR: x']);
    assert.equal(expanded.status, 0, expanded.stderr);
    assert.match(expanded.stdout, /ERROR: x at a\.js:1/);

    const json = JSON.parse(run(['--stats-only', '--json'], sample).stdout);
    assert.ok(json.stats && json.format);
    assert.equal('output' in json, false);

    for (const args of [['--stats-only', '--no-stats'], ['--no-stats', '--stats-only']]) {
      const rejected = run(args, sample);
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /--stats-only cannot be combined with --no-stats/);
      assert.equal(rejected.stdout, '');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('keepPatterns guarantees matching lines survive folding, --max-lines and a token budget', () => {
  const raw = [
    ...Array.from({ length: 60 }, (_, i) => `tests/unit/test_${i}.py::test_case PASSED [${i}%]`),
    '[AUDIT] token rotated for user 7',
    ...Array.from({ length: 200 }, (_, i) => `noise line ${i}`),
    'PERF_REGRESSION: checkout +38%',
    '=== 60 passed in 3.2s ===',
  ].join('\n');

  const plain = compressOutput(raw, { format: 'generic', maxLines: 20 });
  assert.doesNotMatch(plain.output, /\[AUDIT\]/);

  const kept = compressOutput(raw, { format: 'generic', maxLines: 20, keepPatterns: [/\[AUDIT\]/, 'PERF_REGRESSION'] });
  assert.match(kept.output, /\[AUDIT\] token rotated for user 7/);
  assert.match(kept.output, /PERF_REGRESSION: checkout \+38%/);
  assert.match(kept.output, /\d+ lines? kept by keep-pattern/);
  assert.equal(kept.output.match(/PERF_REGRESSION/g).length, 1);

  const budgeted = compressOutput(raw, { maxTokens: 30, keepPatterns: ['^\\[AUDIT\\]'] });
  assert.match(budgeted.output, /\[AUDIT\] token rotated for user 7/);

  // A line that is already in the output is not repeated, and a global regex does not skip lines
  const once = compressOutput('alpha\n[AUDIT] a\n[AUDIT] b\nomega', { keepPatterns: [/\[AUDIT\]/g] });
  assert.equal(once.output.match(/\[AUDIT\] a/g).length, 1);
  assert.equal(once.output.match(/\[AUDIT\] b/g).length, 1);
  assert.doesNotMatch(once.output, /kept by keep-pattern/);

  // Default output is unchanged
  assert.equal(compressOutput(raw, { format: 'generic', maxLines: 20, keepPatterns: [] }).output, plain.output);
  assert.throws(() => compressOutput('x', { keepPatterns: ['['] }), /Invalid keep pattern "\["/);
});

test('CLI --keep-pattern is repeatable and rejects an invalid regex before running anything', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slim-ctx-keep-'));
  try {
    const env = { ...process.env, SLIM_CTX_DATA_DIR: dir, SLIM_CTX_STATS_PATH: join(dir, 'stats.json') };
    const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, input });
    const input = [
      ...Array.from({ length: 300 }, (_, i) => `noise line ${i}`),
      '[AUDIT] token rotated',
      'PERF_REGRESSION: checkout',
    ].join('\n');

    const ok = run(['--no-stats', '--max-lines', '10', '--keep-pattern', '\\[AUDIT\\]', '--keep-pattern', 'PERF_'], input);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /\[AUDIT\] token rotated/);
    assert.match(ok.stdout, /PERF_REGRESSION: checkout/);

    const bad = run(['--keep-pattern', '['], input);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Invalid keep pattern/);
    assert.equal(bad.stdout, '');

    const missing = run(['--keep-pattern'], input);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /--keep-pattern requires a regular expression/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compresses Bandit security scan output while preserving findings and summary', () => {
  const raw = [
    'Run started:2027-01-01 00:00:00.000000',
    '',
    'Test results:',
    '>> Issue: [B602:subprocess_popen_with_shell_equals_true] subprocess call with shell=True identified.',
    '   Severity: High   Confidence: High',
    '   CWE: CWE-78 (https://cwe.mitre.org/data/definitions/78.html)',
    '   More Info: https://bandit.readthedocs.io/en/1.7.8/plugins/b602_subprocess_popen_with_shell_equals_true.html',
    '   Location: app/runner.py:42:4',
    '--------------------------------------------------',
    'Code scanned:',
    '    Total lines of code: 420',
    '    Total lines skipped (#nosec): 0',
    'Files skipped (0):',
  ].join('\n');

  const res = compressOutput(raw);
  assert.equal(res.format, 'security-scan');
  assert.match(res.output, /B602:subprocess_popen_with_shell_equals_true/);
  assert.match(res.output, /Severity: High/);
  assert.match(res.output, /Location: app\/runner\.py:42:4/);
  assert.doesNotMatch(res.output, /More Info: https:\/\/bandit\.readthedocs\.io/);
  assert.doesNotMatch(res.output, /^-{10,}$/m);
});

test('compresses Semgrep security scan output while preserving rule findings', () => {
  const raw = [
    'Scanning 25 files with 120 Code rules:',
    'Ran 120 rules on 25 files: 1 finding.',
    '┌────────────────────┐',
    '│ Scan Status        │',
    '└────────────────────┘',
    '  src/db.py',
    '    ❯❱ python.lang.security.audit.formatted-sql-query',
    '          Detected formatted SQL query.',
    '          Details: https://sg.run/abcd',
    '           12┆ cur.execute(f"SELECT * FROM users WHERE id={uid}")',
    '           ┆',
  ].join('\n');

  const res = compressOutput(raw);
  assert.equal(res.format, 'security-scan');
  assert.match(res.output, /python\.lang\.security\.audit\.formatted-sql-query/);
  assert.match(res.output, /cur\.execute\(f"SELECT \* FROM users WHERE id=\{uid\}"\)/);
  assert.doesNotMatch(res.output, /Details: https:\/\/sg\.run/);
  assert.doesNotMatch(res.output, /Scanning 25 files/);
});

test('folds clean webpack assets and modules but keeps ERROR and WARNING blocks and the summary', () => {
  const raw = [
    ...Array.from({ length: 6 }, (_, i) => `asset chunk-${i}.js ${i + 10} KiB [emitted] [minimized] (name: chunk-${i})`),
    'runtime modules 663 bytes 3 modules',
    'cacheable modules 1.5 MiB',
    '  modules by path ./node_modules/ 1.4 MiB',
    '    ./node_modules/pkg/a.js 4 KiB [built] [code generated]',
    '    ./node_modules/pkg/b.js 4 KiB [built] [code generated]',
    '  ./src/index.js 225 bytes [built] [code generated]',
    'ERROR in ./src/app.js 3:0-25',
    "Module not found: Error: Can't resolve './missing' in '/app/src'",
    ' @ ./src/index.js 1:0-20',
    '',
    'WARNING in ./src/util.js 9:4-12',
    'export "helper" (imported as "helper") was not found in ./lib',
    'webpack 5.90.0 compiled with 1 error and 1 warning in 2345 ms',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'bundler');
  assert.match(output, /asset and module lines omitted/);
  assert.doesNotMatch(output, /chunk-3\.js|node_modules\/pkg/);
  for (const kept of [
    'ERROR in ./src/app.js 3:0-25',
    "Can't resolve './missing'",
    '@ ./src/index.js 1:0-20',
    'WARNING in ./src/util.js 9:4-12',
    'was not found in ./lib',
    'webpack 5.90.0 compiled with 1 error and 1 warning in 2345 ms',
  ]) {
    assert.ok(output.includes(kept), `missing: ${kept}`);
  }
});

test('a clean webpack build keeps its compiled line, and esbuild size rows fold', () => {
  const clean = compressOutput(
    ['asset main.js 244 KiB [emitted] [minimized] (name: main)', 'cacheable modules 1.5 MiB', 'webpack 5.90.0 compiled successfully in 1234 ms'].join('\n'),
  );
  assert.equal(clean.format, 'bundler');
  assert.match(clean.output, /webpack 5\.90\.0 compiled successfully in 1234 ms/);

  const esbuild = compressOutput(
    ['  dist/app.js      144.2kb', '  dist/app.css       2.1kb', '', '⚡ Done in 12ms'].join('\n'),
  );
  assert.equal(esbuild.format, 'bundler');
  assert.match(esbuild.output, /⚡ Done in 12ms/);
  assert.doesNotMatch(esbuild.output, /144\.2kb/);

  const failed = compressOutput(
    ['  dist/app.js  144.2kb', '✘ [ERROR] Could not resolve "./missing"', '', '    src/app.js:1:7:', "      1 │ import x from './missing'", '⚡ Done in 12ms'].join('\n'),
  );
  assert.match(failed.output, /Could not resolve "\.\/missing"/);
  assert.match(failed.output, /src\/app\.js:1:7:/);
});

test('does not detect bundler for a lone asset-looking line', () => {
  assert.notEqual(compressOutput('asset main.js 244 KiB [emitted]\nnothing else').format, 'bundler');
});

test('folds k6 logo, ticks and passing checks but keeps config, failed checks, thresholds and metrics', () => {
  const raw = [
    '          /\\      |‾‾| /‾‾/   /‾‾/',
    '     /\\  /  \\     |  |/  /   /  /',
    '  / __________ \\  |__| \\__\\ \\_____/ .io',
    '',
    '  execution: local',
    '     script: test.js',
    '  scenarios: (100.00%) 1 scenario, 10 max VUs, 40s max duration',
    ...Array.from({ length: 8 }, (_, i) => `running (0m0${i}.0s), 10/10 VUs, ${i * 12} complete and 0 interrupted iterations`),
    'default   [  30% ] 10 VUs  03.0s/10s',
    'default   [  60% ] 10 VUs  06.0s/10s',
    'running (0m10.0s), 00/10 VUs, 120 complete and 0 interrupted iterations',
    'default ✓ [ 100% ] 10 VUs  10s',
    '     ✓ status is 200',
    '     ✗ body ok',
    '      ↳  95% — ✓ 114 / ✗ 6',
    '     checks.........................: 95.00% ✓ 114 ✗ 6',
    '     http_req_duration..............: avg=110ms p(95)=620ms p(99)=900ms',
    "     ✓ 'rate<0.1' rate=0.05",
    "     ✗ 'p(95)<500' p(95)=620ms",
    "ERRO[0010] thresholds on metrics 'http_req_duration' have been crossed",
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'load-test');
  assert.match(output, /progress and passing check lines omitted/);
  assert.doesNotMatch(output, /running \(0m03\.0s\)|\[  30% \]|\|‾‾\|/);
  for (const kept of [
    'execution: local',
    'script: test.js',
    'scenarios: (100.00%) 1 scenario',
    'running (0m10.0s), 00/10 VUs, 120 complete',
    '✗ body ok',
    '↳  95% — ✓ 114 / ✗ 6',
    'checks.........................: 95.00%',
    'p(95)=620ms p(99)=900ms',
    "✓ 'rate<0.1' rate=0.05",
    "✗ 'p(95)<500' p(95)=620ms",
    "thresholds on metrics 'http_req_duration' have been crossed",
  ]) {
    assert.ok(output.includes(kept), `missing: ${kept}`);
  }
  assert.doesNotMatch(output, /✓ status is 200/);
});

test('detects a wrk run and does not detect load-test for a lone running line', () => {
  const wrk = [
    'Running 10s test @ http://localhost:8080',
    '  2 threads and 10 connections',
    '  Thread Stats   Avg      Stdev     Max   +/- Stdev',
    '    Latency    12.3ms    4.1ms  90.0ms   88.00%',
    '  Non-2xx or 3xx responses: 12',
    'Requests/sec:   812.10',
  ].join('\n');
  const result = compressOutput(wrk);
  assert.equal(result.format, 'load-test');
  assert.match(result.output, /Non-2xx or 3xx responses: 12/);
  assert.match(result.output, /Requests\/sec:   812\.10/);
  assert.notEqual(compressOutput('running (fast), keep going\nok').format, 'load-test');
});

// PR #93: dbt
test('folds dbt START and passing rows but keeps ERROR, FAIL and WARN rows and the Done line', () => {
  const raw = [
    '12:00:01  Running with dbt=1.7.4',
    '12:00:02  Found 5 models, 2 tests, 0 snapshots',
    '12:00:03  1 of 5 START sql table model analytics.stg_users ........ [RUN]',
    '12:00:04  1 of 5 OK created sql table model analytics.stg_users ..... [SELECT 100 in 1.2s]',
    '12:00:04  2 of 5 START sql view model analytics.stg_orders ........... [RUN]',
    '12:00:05  2 of 5 OK created sql view model analytics.stg_orders ...... [CREATE VIEW in 0.3s]',
    '12:00:05  3 of 5 ERROR creating sql table model analytics.broken ..... [ERROR in 0.5s]',
    '12:00:06  4 of 7 PASS not_null_users_id .............................. [PASS in 0.3s]',
    '12:00:06  5 of 7 WARN 3 unique_orders_id ............................. [WARN 3 in 0.2s]',
    '12:00:06  6 of 7 FAIL 2 accepted_values_status ....................... [FAIL 2 in 0.4s]',
    '12:00:07  Completed with 1 error and 1 warning:',
    '12:00:07  Database Error in model broken (models/broken.sql)',
    '12:00:07    column "a" does not exist',
    '12:00:07    compiled code at target/run/proj/models/broken.sql',
    '12:00:07  Done. PASS=4 WARN=1 ERROR=2 SKIP=0 TOTAL=7',
  ].join('\n');
  const { format, output } = compressOutput(raw);
  assert.equal(format, 'dbt');
  assert.match(output, /\.\.\. \(4 START and passing model\/test rows omitted\)/);
  assert.match(output, /\.\.\. \(1 START and passing model\/test rows omitted\)/);
  assert.doesNotMatch(output, /stg_users|stg_orders|not_null_users_id/);
  assert.ok(output.includes('Done. PASS=4 WARN=1 ERROR=2 SKIP=0 TOTAL=7'));
});

test('an all-passing dbt run keeps its Done line and a lone "1 of 2 OK" line is not detected', () => {
  const run = compressOutput(
    ['1 of 2 START sql view model a.x [RUN]', '1 of 2 OK created sql view model a.x [CREATE VIEW in 0.1s]', '2 of 2 OK created sql view model a.y [CREATE VIEW in 0.1s]', 'Done. PASS=2 WARN=0 ERROR=0 SKIP=0 TOTAL=2'].join('\n'),
  );
  assert.equal(run.format, 'dbt');
  assert.match(run.output, /Done\. PASS=2 WARN=0 ERROR=0 SKIP=0 TOTAL=2/);
  assert.notEqual(compressOutput('1 of 2 OK\nmisc').format, 'dbt');
});

// PR #94: dropPatterns / --drop-pattern
test('dropPatterns removes matching noise, counts it, and never drops error lines or keepPatterns lines', () => {
  const raw = [
    'GET /healthz 200 1ms',
    'service started',
    'GET /healthz 200 2ms',
    'GET /healthz 500 error: upstream failed',
    '[telemetry] sent batch 1',
    '[telemetry] sent batch 2 [AUDIT]',
    'done',
  ].join('\n');

  const plain = compressOutput(raw, { format: 'generic' });
  const dropped = compressOutput(raw, { format: 'generic', dropPatterns: [/GET \/healthz/, '^\\[telemetry\\]'], keepPatterns: [/\[AUDIT\]/] });
  assert.match(dropped.output, /\.\.\. \(3 lines dropped by drop-pattern\)/);
  assert.doesNotMatch(dropped.output, /healthz 200|sent batch 1/);
  assert.match(dropped.output, /healthz 500 error: upstream failed/);
  assert.match(dropped.output, /sent batch 2 \[AUDIT\]/);
  assert.equal(dropped.stats.rawLines, 7);
  assert.equal(dropped.stats.rawTokens, plain.stats.rawTokens);
  assert.equal(compressOutput(raw, { format: 'generic', dropPatterns: [] }).output, plain.output);
  assert.throws(() => compressOutput('x', { dropPatterns: ['['] }), /Invalid drop pattern "\["/);
});

test('CLI --drop-pattern is repeatable and rejects an invalid regex before running anything', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slim-ctx-drop-'));
  try {
    const env = { ...process.env, SLIM_CTX_DATA_DIR: dir, SLIM_CTX_STATS_PATH: join(dir, 'stats.json') };
    const run = (args, input) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, input });
    const input = ['ping ok', 'ping ok 2', 'proxy: connected', 'ERROR: boom at app.js:9', 'build finished'].join('\n');

    const ok = run(['--no-stats', '--drop-pattern', '^ping', '--drop-pattern', 'proxy:'], input);
    assert.equal(ok.status, 0, ok.stderr);
    assert.doesNotMatch(ok.stdout, /ping ok|proxy:/);
    assert.match(ok.stdout, /3 lines dropped by drop-pattern/);
    assert.match(ok.stdout, /ERROR: boom at app\.js:9/);

    const bad = run(['--drop-pattern', '['], input);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Invalid drop pattern/);
    const missing = run(['--drop-pattern'], input);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /--drop-pattern requires a regular expression/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// PR #95: Python tracebacks
test('Python traceback folds deep library runs and keeps every location and both ends', () => {
  const { raw } = buildFixtures().find((f) => f.name.startsWith('Python traceback'));
  const result = compressOutput(raw);
  assert.equal(result.format, 'python-traceback');
  assert.ok(result.stats.slimLines < 20);
  assert.match(result.output, /\(62 library frames\)/);
  assert.ok(result.output.startsWith(raw.split('\n').slice(0, 5).join('\n')));
  assert.ok(result.output.endsWith(raw.split('\n').slice(-7).join('\n')));
  const kept = compressOutput(raw, { keepPatterns: ['layer_41\\.py'] });
  assert.ok(kept.output.includes('layer_41.py'));
});

test('Python traceback compression coexists with pytest and the explicit CLI and MCP formats', async () => {
  const { raw } = buildFixtures().find((f) => f.name.startsWith('Python traceback'));
  const summary = '====== 1 failed, 3 passed in 0.42s ======';
  const result = compressOutput(['====== test session starts ======', '====== FAILURES ======', raw, summary].join('\n'));
  assert.equal(result.format, 'pytest');
  assert.match(result.output, /\(62 library frames\)/);
  assert.ok(result.output.endsWith(summary));
  const list = await handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tool = list.result.tools.find((t) => t.name === 'compress_text');
  assert.ok(tool.inputSchema.properties.format.enum.includes('python-traceback'));
});

// PR #98: Git transfer
test('git transfer folds progress while preserving completed and unfinished phases', () => {
  const raw = [
    "Cloning into 'example'...",
    'remote: Enumerating objects: 5, done.',
    'remote: Counting objects: 20% (1/5)\rremote: Counting objects: 40% (2/5)\rremote: Counting objects: 100% (5/5), done.     ',
    'remote: Total 5 (delta 0), reused 0 (delta 0)',
    'Receiving objects: 20% (1/5)\rReceiving objects: 40% (2/5)',
    'fatal: early EOF',
    'error: index-pack failed',
  ].join('\n');
  const result = compressOutput(raw);
  assert.equal(result.format, 'git-transfer');
  assert.match(result.output, /Git transfer progress lines omitted/);
  assert.ok(result.output.includes('Receiving objects: 40% (2/5)'));
  assert.ok(result.output.includes('fatal: early EOF'));
});

test('git transfer detection is conservative and leaves unrecognized lines intact', () => {
  const generic = 'Counting objects: 20% (1/5)\nCounting objects: 40% (2/5)\nJob finished';
  assert.equal(compressOutput(generic).format, 'generic');
  const raw = 'remote: Counting objects: 20% (1/5) - src/a.js:12\nCounting objects: 999% (1/5)\nUpdating assets';
  assert.equal(compressOutput(raw, { format: 'git-transfer' }).output, raw);
});

// PR #105: Terraform / OpenTofu plans
const terraformPlanFixture = (tool = 'Terraform') => [
  'aws_s3_bucket.old: Refreshing state... [id=old-bucket]',
  'data.aws_caller_identity.current: Reading...',
  'data.aws_caller_identity.current: Read complete after 0s [id=123456789012]',
  '',
  tool + ' used the selected providers to generate the following execution plan.',
  'Resource actions are indicated with the following symbols:',
  '  + create',
  '  ~ update in-place',
  '  - destroy',
  '-/+ destroy and then create replacement',
  '',
  '  # aws_s3_bucket.new will be created',
  '  + resource "aws_s3_bucket" "new" {',
  '      + bucket = "new-bucket"',
  '    }',
  '  # aws_instance.app will be updated in-place',
  '  ~ resource "aws_instance" "app" {',
  '        id = "i-example"',
  '        monitoring = false',
  '        hibernation = false',
  '        ebs_optimized = true',
  '      ~ instance_type = "t3.micro" -> "t3.small"',
  '    }',
  '  # aws_instance.worker must be replaced',
  '-/+ resource "aws_instance" "worker" {',
  '      ~ ami = "ami-old" -> "ami-new" # forces replacement',
  '    }',
  'Plan: 1 to add, 1 to change, 1 to destroy.',
  '╷',
  '│ Warning: Deprecated parameter',
  '│   on main.tf line 42, in resource "aws_instance" "app":',
  '╵',
].join('\n');

test('Terraform and OpenTofu plans fold only identifiable noise and retain actions', () => {
  for (const tool of ['Terraform', 'OpenTofu']) {
    const { format, output } = compressOutput(terraformPlanFixture(tool));
    assert.equal(format, 'terraform');
    assert.match(output, /Terraform refresh\/read lines omitted/);
    assert.match(output, /Terraform unchanged attribute lines omitted/);
    assert.doesNotMatch(output, /Refreshing state|hibernation = false/);
    assert.ok(output.includes('Plan: 1 to add, 1 to change, 1 to destroy.'));
    assert.ok(output.includes('│ Warning: Deprecated parameter'));
  }
});

test('Terraform benchmark preserves every planned action and summary', () => {
  const fixture = buildFixtures().find((item) => item.name.startsWith('Terraform'));
  const result = compressOutput(fixture.raw);
  assert.equal(result.format, 'terraform');
  assert.ok(result.stats.savedPct > 30);
  assert.match(result.output, /must be replaced/);
  assert.match(result.output, /Plan: 1 to add, 1 to change, 1 to destroy\./);
});

// PR #100: redaction
test('redaction is opt-in and keeps ordinary identifiers and diagnostics', () => {
  const normal = 'ERROR src/token.js:42 password_reset my_secret=value sk-demo ghp_test secretariat';
  const samples = [
    'Authorization: Bearer test.value-123==', 'ghp_' + 'a'.repeat(36),
    'github_pat_' + 'b'.repeat(72), 'sk-proj-' + 'x'.repeat(32),
    'sk-ant-api03-' + 'y'.repeat(32), 'AKIA' + 'Z'.repeat(16),
    'password="a test value"', 'SECRET=sample-123', 'api_key = sample-456',
    'pass\x1b[31mword=sample-789',
  ];
  const compress = (text, redact) => compressOutput(text, { format: 'generic', redact }).output;
  assert.equal(compress(normal, true), normal);
  for (const sample of samples) {
    assert.equal(compress(sample), cleanTerminalText(sample));
    assert.equal(compress(sample, false), compress(sample));
    const out = compress(sample, true);
    assert.match(out, /\[REDACTED\]/);
    assert.doesNotMatch(out, /test.value|aaaa|bbbb|xxxx|yyyy|ZZZZ|a test value|sample-/);
  }
});

test('redaction masks passwords in connection URLs and keeps the rest of the URI', () => {
  const uris = [
    ['postgres://admin:s3cr3t@db.internal:5432/app', 'postgres://admin:[REDACTED]@db.internal:5432/app'],
    ['postgresql://user:p%40ss@host/db?sslmode=require', 'postgresql://user:[REDACTED]@host/db?sslmode=require'],
    ['mysql://root:hunter2@127.0.0.1/shop', 'mysql://root:[REDACTED]@127.0.0.1/shop'],
    ['redis://default:topsecret@cache:6379/0', 'redis://default:[REDACTED]@cache:6379/0'],
    ['rediss://default:topsecret@cache:6380/0', 'rediss://default:[REDACTED]@cache:6380/0'],
    ['mongodb://app:pw123@mongo:27017/data', 'mongodb://app:[REDACTED]@mongo:27017/data'],
    ['mongodb+srv://app:pw123@cluster.example.net/data', 'mongodb+srv://app:[REDACTED]@cluster.example.net/data'],
    ['amqp://guest:guest@rabbit:5672/%2f', 'amqp://guest:[REDACTED]@rabbit:5672/%2f'],
  ];
  for (const [input, expected] of uris) {
    assert.equal(redactSecrets(input), expected);
  }
  const ordinary = 'see https://example.com/user:pass@path and postgres://host/db and http://example.com/a:b';
  assert.equal(redactSecrets(ordinary), ordinary);
  const mixed = 'ERROR post\u001b[31mgres://u1:p1@h1/db and mysql://u2:p2@h2/db\u001b[0m';
  assert.equal(
    redactSecrets(mixed),
    'ERROR postgres://u1:[REDACTED]@h1/db and mysql://u2:[REDACTED]@h2/db',
  );
});

test('CLI redacts before raw output and last-run persistence', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'slim-redact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = 'ERROR password=fake-value\n';
  const env = { ...process.env, SLIM_CTX_DATA_DIR: dir, SLIM_CTX_NO_SAVE: '0', SLIM_CTX_STATS_PATH: join(dir, 'stats.json') };
  for (const args of [[], ['--raw'], ['--json']]) {
    const out = execFileSync(process.execPath, [BIN, '--redact', ...args], { input, env, encoding: 'utf8' });
    assert.match(out, /password=\[REDACTED\]/);
    assert.doesNotMatch(out, /fake-value/);
    assert.equal(readFileSync(join(dir, 'last-run.txt'), 'utf8'), 'ERROR password=[REDACTED]\n');
  }
  assert.equal(execFileSync(process.execPath, [BIN, '--raw'], { input, env, encoding: 'utf8' }), input);
});

// PR #102: --timeout
test('CLI --timeout limits wrapped commands and zero disables the timer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'slim-ctx-timeout-'));
  try {
    writeFileSync(join(dir, 'slow.cjs'), 'setTimeout(() => process.exit(7), 300);');
    const run = (ms) => spawnSync(process.execPath, [BIN, '--timeout', ms, '--', process.execPath, 'slow.cjs'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, SLIM_CTX_STATS_PATH: join(dir, 'stats.json') },
    });
    const timed = run('20');
    assert.equal(timed.status, 124);
    assert.match(timed.stdout, /Command timed out after 20ms/);
    assert.equal(run('0').status, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --timeout rejects invalid or missing milliseconds', () => {
  for (const args of [[], ['-1'], ['abc'], ['1.5'], ['2147483648'], ['--', 'node', '-v']]) {
    const result = spawnSync(process.execPath, [BIN, '--timeout', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--timeout requires/);
  }
});
