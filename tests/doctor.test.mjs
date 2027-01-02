import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatDoctorReport, runDoctor } from '../src/doctor.js';

test('doctor reports configured vs ready tools, hook state, and flags stray quote in Windows PATH', () => {
  const root = mkdtempSync(join(tmpdir(), 'slim-ctx-doc-'));
  const oldStatsPath = process.env.SLIM_CTX_STATS_PATH;
  const oldDataDir = process.env.SLIM_CTX_DATA_DIR;
  try {
    const dataDir = join(root, 'empty-data');
    process.env.SLIM_CTX_STATS_PATH = join(dataDir, 'stats.json');
    process.env.SLIM_CTX_DATA_DIR = dataDir;
    const home = join(root, 'home');
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(join(home, '.cursor'), { recursive: true });
    writeFileSync(
      join(home, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { 'slim-ctx': { command: 'npx', args: ['-y', 'github:GreatJack12/slim-ctx', '--mcp'] } } }),
    );
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: {} }));

    const report = runDoctor({
      envOpts: {
        home,
        cwd: root,
        platform: 'win32',
        env: { PATH: 'C:\\Windows\\System32\\OpenSSH";C:\\Users\\test\\AppData\\Roaming\\npm' },
      },
    });

    assert.equal(report.claudeHook, 'not-enabled');
    assert.equal(report.pathIssues.length, 1);
    assert.match(report.pathIssues[0], /OpenSSH/);

    const cursor = report.tools.find((t) => t.id === 'cursor');
    const claude = report.tools.find((t) => t.id === 'claude-code');
    assert.equal(cursor.status, 'configured');
    assert.equal(claude.status, 'detected-not-added');

    const text = formatDoctorReport(report);
    assert.match(text, /slim-ctx doctor/);
    assert.match(text, /\[ok\].*Cursor/);
    assert.match(text, /\[ready\].*Claude Code/);
    assert.match(text, /\[warn\].*Stray quote in PATH/);
    assert.equal(report.lastRun.exists, false);
    assert.equal(report.stats.parseStatus, 'missing');
  } finally {
    if (oldStatsPath === undefined) delete process.env.SLIM_CTX_STATS_PATH;
    else process.env.SLIM_CTX_STATS_PATH = oldStatsPath;
    if (oldDataDir === undefined) delete process.env.SLIM_CTX_DATA_DIR;
    else process.env.SLIM_CTX_DATA_DIR = oldDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('doctor reports last-run size and valid stats JSON', () => {
  const root = mkdtempSync(join(tmpdir(), 'slim-ctx-doc-'));
  const oldStatsPath = process.env.SLIM_CTX_STATS_PATH;
  const oldDataDir = process.env.SLIM_CTX_DATA_DIR;
  try {
    const dataDir = join(root, 'data');
    const statsPath = join(dataDir, 'stats.json');
    mkdirSync(dataDir, { recursive: true });
    const path = join(dataDir, 'last-run.txt');
    writeFileSync(path, 'raw output\n');
    const modified = new Date(Date.now() - 3600_000);
    utimesSync(path, modified, modified);
    writeFileSync(statsPath, JSON.stringify({ totalRuns: 2, totalSavedTokens: 10 }));
    process.env.SLIM_CTX_STATS_PATH = statsPath;
    process.env.SLIM_CTX_DATA_DIR = dataDir;

    const report = runDoctor({ envOpts: { home: root, cwd: root, env: {} } });
    assert.equal(report.lastRun.exists, true);
    assert.equal(report.lastRun.bytes, Buffer.byteLength('raw output\n'));
    assert.equal(report.lastRun.readable, true);
    assert.ok(report.lastRun.ageSeconds >= 3600);
    assert.ok(formatDoctorReport(report).includes(`11 bytes, ${report.lastRun.ageSeconds.toLocaleString()}s ago`));
    assert.doesNotMatch(formatDoctorReport(report), /raw output/);

    rmSync(path);
    mkdirSync(path);
    const blocked = runDoctor({ envOpts: { home: root, cwd: root, env: {} } });
    assert.equal(blocked.lastRun.readable, false);
    assert.match(formatDoctorReport(blocked), /last-run.*unreadable/);
    assert.equal(report.stats.parseStatus, 'ok');
  } finally {
    if (oldStatsPath === undefined) delete process.env.SLIM_CTX_STATS_PATH;
    else process.env.SLIM_CTX_STATS_PATH = oldStatsPath;
    if (oldDataDir === undefined) delete process.env.SLIM_CTX_DATA_DIR;
    else process.env.SLIM_CTX_DATA_DIR = oldDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('doctor warns about corrupt stats JSON without exposing file contents', () => {
  const root = mkdtempSync(join(tmpdir(), 'slim-ctx-doc-'));
  const oldStatsPath = process.env.SLIM_CTX_STATS_PATH;
  try {
    const statsPath = join(root, 'stats.json');
    writeFileSync(statsPath, '{"secret":"do not print"');
    process.env.SLIM_CTX_STATS_PATH = statsPath;

    const report = runDoctor({ envOpts: { home: root, cwd: root, env: {} } });
    assert.equal(report.stats.parseStatus, 'invalid');
    const text = formatDoctorReport(report);
    assert.match(text, /invalid JSON/);
    assert.doesNotMatch(text, /do not print/);
  } finally {
    if (oldStatsPath === undefined) delete process.env.SLIM_CTX_STATS_PATH;
    else process.env.SLIM_CTX_STATS_PATH = oldStatsPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test('doctor reports a corrupt MCP config by position and hint, without quoting its contents', () => {
  const root = mkdtempSync(join(tmpdir(), 'slim-ctx-doc-'));
  const oldStatsPath = process.env.SLIM_CTX_STATS_PATH;
  const oldDataDir = process.env.SLIM_CTX_DATA_DIR;
  try {
    const dataDir = join(root, 'data');
    process.env.SLIM_CTX_STATS_PATH = join(dataDir, 'stats.json');
    process.env.SLIM_CTX_DATA_DIR = dataDir;
    const home = join(root, 'home');
    mkdirSync(join(home, '.cursor'), { recursive: true });
    mkdirSync(join(home, '.lmstudio'), { recursive: true });
    writeFileSync(join(home, '.cursor', 'mcp.json'), '{"mcpServers": {"x": {"env": {"TOKEN": "sk-secret-123"}, oops}}');
    writeFileSync(join(home, '.lmstudio', 'mcp.json'), JSON.stringify({ mcpServers: {} }));

    const report = runDoctor({ envOpts: { home, cwd: root, platform: 'linux', env: { PATH: '' } } });
    const cursor = report.tools.find((t) => t.id === 'cursor');
    assert.equal(cursor.status, 'error');
    assert.equal(cursor.configStatus, 'invalid-json');
    assert.match(cursor.message, /Invalid JSON.*left untouched.*To fix:/);
    const lmstudio = report.tools.find((t) => t.id === 'lmstudio');
    assert.equal(lmstudio.configStatus, 'ok');

    const everything = JSON.stringify(report) + formatDoctorReport(report);
    assert.doesNotMatch(everything, /sk-secret-123|oops/);
    assert.match(formatDoctorReport(report), /\[error\].*Cursor.*Invalid JSON/);
  } finally {
    if (oldStatsPath === undefined) delete process.env.SLIM_CTX_STATS_PATH;
    else process.env.SLIM_CTX_STATS_PATH = oldStatsPath;
    if (oldDataDir === undefined) delete process.env.SLIM_CTX_DATA_DIR;
    else process.env.SLIM_CTX_DATA_DIR = oldDataDir;
    rmSync(root, { recursive: true, force: true });
  }
});
