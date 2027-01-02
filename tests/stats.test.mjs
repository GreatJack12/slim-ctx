import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { filterStatsByFormat, formatStatsCsv, formatStatsReport, loadStats, recordRun, resetStats } from '../src/stats.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = resolve(ROOT, 'bin/slim-ctx.mjs');

function withTempStats(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'slim-ctx-stats-'));
  const statsPath = join(dir, 'stats.json');
  const prev = process.env.SLIM_CTX_STATS_PATH;
  process.env.SLIM_CTX_STATS_PATH = statsPath;
  try {
    fn(statsPath);
  } finally {
    if (prev === undefined) delete process.env.SLIM_CTX_STATS_PATH;
    else process.env.SLIM_CTX_STATS_PATH = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('stats records aggregate counts without storing command text or secrets', () => {
  withTempStats((statsPath) => {
    assert.equal(loadStats().totalRuns, 0);
    assert.match(formatStatsReport(loadStats()), /No slim-ctx runs recorded yet/);

    assert.equal(
      recordRun({ format: 'pytest', stats: { rawTokens: 1000, slimTokens: 100 } }),
      true,
    );
    assert.equal(
      recordRun({ format: 'pytest', stats: { rawTokens: 500, slimTokens: 50 } }),
      true,
    );
    assert.equal(
      recordRun({ format: 'git-log', stats: { rawTokens: 300, slimTokens: 90 } }),
      true,
    );

    const rawFile = readFileSync(statsPath, 'utf8');
    assert.doesNotMatch(rawFile, /command|secret|token_value/i);

    const stats = loadStats();
    assert.equal(stats.totalRuns, 3);
    assert.equal(stats.totalRawTokens, 1800);
    assert.equal(stats.totalSlimTokens, 240);
    assert.equal(stats.totalSavedTokens, 1560);
    assert.equal(stats.byFormat.pytest.runs, 2);
    assert.equal(stats.byFormat['git-log'].savedTokens, 210);
    assert.equal(stats.recentRuns.length, 3);
    assert.equal(stats.recentRuns[0].format, 'git-log');

    const report = formatStatsReport(stats);
    assert.match(report, /3 runs/);
    assert.ok(report.includes(`${(1560).toLocaleString()} saved, -86.7%`));
    assert.match(report, /█/);
    assert.match(report, /pytest/);

    assert.equal(resetStats(), true);
    assert.equal(loadStats().totalRuns, 0);
  });
});

test('CLI stats subcommand prints report, JSON, and supports --reset', () => {
  withTempStats((statsPath) => {
    const env = { ...process.env, SLIM_CTX_STATS_PATH: statsPath };
    const sample = `${'info ok\n'.repeat(25)}ERROR: failed\n`;
    execFileSync(process.execPath, [BIN, '--no-stats'], { input: sample, encoding: 'utf8', env });

    const text = execFileSync(process.execPath, [BIN, 'stats'], { encoding: 'utf8', env });
    assert.match(text, /slim-ctx local stats \(1 run\)/);

    const json = JSON.parse(
      execFileSync(process.execPath, [BIN, 'stats', '--json'], { encoding: 'utf8', env }),
    );
    assert.equal(json.totalRuns, 1);

    execFileSync(process.execPath, [BIN, 'stats', '--reset'], { encoding: 'utf8', env });
    const afterReset = JSON.parse(
      execFileSync(process.execPath, [BIN, 'stats', '--json'], { encoding: 'utf8', env }),
    );
    assert.equal(afterReset.totalRuns, 0);
  });
});

test('legacy totals survive migration and UTC windows exclude older runs', () => {
  withTempStats((path) => {
    writeFileSync(path, JSON.stringify({ version: 1, totalRuns: 7 }));
    assert.equal(loadStats().schemaVersion, 1);
    assert.equal(loadStats().totalRuns, 7);
    assert.equal(loadStats(1).totalRuns, 0);
    recordRun({ format: 'lint', stats: { rawTokens: 50, slimTokens: 20 } });
    const stats = loadStats();
    assert.equal(stats.totalRuns, 8);
    const [day] = Object.values(stats.daily);
    assert.equal(day.compressedTokens, 20);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    stats.daily[yesterday] = day;
    writeFileSync(path, JSON.stringify(stats));
    const result = JSON.parse(execFileSync(process.execPath, [BIN, 'stats', '--since', '1', '--json']));
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.totalRuns, 1);
    assert.equal(result.totalSavedTokens, 30);
    assert.equal(loadStats(2).byFormat.lint.runs, 2);
    for (const value of ['0', '-1', '1.5', 'abc']) {
      assert.throws(() => execFileSync(process.execPath, [BIN, 'stats', '--since', value], { stdio: 'pipe' }),
        /positive whole number/);
    }
  });
});

test('stats filters by format and exports daily CSV without command data', () => {
  withTempStats(() => {
    recordRun({ format: 'pytest', stats: { rawTokens: 100, slimTokens: 40 } });
    recordRun({ format: 'git-log', stats: { rawTokens: 90, slimTokens: 30 } });
    const filtered = filterStatsByFormat(loadStats(), 'pytest');
    assert.equal(filtered.totalRuns, 1);
    assert.deepEqual(Object.keys(filtered.byFormat), ['pytest']);
    const csv = formatStatsCsv(filtered);
    assert.match(csv, /^date,runs,rawTokens,compressedTokens,savedTokens\n/);
    assert.match(csv, /,1,100,40,60$/m);
    assert.doesNotMatch(csv, /git-log|command|secret/);
  });
});

test('CLI stats supports format and CSV while rejecting conflicting modes', () => {
  withTempStats((statsPath) => {
    const env = { ...process.env, SLIM_CTX_STATS_PATH: statsPath };
    execFileSync(process.execPath, [BIN, '--format', 'pytest', '--no-stats'], {
      input: 'passed\n', encoding: 'utf8', env,
    });
    execFileSync(process.execPath, [BIN, '--format', 'git-log', '--no-stats'], {
      input: 'commit abc\n', encoding: 'utf8', env,
    });
    const csv = execFileSync(process.execPath, [BIN, 'stats', '--format', 'pytest', '--csv'], { encoding: 'utf8', env });
    assert.match(csv, /^date,runs,rawTokens,compressedTokens,savedTokens/);
    assert.doesNotMatch(csv, /git-log/);
    for (const args of [['--csv', '--json'], ['--csv', '--reset']]) {
      const result = spawnSync(process.execPath, [BIN, 'stats', ...args], { encoding: 'utf8', env });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Cannot combine --csv/);
    }
  });
});
