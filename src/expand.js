/**
 * Persisted last-run raw output for `slim-ctx expand`, mirroring the MCP
 * `expand_output` tool for terminal users. Only the most recent run is kept,
 * capped to the trailing 2 MB, in the slim-ctx data directory
 * (`SLIM_CTX_DATA_DIR`, else alongside the stats file in ~/.slim-ctx).
 * Set `SLIM_CTX_NO_SAVE=1` to opt out of persisting raw output.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const MAX_RAW_BYTES = 2 * 1024 * 1024;
export const MAX_EXPAND_LINES = 200;

export function getDataDir() {
  if (process.env.SLIM_CTX_DATA_DIR) return process.env.SLIM_CTX_DATA_DIR;
  if (process.env.SLIM_CTX_STATS_PATH) return dirname(process.env.SLIM_CTX_STATS_PATH);
  return join(homedir(), '.slim-ctx');
}

export function getLastRunPath() {
  return join(getDataDir(), 'last-run.txt');
}

/** Save raw output (trailing `maxBytes`) for a later `expand`. Never throws. */
export function saveLastRaw(rawText, maxBytes = MAX_RAW_BYTES) {
  if (process.env.SLIM_CTX_NO_SAVE === '1') return false;
  try {
    const buf = Buffer.from(String(rawText ?? ''), 'utf8');
    let capped = buf;
    if (buf.length > maxBytes) {
      capped = buf.subarray(buf.length - maxBytes);
      // Drop a potentially split leading line, like the MCP file reader.
      const nl = capped.indexOf(0x0a);
      if (nl !== -1) capped = capped.subarray(nl + 1);
    }
    mkdirSync(getDataDir(), { recursive: true });
    writeFileSync(getLastRunPath(), capped, { mode: 0o600 });
    return true;
  } catch {
    // Read-only or restricted environment: never fail a command over this.
    return false;
  }
}

/** The saved raw output, or null when no run has been saved yet. */
export function loadLastRaw() {
  try {
    return readFileSync(getLastRunPath(), 'utf8');
  } catch {
    return null;
  }
}

/** Parse `--lines <start>-<end>` (or a single line number). Null when invalid. */
export function parseLineRange(value) {
  const match = /^(\d+)(?:-(\d+))?$/.exec(String(value ?? '').trim());
  if (!match) return null;
  const startLine = Number(match[1]);
  const endLine = match[2] === undefined ? startLine : Number(match[2]);
  if (startLine < 1 || endLine < startLine) return null;
  return { startLine, endLine };
}

/**
 * Search (case-insensitive, 2 lines of context) or slice raw output,
 * returning at most MAX_EXPAND_LINES lines. Same shape as MCP expand_output.
 */
export function expandRaw(text, { query, startLine, endLine, label = 'last run' } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (query) {
    const needle = String(query).toLowerCase();
    const keep = new Set();
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].toLowerCase().includes(needle)) {
        for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 2); j += 1) keep.add(j);
      }
    }
    const sorted = [...keep].sort((a, b) => a - b);
    if (!sorted.length) return `[${label} · ${lines.length} raw lines] No matches for "${query}".`;
    const capped = sorted.slice(0, MAX_EXPAND_LINES);
    const body = capped.map((i) => `${i + 1}: ${lines[i]}`).join('\n');
    const note =
      sorted.length > capped.length
        ? `\n... (${sorted.length - capped.length} more matching lines truncated)`
        : '';
    return `[${label} · ${sorted.length} line(s) matched "${query}"]\n${body}${note}`;
  }
  const start = Number.isFinite(startLine) && startLine > 0 ? Math.floor(startLine) : 1;
  const requestedEnd =
    Number.isFinite(endLine) && endLine >= start
      ? Math.floor(endLine)
      : Math.min(lines.length, start + MAX_EXPAND_LINES - 1);
  const end = Math.min(lines.length, requestedEnd, start + MAX_EXPAND_LINES - 1);
  const body = lines
    .slice(start - 1, end)
    .map((line, idx) => `${start + idx}: ${line}`)
    .join('\n');
  return `[${label} · lines ${start}-${end} of ${lines.length}]\n${body}`;
}
