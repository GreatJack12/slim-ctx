import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandRaw, loadLastRaw, parseLineRange, saveLastRaw } from '../src/expand.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = resolve(ROOT, 'bin/slim-ctx.mjs');

function withTempDataDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'slim-ctx-expand-'));
  const prev = process.env.SLIM_CTX_DATA_DIR;
  process.env.SLIM_CTX_DATA_DIR = dir;
  try {
    return fn(dir);
  } finally {
    if (prev === undefined) delete process.env.SLIM_CTX_DATA_DIR;
    else process.env.SLIM_CTX_DATA_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('save/load round-trips and caps to the trailing bytes', () => {
  withTempDataDir(() => {
    assert.equal(loadLastRaw(), null);
    assert.equal(saveLastRaw('one\ntwo\nthree\n'), true);
    assert.equal(loadLastRaw(), 'one\ntwo\nthree\n');
    // Cap drops the split leading line, keeping whole trailing lines.
    assert.equal(saveLastRaw('aaaa\nbbbb\ncccc\n', 10), true);
    assert.equal(loadLastRaw(), 'cccc\n');
  });
});

test('parseLineRange accepts a-b and single lines, rejects junk', () => {
  assert.deepEqual(parseLineRange('10-40'), { startLine: 10, endLine: 40 });
  assert.deepEqual(parseLineRange('7'), { startLine: 7, endLine: 7 });
  assert.equal(parseLineRange('40-10'), null);
  assert.equal(parseLineRange('0-5'), null);
  assert.equal(parseLineRange('abc'), null);
});

test('expandRaw searches with context and slices at most 200 lines', () => {
  const text = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n');
  const found = expandRaw(text, { query: 'LINE 150' });
  assert.match(found, /148: line 148/);
  assert.match(found, /150: line 150/);
  assert.match(found, /152: line 152/);
  assert.doesNotMatch(found, /147: line 147/);
  assert.match(expandRaw(text, { query: 'nope' }), /No matches for "nope"/);

  const sliced = expandRaw(text, { startLine: 11, endLine: 13 });
  assert.match(sliced, /lines 11-13 of 300/);
  assert.match(sliced, /13: line 13/);

  const capped = expandRaw(text, { startLine: 1, endLine: 300 });
  assert.match(capped, /lines 1-200 of 300/);
  assert.doesNotMatch(capped, /201: line 201/);
});

test('CLI: run saves raw output, expand --query/--lines reads it back', () => {
  withTempDataDir((dir) => {
    const env = {
      ...process.env,
      SLIM_CTX_DATA_DIR: dir,
      SLIM_CTX_STATS_PATH: join(dir, 'stats.json'),
    };
    const run = (args, input) =>
      spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, input });

    const missing = run(['expand']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /No previous raw output saved yet/);

    const sample = Array.from({ length: 30 }, (_, i) => `Module ${i + 1} ok`).join('\n') + '\n';
    const compressed = run(['--no-stats'], sample);
    assert.equal(compressed.status, 0, compressed.stderr);

    const query = run(['expand', '--query', 'Module 7']);
    assert.equal(query.status, 0, query.stderr);
    assert.match(query.stdout, /7: Module 7 ok/);

    const lines = run(['expand', '--lines', '11-13']);
    assert.equal(lines.status, 0, lines.stderr);
    assert.match(lines.stdout, /11: Module 11 ok/);
    assert.match(lines.stdout, /13: Module 13 ok/);
    assert.doesNotMatch(lines.stdout, /14: Module 14/);

    const bad = run(['expand', '--lines', 'soon']);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--lines must look like 10-40/);
  });
});
