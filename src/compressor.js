/**
 * Format-aware, zero-dependency output compressor for AI coding agents.
 * Strips ANSI/progress noise and folds passing/repetitive lines while keeping
 * every error, warning, stack trace header, file path, line number, and summary.
 */

import {
  detectFormat, isFormatterCheck, JVM_BUILD_PROGRESS_RE, GH_ACTIONS_TIMESTAMP_RE,
  PYTHON_TRACEBACK, PYTHON_FRAME_RE, GIT_TRANSFER_PROGRESS_RE, TERRAFORM_REFRESH_RE, COVERAGE_HEADER_RE, COVERAGE_SEPARATOR_RE,
} from './detect.js';

const ANSI_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

/** Best-effort filtering before compression, truncation or history storage. */
export function redactSecrets(text) {
  return String(text ?? '').replace(ANSI_RE, '')
    .replace(/(\bBearer[ \t]+)[a-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
    .replace(/\b(?:(?:ghp_|github_pat_|sk-)[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16}\b)/g, '[REDACTED]')
    .replace(/(\b(?:password|secret|api_key)[ \t]*=[ \t]*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s,;&]+)/gi, '$1[REDACTED]')
    .replace(/\b(postgres(?:ql)?|mysql|rediss?|mongodb(?:\+srv)?|amqp):\/\/([^/\s@]*):([^/\s@]+)@/gi, '$1://$2:[REDACTED]@');
}

const ERROR_LINE_RE =
  /\b(error|err|fail|failed|failure|exception|traceback|panic|panicked|fatal|assertionerror|syntaxerror|typeerror|referenceerror|segfault|not ok|error\[e\d+\]|error ts\d+|caused by)\b/i;

const CHARS_PER_TOKEN = 4;

export function estimateTokens(text) {
  if (!text) return 0;
  // Standard heuristic (~4 chars/token for English/code mix)
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function isValidTokenBudget(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/**
 * Remove ANSI escape sequences and simulate terminal carriage-return overwrites
 * so progress bars collapse to their final state instead of repeating 500×.
 */
export function cleanTerminalText(raw) {
  const noAnsi = String(raw ?? '').replace(ANSI_RE, '');
  const lines = noAnsi.replace(/\r\n/g, '\n').split('\n');
  const resolved = [];

  for (const line of lines) {
    if (!line.includes('\r')) {
      resolved.push(line);
      continue;
    }
    const parts = line.split('\r').filter((p) => p.length > 0);
    resolved.push(parts.length > 0 ? parts[parts.length - 1] : '');
  }

  return resolved.join('\n');
}

function collapseConsecutiveDuplicates(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let j = i + 1;
    while (j < lines.length && lines[j] === line) j += 1;
    out.push(line);
    const count = j - i;
    if (count > 2) {
      out.push(`  ... (repeated ${count - 1} more times)`);
    } else if (count === 2) {
      out.push(line);
    }
    i = j;
  }
  return out;
}

function compressSecurityScan(lines) {
  // Fold repetitive progress, box-drawing chrome, and reference-link boilerplate
  // from Semgrep and Bandit while keeping every finding, location, severity,
  // CWE, snippet line, and summary intact.
  const out = [];
  let omitted = 0;
  const flush = () => {
    if (omitted > 0) {
      out.push(`... (${omitted} security scan boilerplate line${omitted === 1 ? '' : 's'} omitted)`);
      omitted = 0;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const isBanditNoise =
      /^-{10,}$/.test(trimmed) ||
      /^More Info:\s+https?:\/\/bandit\.readthedocs\.io\//.test(trimmed) ||
      /^Files skipped \(\d+\):/.test(trimmed) ||
      /^Total lines skipped \(#nosec\):/.test(trimmed);
    const isSemgrepNoise =
      /^[┌└│├┤┬┴┼─━═]{4,}/.test(trimmed) ||
      /^[┆⋮]\s*$/.test(trimmed) ||
      /^Details:\s+https?:\/\/sg\.run\//.test(trimmed) ||
      /^(?:Ran \d+ rules? on \d+ files?:|Waiting for .*scan)/i.test(trimmed) ||
      /^Scanning \d+ files?/.test(trimmed);
    if (isBanditNoise || isSemgrepNoise) {
      omitted += 1;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out;
}

function compressDockerBuild(lines) {
  // BuildKit interleaves step output. Only omit known transfer chatter from
  // steps that actually completed, never the output of a failing or unfinished step.
  const done = new Set();
  const protectedSteps = new Set();
  const pulled = new Set();
  for (const line of lines) {
    const step = /^#(\d+) (.*)$/.exec(line);
    if (step) {
      const [, id, message] = step;
      if (/^(?:DONE \d+(?:\.\d+)?s|CACHED)$/.test(message)) done.add(id);
      if (ERROR_LINE_RE.test(message) || /\bwarn(?:ing)?\b/i.test(message) ||
          /^(?:exporting|writing image|naming to|unpacking)/.test(message)) protectedSteps.add(id);
    }
    const layer = /^([a-f0-9]{12,64}): Pull complete$/.exec(line);
    if (layer) pulled.add(layer[1]);
  }

  let omitted = 0;
  const out = [];
  for (const line of lines) {
    const step = /^#(\d+) (.*)$/.exec(line);
    const layer = /^([a-f0-9]{12,64}): (.*)$/.exec(line);
    const buildKitProgress = step && done.has(step[1]) && !protectedSteps.has(step[1]) &&
      (/^(?:DONE \d+(?:\.\d+)?s|CACHED)$/.test(step[2]) ||
        /^transferring (?:dockerfile|context): [\d.]+[kKMGT]?B(?: \d+(?:\.\d+)?s)?(?: done)?$/.test(step[2]) ||
        /^sha256:[a-f0-9]+ [\d.]+[kKMGT]?B \/ [\d.]+[kKMGT]?B(?: \d+(?:\.\d+)?s)?(?: done)?$/.test(step[2]) ||
        /^extracting sha256:[a-f0-9]+(?: \d+(?:\.\d+)?s)?(?: done)?$/.test(step[2]));
    const legacyProgress = layer && pulled.has(layer[1]) &&
      (/^(?:Pulling fs layer|Waiting|Verifying Checksum|Download complete|Pull complete)$/.test(layer[2]) ||
        /^(?:Downloading|Extracting) \[[ =>]+\] [\d.]+[kKMGT]?B\/[\d.]+[kKMGT]?B$/.test(layer[2]));
    if (buildKitProgress || legacyProgress) {
      omitted += 1;
      continue;
    }
    if (omitted) {
      out.push(`... (${omitted} Docker build progress lines omitted)`);
      omitted = 0;
    }
    out.push(line);
  }
  if (omitted) out.push(`... (${omitted} Docker build progress lines omitted)`);
  return out;
}

function compressBazel(lines) {
  // Bazel repeats action progress, loading/analyzing chatter and passing test
  // rows. Fold only those known boring lines; keep every diagnostic, test
  // output block, failing target, log path and summary line verbatim.
  const progress =
    /^\[\d[\d,]* \/ [\d,]+\] /;
  const chatter =
    /^(?:(?:Loading|Analyzing): .+|INFO: (?:Analyzed (?:target|targets|\d+)|Found \d+ targets?)\b.*)$/;
  const passedTarget =
    /^\/\/\S+:\S+\s+(?:\(cached\)\s+)?PASSED\b/;
  const diagnostic = (line) =>
    ERROR_LINE_RE.test(line) || /\bwarn(?:ing)?\b/i.test(line) ||
    /:\d+(?::\d+)?\s*:/.test(line) || /^##\[/.test(line);

  let omitted = 0;
  const out = [];
  const flush = () => {
    if (omitted > 0) {
      out.push(`... (${omitted} Bazel progress lines omitted)`);
      omitted = 0;
    }
  };

  for (const line of lines) {
    const boring = (progress.test(line) || chatter.test(line) || passedTarget.test(line)) &&
      !diagnostic(line);
    if (boring) {
      omitted += 1;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out;
}

function compressPythonTracebacks(lines) {
  if (!lines.includes(PYTHON_TRACEBACK)) return lines;
  const out = [];
  let inTraceback = false;
  const run = [];
  const flush = () => {
    // Keep both ends in full, including the source of the innermost call.
    if (run.length >= 4) {
      const refs = run.slice(1, -1).map((frame) => frame.ref);
      out.push(...run[0].raw);
      out.push(`  ... (${refs.length} library frames) ${refs.join(' -> ')}`);
      out.push(...run.at(-1).raw);
    } else {
      for (const frame of run) out.push(...frame.raw);
    }
    run.length = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const frame = inTraceback && PYTHON_FRAME_RE.exec(lines[i]);
    if (!frame) {
      flush();
      inTraceback = lines[i] === PYTHON_TRACEBACK;
      out.push(lines[i]);
      continue;
    }

    const [, file, line, name] = frame;
    const raw = [lines[i]];
    // A frame can include a source line and a Python 3.11+ caret range.
    if (/^    \S/.test(lines[i + 1])) {
      raw.push(lines[++i]);
      if (/^    [ ~^]*[~^]$/.test(lines[i + 1])) raw.push(lines[++i]);
    }
    const source = raw[1] || '';
    const diagnostic = isDiagnosticOrSummary(source, i, lines) || /Warning\b|\bexit(?:ed)?\b/i.test(source);
    if (!diagnostic && /(?:^|[\\/])(?:site|dist)-packages[\\/]/.test(file)) {
      run.push({ raw, ref: `${file}:${line} in ${name}` });
    } else {
      flush();
      out.push(...raw);
    }
  }
  flush();
  return out;
}

function compressTerraform(lines) {
  // Only fold recognizable pre-plan refresh/read status and plain scalar
  // unchanged attributes in in-place resource updates. Keep nested and
  // multiline values, action lines, resource identity and diagnostics intact.
  const update = /^  ~ resource "[^"]+" "[^"]+" \{$/;
  const scalar = /^ {8}([\w-]+)\s*=\s*(?:"[^"\\/:]*"|true|false|null|-?\d+(?:\.\d+)?)\s*$/;
  const important = (line) => ERROR_LINE_RE.test(line) ||
    /\b(?:warn(?:ing)?|sensitiv\w*|secret\w*|token\w*|password\w*)\b/i.test(line);
  const identity = /(?:^|_)(?:id|name|arn|path|key|address|type)(?:_|$)/i;

  const out = [];
  let prePlan = true;
  let inUpdate = false;
  let heredocEnd = null;
  let framedDiagnostic = false;
  let plainDiagnostic = false;
  let pending = [];
  let pendingKind = '';
  const flush = () => {
    if (pending.length) {
      const marker = `... (${pending.length} Terraform ${pendingKind} lines omitted)`;
      if (marker.length < pending.join('\n').length) out.push(marker);
      else out.push(...pending);
      pending = [];
      pendingKind = '';
    }
  };
  const fold = (line, kind) => {
    if (pendingKind !== kind) flush();
    pendingKind = kind;
    pending.push(line);
  };

  for (const line of lines) {
    if (heredocEnd !== null) {
      flush();
      out.push(line);
      if (line.trim().replace(/^[+~-]\s+/, '') === heredocEnd) heredocEnd = null;
      continue;
    }
    if (/^\s*╷/.test(line)) framedDiagnostic = true;
    if (/^\s*(?:Error|Warning):/.test(line)) plainDiagnostic = true;
    if (framedDiagnostic || plainDiagnostic || /^\s*│/.test(line)) {
      flush();
      out.push(line);
      if (/^\s*╵/.test(line)) framedDiagnostic = false;
      continue;
    }
    if (/^(?:Terraform|OpenTofu) (?:used|will perform|planned|has compared|encountered)\b/.test(line) ||
        /^\s*#\s|^\s*[+~-]+\/?[+~-]*\s+(?:resource|data)\b|^Plan:/.test(line)) prePlan = false;
    if (update.test(line)) {
      inUpdate = true;
    } else if (/^ {4}\}\s*$/.test(line) || /^\s*#\s+\S+\s+(?:will be|must be)/.test(line)) {
      inUpdate = false;
    }
    // A heredoc can contain text that looks like an unchanged attribute.
    // Do not interpret any body line until its end marker.
    const opener = /<<-?\s*([A-Za-z_][\w-]*)\s*$/.exec(line);
    if (opener) heredocEnd = opener[1];
    const attr = inUpdate && heredocEnd === null && scalar.exec(line);
    if (prePlan && TERRAFORM_REFRESH_RE.test(line) && !important(line)) {
      fold(line, 'refresh/read');
    } else if (attr && !identity.test(attr[1]) && !important(line)) {
      fold(line, 'unchanged attribute');
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out;
}

// dbt run / dbt test: fold the START, OK and PASS rows. ERROR, FAIL and WARN rows, compiled SQL paths, database
// errors and the final `Done. PASS=.. WARN=.. ERROR=..` line stay.
const DBT_PASS_RE = /^(?:\d{2}:\d{2}:\d{2}\s+)?\d+ of \d+ (?:START|OK|PASS)\b/;

function compressDbt(lines) {
  const out = [];
  let omitted = 0;
  const flush = () => {
    if (omitted > 0) {
      out.push(`... (${omitted} START and passing model/test rows omitted)`);
      omitted = 0;
    }
  };
  for (const line of lines) {
    if (DBT_PASS_RE.test(line)) {
      omitted += 1;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out;
}

function compressGitTransfer(lines) {
  // Retain each phase's last observed progress (even if the transfer stopped)
  // and every completed summary. Exact matching keeps custom remote output.
  let omitted = 0;
  const out = [];
  const flush = () => {
    if (omitted) out.push(`... (${omitted} Git transfer progress lines omitted)`);
    omitted = 0;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const match = GIT_TRANSFER_PROGRESS_RE.exec(lines[i]);
    const next = GIT_TRANSFER_PROGRESS_RE.exec(lines[i + 1] ?? '');
    if (match && !match[2] && next?.[1] === match[1]) {
      omitted += 1;
      continue;
    }
    flush();
    out.push(lines[i]);
  }
  flush();
  return out;
}

// A complete coverage.py table is required before omitting any metrics.
function readCoverageTable(lines, start) {
  const header = COVERAGE_HEADER_RE.exec(lines[start]);
  if (!header || !COVERAGE_SEPARATOR_RE.test(lines[start + 1] ?? '')) return null;
  const branch = Boolean(header[1]);
  const row = branch
    ? /^(.+?)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+(?:\.\d+)?)%(?:[ \t]+(\S.*))?[ \t]*$/
    : /^(.+?)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+(?:\.\d+)?)%(?:[ \t]+(\S.*))?[ \t]*$/;
  const records = [];
  const parse = (line) => {
    const m = row.exec(line);
    if (!m) return null;
    const name = m[1].trim();
    if (name !== 'TOTAL' && !/\.pyw?$/.test(name)) return null;
    const stmts = Number(m[2]), miss = Number(m[3]);
    const branches = branch ? Number(m[4]) : 0;
    const partial = branch ? Number(m[5]) : 0;
    const percent = Number(m[branch ? 6 : 4]);
    const missing = m[branch ? 7 : 5];
    if (![stmts, miss, branches, partial].every(Number.isSafeInteger) || miss > stmts || partial > branches || percent > 100) return null;
    return { name, covered: miss === 0 && partial === 0 && percent === 100 && !missing };
  };
  let end = start + 2;
  // With --skip-covered and no remaining rows, coverage.py prints TOTAL immediately.
  const emptyTable = parse(lines[end] ?? '')?.name === 'TOTAL';
  if (!emptyTable) {
    for (; end < lines.length && !COVERAGE_SEPARATOR_RE.test(lines[end]); end++) {
      const record = parse(lines[end]);
      if (!record || record.name === 'TOTAL') return { end: lines.length, lines: lines.slice(start), protectedLines: lines.slice(start, end) };
      records.push({ ...record, raw: lines[end] });
    }
  }
  const totalIndex = emptyTable ? end : end + 1;
  if (totalIndex >= lines.length || parse(lines[totalIndex])?.name !== 'TOTAL') {
    return { end: lines.length, lines: lines.slice(start), protectedLines: lines.slice(start, end + 1) };
  }
  const output = lines.slice(start, start + 2);
  let run = [];
  const flush = () => {
    if (!run.length) return;
    const marker = `... (${run.length} fully covered module rows folded: ${run.map((r) => r.name).join(', ')})`;
    const raw = run.map((r) => r.raw);
    if (marker.length < raw.join('\n').length) output.push(marker);
    else for (const item of raw) output.push(item);
    run = [];
  };
  for (const record of records) {
    if (record.covered) run.push(record);
    else { flush(); output.push(record.raw); }
  }
  flush();
  if (!emptyTable) output.push(lines[end]);
  output.push(lines[totalIndex]);
  // coverage.py --skip-covered emits a summary after TOTAL, even if all rows were skipped.
  let next = totalIndex + 1;
  if (/^\s*\d+ files? skipped due to complete coverage\.\s*$/.test(lines[next + 1] ?? '') && !lines[next]?.trim()) {
    output.push(lines[next], lines[next + 1]);
    next += 2;
  } else if (/^\s*\d+ files? skipped due to complete coverage\.\s*$/.test(lines[next] ?? '')) {
    output.push(lines[next++]);
  }
  return { end: next, lines: output, protectedLines: output };
}

function compressPytest(lines, coverageKeep) {
  const out = [];
  let passedOmitted = 0;
  let inFailureSection = false;
  let inSummary = false;

  const flushPassed = () => {
    if (passedOmitted > 0) {
      out.push(`... (${passedOmitted} passed test lines omitted)`);
      passedOmitted = 0;
    }
  };

  const first = lines.findIndex((line) => line.trim() !== '');
  const standaloneCoverage = first >= 0 && COVERAGE_HEADER_RE.test(lines[first]) &&
    COVERAGE_SEPARATOR_RE.test(lines[first + 1] ?? '');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // pytest-cov emits a section heading after failure/warning sections.
    if (/^[=_-]{3,}\s*(?:tests coverage|coverage(?::\s*platform\b.*?)?)\s*[=_-]{3,}$/.test(line)) {
      flushPassed();
      inFailureSection = false;
      inSummary = false;
      out.push(line);
      continue;
    }
    if (!inFailureSection && !inSummary) {
      const table = readCoverageTable(lines, i);
      if (table) {
        flushPassed();
        for (const item of table.lines) out.push(item);
        for (const item of table.protectedLines) coverageKeep.add(item);
        i = table.end - 1;
        continue;
      }
    }
    if (standaloneCoverage) {
      out.push(line);
      continue;
    }

    if (/^={2,}\s*(FAILURES|ERRORS)\s*={2,}/.test(line)) {
      flushPassed();
      inFailureSection = true;
      inSummary = false;
      out.push(line);
      continue;
    }
    if (/^={2,}\s*(short test summary info|warnings summary)\s*={2,}/i.test(line)) {
      flushPassed();
      inFailureSection = false;
      inSummary = true;
      out.push(line);
      continue;
    }
    if (/^={2,}.*\b(passed|failed|error|skipped|deselected|xfailed)\b.*={2,}$/i.test(line)) {
      flushPassed();
      inFailureSection = false;
      inSummary = false;
      out.push(line);
      continue;
    }

    if (inFailureSection || inSummary) {
      out.push(line);
      continue;
    }

    if (/\bPASSED\b/.test(line) && !/\bFAILED\b|\bERROR\b/.test(line)) {
      passedOmitted += 1;
      continue;
    }
    if (/^(\.|\s)+$/.test(line) && line.trim().length > 0) {
      passedOmitted += line.replace(/\s+/g, '').length;
      continue;
    }
    if (/^(platform |cachedir:|rootdir:|configfile:|plugins:|collected )/i.test(line)) {
      continue;
    }

    flushPassed();
    out.push(line);
  }
  flushPassed();
  return out;
}

function compressCargoTest(lines) {
  const out = [];
  let okOmitted = 0;
  let buildOmitted = 0;
  let inFailures = false;

  const flush = () => {
    if (buildOmitted > 0) {
      out.push(`... (${buildOmitted} compiling/downloading lines omitted)`);
      buildOmitted = 0;
    }
    if (okOmitted > 0) {
      out.push(`... (${okOmitted} passing tests omitted)`);
      okOmitted = 0;
    }
  };

  for (const line of lines) {
    if (/^\s*(Compiling|Downloading|Downloaded|Fresh|Checking)\s+/.test(line)) {
      buildOmitted += 1;
      continue;
    }
    if (/^failures:/.test(line)) {
      flush();
      inFailures = true;
      out.push(line);
      continue;
    }
    if (/^test result:/.test(line)) {
      flush();
      inFailures = false;
      out.push(line);
      continue;
    }
    if (inFailures) {
      out.push(line);
      continue;
    }
    if (/^\s*test .+ \.\.\. ok\s*$/.test(line)) {
      okOmitted += 1;
      continue;
    }
    if (/^\s*test .+ \.\.\. ignored\b/.test(line)) {
      continue;
    }
    if (line.trim() === '' && okOmitted > 0) {
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out;
}

function compressJsTest(lines) {
  const out = [];
  let passOmitted = 0;
  let inError = false;
  let denoOutput = false;
  let denoDiagnostics = false;
  const bun = lines.some((line) => /^bun test v\d/.test(line));
  const deno = lines.some((line) => /^running \d+ tests? from .+_test\.[cm]?[jt]sx?\s*$/.test(line));
  const isPass = (line) =>
    /^\s*(PASS|✓|✔|ok \d+)\s+/.test(line) ||
    (!ERROR_LINE_RE.test(line) && (
      (bun && /^\s*\(pass\)\s+.+\s+\[[\d.]+m?s\]\s*$/.test(line)) ||
      (deno && /^\S.*\s+\.\.\.\s+ok\s+\([\d.]+m?s\)\s*$/.test(line))
    ));

  const flushPass = () => {
    if (passOmitted > 0) {
      out.push(`... (${passOmitted} passing test lines omitted)`);
      passOmitted = 0;
    }
  };

  for (const line of lines) {
    if (deno && /^\s*-{5,}\s+(?:(?:pre-test|post-test)\s+)?output(?:\s+end)?\s+-{5,}\s*$/.test(line)) {
      flushPass();
      denoOutput = !/\boutput\s+end\b/.test(line);
      out.push(line);
      continue;
    }
    if (deno && !denoOutput && /^\s*ERRORS\s*$/.test(line)) denoDiagnostics = true;
    if (deno && (denoOutput || denoDiagnostics)) {
      flushPass();
      out.push(line);
      continue;
    }
    // Summary lines always stay
    if (/^\s*(Test Files|Tests|Start at|Duration|ℹ (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms))/.test(line)) {
      flushPass();
      inError = false;
      out.push(line);
      continue;
    }
    if (/^\s*(FAIL|×|✖|not ok|AssertionError|Error:|⎯{3,})/.test(line)) {
      flushPass();
      inError = true;
      out.push(line);
      continue;
    }
    if (inError) {
      if (isPass(line)) {
        inError = false;
        passOmitted += 1;
        continue;
      }
      out.push(line);
      continue;
    }
    if (
      isPass(line) ||
      /^\s*·\s+/.test(line)
    ) {
      passOmitted += 1;
      continue;
    }
    if (/^\s*>\s*$/.test(line)) continue;
    flushPass();
    out.push(line);
  }
  flushPass();
  return out;
}

// Playwright list/line reporter: `  ✓  1 [chromium] › a.spec.ts:3:5 › title (1.2s)`
// and `[1/5] [chromium] › a.spec.ts:3:5 › title`. Only passes that needed no retry are folded.
const PLAYWRIGHT_PASS_RE = /^\s*(?:[✓✔]\s+\d+\s.*›|\[\d+\/\d+\]\s.*›)/;

function compressPlaywrightTest(lines) {
  const out = [];
  let omitted = 0;
  const flush = () => {
    if (omitted > 0) {
      out.push(`... (${omitted} passing test lines omitted)`);
      omitted = 0;
    }
  };
  for (const line of lines) {
    if (PLAYWRIGHT_PASS_RE.test(line) && !/\(retry #\d+\)/.test(line)) {
      omitted += 1;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out;
}

// `curl -v`: fold connection/TLS chatter and boilerplate headers, keep the
// request line, status, key response headers, every curl error, and the body.
const CURL_KEEP_NOTE_RE =
  /\b(?:fail(?:ed)?|error|unable|could not|couldn't|timed out|timeout|refused|denied|problem|unknown|verif|no route|resolve|issue another request|redirect)/i;
const CURL_KEEP_HEADER_RE =
  /^< (?:HTTP\/|content-type:|location:|retry-after:|x-ratelimit-[^:]*:|www-authenticate:)/i;

function compressCurlVerbose(lines) {
  const out = [];
  let folded = 0;
  const flush = () => {
    if (folded > 0) {
      out.push(`* ... (${folded} connection and header lines omitted)`);
      folded = 0;
    }
  };
  for (const line of lines) {
    let keep = true;
    if (/^\* /.test(line)) keep = CURL_KEEP_NOTE_RE.test(line) || ERROR_LINE_RE.test(line);
    else if (/^> /.test(line)) keep = /^> [A-Z]+ \S+ HTTP\//.test(line);
    else if (/^< /.test(line)) keep = CURL_KEEP_HEADER_RE.test(line);
    else if (/^[{}] \[\d+ bytes data\]\s*$/.test(line)) keep = false;
    else if (/^[<>]\s*$/.test(line)) keep = false;
    if (keep) {
      flush();
      out.push(line);
    } else {
      folded += 1;
    }
  }
  flush();
  return out;
}

// `zig build` / `zig test`: fold passing test lines and successful build-step
// tree rows. Compiler errors, notes, failing tests and summaries are kept.
const ZIG_PASS_RE = /^(?:Test \[\d+\/\d+\] |\d+\/\d+ )\S.*?\.{3}\s?OK\s*$/;
const ZIG_STEP_OK_RE = /^\s*(?:[+└├]-|[└├]─)\s.*\b(?:success|cached)\b(?!.*\b(?:fail|error))/i;

function compressZig(lines) {
  const out = [];
  let omitted = 0;
  const flush = () => {
    if (omitted > 0) {
      out.push(`... (${omitted} passing test and build step lines omitted)`);
      omitted = 0;
    }
  };
  for (const line of lines) {
    if (ZIG_PASS_RE.test(line) || ZIG_STEP_OK_RE.test(line)) {
      omitted += 1;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out;
}

// `cypress run`: fold decorative box borders, the Run Starting info box, passing
// mocha-style `✓` rows and passing spec rows in the Run Finished table. Failing
// tests, assertion errors, screenshot/video paths and result counts are kept.
const CYPRESS_BORDER_RE = /^\s*(?:[┌└├╞╘╒][─═┬┴┼╪]*[┐┘┤╡╛╕]?|[─═]{10,})\s*$/;

function compressCypress(lines) {
  const out = [];
  let omitted = 0;
  let inStart = false;
  const flush = () => {
    if (omitted > 0) {
      out.push(`... (${omitted} passing test and banner lines omitted)`);
      omitted = 0;
    }
  };
  for (const line of lines) {
    if (/^\s*\(Run Starting\)\s*$/.test(line)) inStart = true;
    else if (/^\s*Running:\s/.test(line)) inStart = false;
    const isFolded =
      CYPRESS_BORDER_RE.test(line) ||
      (inStart && /^\s*│.*│\s*$/.test(line)) ||
      /^\s+✓\s/.test(line) ||
      /^\s*│\s+✔\s+\S+\.(?:cy|spec)\.\S+\s/.test(line);
    if (isFolded) {
      omitted += 1;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out;
}

// Elixir `mix compile` / `mix test`: fold compile chatter and all-pass dot rows.
// Rows that contain F, * or other marks, failures, warnings and summaries stay.
const ELIXIR_NOISE_RE = /^(?:Compiling \d+ files? \(\.ex\)|Generated \S+ app|==> \S+|Resolving Hex dependencies.*|Running ExUnit with seed:.*)\s*$/;

function compressElixir(lines) {
  const out = [];
  let omitted = 0;
  const flush = () => {
    if (omitted > 0) {
      out.push(`... (${omitted} compile and passing progress lines omitted)`);
      omitted = 0;
    }
  };
  for (const line of lines) {
    if (ELIXIR_NOISE_RE.test(line) || /^\.+\s*$/.test(line)) {
      omitted += 1;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out;
}

// webpack / esbuild: fold clean asset rows, module trees and esbuild size rows. ERROR/WARNING blocks, module
// paths with positions, and the compiled/Done summary stay.
const BUNDLER_FOLD_RES = [
  /^asset \S+ [\d.]+ (?:bytes|[KMG]iB) \[(?:emitted|compared for emit|cached)\].*$/,
  /^\s*(?:runtime|cacheable|orphan|built|code generated|javascript|css|asset|dependent) modules [\d.]+ (?:bytes|[KMG]iB).*$/,
  /^\s*modules by (?:path|extension|mime type) \S+.*$/,
  /^\s*(?:\.{1,2}\/|\(webpack\)|webpack\/|external )\S*(?: [\d.]+ (?:bytes|[KMG]iB))? \[(?:built|code generated|optional|cached|orphan)\](?: \[(?:built|code generated|cached|orphan)\])*\s*$/,
  /^\s+[^\s│]+\s+[\d.]+[kmg]?b\s*$/i,
];

function compressBundler(lines) {
  const out = [];
  let omitted = 0;
  const flush = () => {
    if (omitted > 0) {
      out.push(`... (${omitted} asset and module lines omitted)`);
      omitted = 0;
    }
  };
  for (const line of lines) {
    if (!ERROR_LINE_RE.test(line) && BUNDLER_FOLD_RES.some((re) => re.test(line))) {
      omitted += 1;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out;
}

// k6 / wrk load tests: fold the ASCII logo, the per-second `running (...)` ticks and progress bars, and the
// passing `✓` check rows. Startup config, failed checks and thresholds (`✗`), the metrics summary, error
// lines and the final tick stay.
const K6_LOGO_RE = /^[\s/\\|_‾()]{6,}(?:\.io)?\s*$/;
const K6_TICK_RE = /^running \([\d.ms]+\), (?!0+\/)\d+\/\d+ VUs/;
const K6_BAR_RE = /^\S+\s+\[\s*(?!100%)\d+%\s*\]/;

function compressLoadTest(lines) {
  const out = [];
  let omitted = 0;
  const flush = () => {
    if (omitted > 0) {
      out.push(`... (${omitted} progress and passing check lines omitted)`);
      omitted = 0;
    }
  };
  for (const line of lines) {
    const fold =
      !ERROR_LINE_RE.test(line) &&
      (K6_LOGO_RE.test(line) || K6_TICK_RE.test(line) || K6_BAR_RE.test(line) || /^\s{2,}✓ (?!')/.test(line));
    if (fold) {
      omitted += 1;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return out;
}

function compressGitDiff(lines, contextLines = 2) {
  const out = [];
  let hunkLines = [];
  let inHunk = false;

  const flushHunk = () => {
    if (hunkLines.length === 0) return;
    const keep = new Set();
    for (let i = 0; i < hunkLines.length; i += 1) {
      const l = hunkLines[i];
      if (l.startsWith('+') || l.startsWith('-') || l.startsWith('\\')) {
        for (let k = Math.max(0, i - contextLines); k <= Math.min(hunkLines.length - 1, i + contextLines); k += 1) {
          keep.add(k);
        }
      }
    }
    let omitted = 0;
    for (let i = 0; i < hunkLines.length; i += 1) {
      if (keep.has(i)) {
        if (omitted > 0) {
          out.push(`  ... (${omitted} unchanged context lines)`);
          omitted = 0;
        }
        out.push(hunkLines[i]);
      } else {
        omitted += 1;
      }
    }
    if (omitted > 0) {
      out.push(`  ... (${omitted} unchanged context lines)`);
    }
    hunkLines = [];
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      flushHunk();
      inHunk = false;
      out.push(line);
      continue;
    }
    if (line.startsWith('index ') || line.startsWith('new file mode') || line.startsWith('deleted file mode')) {
      continue;
    }
    if (line.startsWith('@@ ')) {
      flushHunk();
      inHunk = true;
      out.push(line);
      continue;
    }
    if (inHunk) {
      hunkLines.push(line);
    } else {
      out.push(line);
    }
  }
  flushHunk();
  return out;
}

function compressGitStatus(lines) {
  const out = [];
  const sections = { staged: [], modified: [], untracked: [], conflicts: [] };
  let mode = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^On branch /i.test(trimmed) || /^HEAD detached/i.test(trimmed)) {
      out.push(trimmed);
      continue;
    }
    if (/^Your branch /i.test(trimmed)) {
      out.push(trimmed);
      continue;
    }
    if (/^Changes to be committed:/i.test(trimmed)) { mode = 'staged'; continue; }
    if (/^Unmerged paths:/i.test(trimmed)) { mode = 'conflicts'; continue; }
    if (/^Changes not staged for commit:/i.test(trimmed)) { mode = 'modified'; continue; }
    if (/^Untracked files:/i.test(trimmed)) { mode = 'untracked'; continue; }
    if (/^nothing to commit/i.test(trimmed)) { out.push(trimmed); continue; }
    // Drop git's instructional `(use "git ...")` hints
    if (/^\(use "git /i.test(trimmed)) continue;
    if (mode) {
      sections[mode].push(trimmed);
    } else {
      out.push(trimmed);
    }
  }

  const pushSection = (label, items, maxShow = 25) => {
    if (items.length === 0) return;
    out.push(`${label} (${items.length}):`);
    for (const item of items.slice(0, maxShow)) {
      out.push(`  ${item}`);
    }
    if (items.length > maxShow) {
      out.push(`  ... (${items.length - maxShow} more ${label.toLowerCase()} entries omitted)`);
    }
  };

  pushSection('Staged', sections.staged);
  pushSection('Conflicts', sections.conflicts, 50);
  pushSection('Modified', sections.modified);
  pushSection('Untracked', sections.untracked, 15);
  return out;
}

function compressSearch(lines) {
  const groups = new Map();
  const extra = [];
  let truncatedLong = 0;
  const MAX_MATCH_CHARS = 160;

  for (const line of lines) {
    const m = line.match(/^((?:[A-Za-z]:\\)?[^\s:][^:]*):(\d+(?::\d+)?):(.*)$/);
    if (!m) {
      if (line.trim()) extra.push(line);
      continue;
    }
    const [, file, loc, rawBody] = m;
    let body = rawBody.trim();
    if (body.length > MAX_MATCH_CHARS) {
      body = `${body.slice(0, MAX_MATCH_CHARS)}… [minified/long line truncated]`;
      truncatedLong += 1;
    }
    if (!groups.has(file)) groups.set(file, []);
    groups.get(file).push(`  :${loc}: ${body}`);
  }

  const out = [];
  const entries = [...groups.entries()];
  const MAX_PER_FILE = 10;
  for (const [file, matches] of entries) {
    out.push(`${file} (${matches.length})`);
    for (const match of matches.slice(0, MAX_PER_FILE)) {
      out.push(match);
    }
    if (matches.length > MAX_PER_FILE) {
      out.push(`  ... (${matches.length - MAX_PER_FILE} more matches in this file omitted)`);
    }
  }
  if (truncatedLong > 0) {
    out.push(`... (${truncatedLong} long/minified line${truncatedLong === 1 ? '' : 's'} truncated)`);
  }
  if (extra.length > 0) {
    out.push(...collapseConsecutiveDuplicates(extra));
  }
  return out;
}

function compressSnapshot(lines) {
  const out = [];
  let omittedWrappers = 0;
  const NOISE_ROLE_RE = /^-\s+(?:generic|none|presentation|group|separator|img|figure)(?:\s+\[ref=[^\]]+\])?:?\s*$/i;
  const KEEP_ROLE_RE = /^-\s+(?:button|link|heading|textbox|searchbox|combobox|checkbox|radio|switch|tab|menuitem|option|alert|status|dialog|main|banner|navigation|form|table|row|cell|columnheader)\b/i;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Strip empty structural wrapper divs (e.g. `- generic [ref=e42]:`)
    if (NOISE_ROLE_RE.test(trimmed)) {
      omittedWrappers += 1;
      continue;
    }
    // Strip noisy tracking query params from `- /url:` entries
    if (/^-\s+\/url:\s+/i.test(trimmed)) {
      const cleanedUrl = trimmed.replace(/\?.*$/, '?…');
      out.push(line.replace(trimmed, cleanedUrl));
      continue;
    }
    // Collapse unlabelled long static text clutter while keeping interactive elements & headings
    if (KEEP_ROLE_RE.test(trimmed) || trimmed.includes('[ref=')) {
      out.push(line.replace(/\s+\[cursor=pointer\]/g, ''));
      continue;
    }
    if (/^-\s+text:/i.test(trimmed) && trimmed.length > 140) {
      out.push(line.replace(trimmed, `${trimmed.slice(0, 140)}…`));
      continue;
    }
    out.push(line);
  }
  if (omittedWrappers > 0) {
    out.push(`... (${omittedWrappers} empty wrapper nodes omitted)`);
  }
  return out;
}

function compressGitLog(lines) {
  const out = [];
  let hash = '';
  let author = '';
  let date = '';
  let message = '';

  const flush = () => {
    if (!hash) return;
    const shortHash = hash.slice(0, 7);
    const shortDate = date ? date.slice(0, 10) : '';
    const shortAuthor = author.replace(/\s*<[^>]*>/, '').trim();
    const parts = [shortHash, shortDate, shortAuthor, message].filter(Boolean);
    out.push(parts.join(' | '));
    hash = '';
    author = '';
    date = '';
    message = '';
  };

  for (const line of lines) {
    const commitMatch = line.match(/^commit ([0-9a-f]{40})/i);
    if (commitMatch) {
      flush();
      hash = commitMatch[1];
      continue;
    }
    if (line.startsWith('Author:')) {
      author = line.slice(7).trim();
      continue;
    }
    if (line.startsWith('Date:')) {
      const raw = line.slice(5).trim();
      const parsed = new Date(raw);
      date = Number.isNaN(parsed.getTime()) ? raw.slice(0, 16) : parsed.toISOString();
      continue;
    }
    if (line.startsWith('Merge:')) continue;
    const trimmed = line.trim();
    if (trimmed && !message) {
      message = trimmed;
    }
  }
  flush();
  return out;
}

function compressGoTest(lines) {
  const out = [];
  let passOmitted = 0;
  let pendingLines = [];
  let inFailure = false;

  const flushPass = () => {
    if (passOmitted > 0) {
      out.push(`... (${passOmitted} passing tests omitted)`);
      passOmitted = 0;
    }
  };

  const flushPending = () => {
    if (pendingLines.length > 0) {
      flushPass();
      out.push(...pendingLines);
      pendingLines = [];
    }
  };

  for (const line of lines) {
    if (/^\s*===\s*(?:RUN|PAUSE|CONT)\s+/.test(line)) {
      if (inFailure && pendingLines.length > 0) {
        flushPending();
      } else {
        pendingLines = [];
      }
      inFailure = false;
      continue;
    }
    if (/^\s*---\s*PASS:\s+/.test(line)) {
      pendingLines = [];
      inFailure = false;
      passOmitted += 1;
      continue;
    }
    if (/^\s*---\s*SKIP:\s+/.test(line)) {
      pendingLines = [];
      inFailure = false;
      continue;
    }
    if (/^\s*---\s*FAIL:\s+/.test(line)) {
      flushPending();
      flushPass();
      inFailure = true;
      out.push(line);
      continue;
    }
    if (/^(?:PASS|FAIL)\s*$/.test(line) || /^(?:ok|FAIL|\?)\s+\S+/.test(line)) {
      if (inFailure) flushPending();
      flushPass();
      inFailure = false;
      pendingLines = [];
      out.push(line);
      continue;
    }
    if (/^panic:/i.test(line) || /^goroutine \d+/i.test(line)) {
      flushPending();
      flushPass();
      inFailure = true;
      out.push(line);
      continue;
    }
    if (inFailure) {
      out.push(line);
    } else if (line.trim().length > 0) {
      // Go prints t.Log / t.Errorf lines above `--- FAIL:`. Buffer until verdict.
      pendingLines.push(line);
    }
  }
  if (inFailure) flushPending();
  flushPass();
  return out;
}

function compressLint(lines, formatter) {
  const out = [];
  let noiseOmitted = 0;
  let pendingFile = null;
  let fileHasIssue = false;

  const flushNoise = () => {
    if (noiseOmitted > 0) {
      out.push(`... (${noiseOmitted} clean/progress lines omitted)`);
      noiseOmitted = 0;
    }
  };

  // Preserve a formatter's diagnostic block verbatim, including code frames
  // and paths that would otherwise look like a clean file header.
  if (formatter) {
    for (const line of lines) {
      if (/^(?:Checking formatting\.\.\.|\[debug\] (?:normalized argv:|resolve config from |loaded options )[^\n]*|.+ \d+ms \(unchanged\))$/.test(line)) {
        noiseOmitted += 1;
        continue;
      }
      flushNoise();
      out.push(line);
    }
    flushNoise();
    return out;
  }

  const isIssueLine = (line) =>
    /error TS\d+:/i.test(line) ||
    /^\s*\d+:\d+\s+(?:error|warning)\s+/i.test(line) ||
    /^\S+:\d+:\d+:\s+[A-Z]{1,4}\d{3,4}\b/.test(line) ||
    /^[A-Z]{1,4}\d{3,4}\s+/.test(line) ||
    /^(?:-->|\s*\d*\s*\||help:|note:)/.test(line) ||
    /^\s*Found \d+ errors?/i.test(line) ||
    /^\s*[✖×]\s*\d+ problems?/i.test(line) ||
    /^\s*Errors\s+Files\s*$/i.test(line) ||
    /^\s*\d+\s+\S+\.[cm]?[jt]sx?:\d+/i.test(line) ||
    ERROR_LINE_RE.test(line);

  const isFileHeader = (line) =>
    /^(?:[A-Za-z]:\\|\/|\.?[\\/]?[\w.-]+(?:[\\/][\w.-]+)*\.[A-Za-z0-9]{1,8})\s*$/.test(line.trim()) &&
    !/\s{2,}/.test(line.trim());

  const isCleanNoise = (line) =>
    /^\s*(?:Checking|Linting|Scanning|Analyzing|Formatting|Processing|Passed|Skipping)\b/i.test(line) ||
    /\(unchanged\)\s*$/i.test(line) ||
    /\b\d+ms\s*$/.test(line) ||
    /^\s*✓\s+/.test(line) ||
    /^\s*All checks passed!?/i.test(line);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (pendingFile && !fileHasIssue) {
        pendingFile = null;
      }
      continue;
    }
    if (isCleanNoise(line)) {
      if (pendingFile && !fileHasIssue) {
        noiseOmitted += 1;
        pendingFile = null;
      }
      noiseOmitted += 1;
      continue;
    }
    if (isIssueLine(line)) {
      flushNoise();
      if (pendingFile && !fileHasIssue) {
        out.push(pendingFile);
        fileHasIssue = true;
      }
      out.push(line);
      continue;
    }
    if (isFileHeader(line)) {
      if (pendingFile && !fileHasIssue) {
        noiseOmitted += 1;
      }
      pendingFile = line;
      fileHasIssue = false;
      continue;
    }
    flushNoise();
    out.push(line);
  }
  if (pendingFile && !fileHasIssue) {
    noiseOmitted += 1;
  }
  flushNoise();
  return out;
}

function compressRoblox(lines) {
  const FLOG_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z,[\d.]+,[0-9a-f]+,\d+\s+(\[FLog::[^\]]+\])\s*(.*)$/;
  const NOISE_CHANNEL_RE = /^\[FLog::(?:LocalStorage|Network|Graphics|UpdateController|WindowsLuaApp|StudioMetrics|Audio|Physics|AssetImport|SurfaceController|DataModelPatchConfigurer|ClientRunInfo|Telemetry)/i;
  const ROBLOX_KEEP_RE =
    /^(?:Requested module experienced an error|Infinite yield possible|Script '|Players\.|Workspace\.|ReplicatedStorage\.|ServerScriptService\.|StarterGui\.|StarterPlayer\.)/i;

  const out = [];
  let inStack = false;
  let noiseOmitted = 0;
  let lastInfoMsg = null;
  let lastInfoCount = 0;

  const flushInfo = () => {
    if (lastInfoMsg !== null) {
      out.push(lastInfoCount > 1 ? `${lastInfoMsg} (×${lastInfoCount})` : lastInfoMsg);
      lastInfoMsg = null;
      lastInfoCount = 0;
    }
  };

  const flushNoise = () => {
    flushInfo();
    if (noiseOmitted > 0) {
      out.push(`... (${noiseOmitted} internal FLog lines omitted)`);
      noiseOmitted = 0;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (/^Stack Begin$/i.test(trimmed)) {
      flushNoise();
      inStack = true;
      out.push(trimmed);
      continue;
    }
    if (/^Stack End$/i.test(trimmed)) {
      out.push(trimmed);
      inStack = false;
      continue;
    }
    if (inStack) {
      out.push(trimmed);
      continue;
    }

    const flog = trimmed.match(FLOG_RE);
    if (flog) {
      const [, channel, msg] = flog;
      const isErr = /\[FLog::(?:Error|Warning|ScriptError)\]/i.test(channel) || ERROR_LINE_RE.test(msg) || ROBLOX_KEEP_RE.test(msg);
      if (isErr) {
        flushNoise();
        out.push(`${channel} ${msg}`);
        continue;
      }
      if (NOISE_CHANNEL_RE.test(channel)) {
        flushInfo();
        noiseOmitted += 1;
        continue;
      }
      const key = `${channel} ${msg}`;
      if (key === lastInfoMsg) {
        lastInfoCount += 1;
      } else {
        flushNoise();
        lastInfoMsg = key;
        lastInfoCount = 1;
      }
      continue;
    }

    if (ERROR_LINE_RE.test(trimmed) || ROBLOX_KEEP_RE.test(trimmed)) {
      flushNoise();
      out.push(trimmed);
      continue;
    }

    if (trimmed === lastInfoMsg) {
      lastInfoCount += 1;
    } else {
      flushNoise();
      lastInfoMsg = trimmed;
      lastInfoCount = 1;
    }
  }
  flushNoise();
  return out;
}

function compressUnityDotnet(lines) {
  const out = [];
  let noiseOmitted = 0;

  const flushNoise = () => {
    if (noiseOmitted > 0) {
      out.push(`... (${noiseOmitted} import/restore/boilerplate lines omitted)`);
      noiseOmitted = 0;
    }
  };

  const isKeepLine = (line) =>
    /(?:error|warning) CS\d{4}:/i.test(line) ||
    /Shader error in/i.test(line) ||
    /(?:NullReference|Argument|InvalidOperation|MissingReference|IndexOutOfRange|Assertion)Exception/i.test(line) ||
    /^(?:Build (?:succeeded|FAILED)\.|(?:Passed|Failed)!\s+-\s+Failed:|\s*\d+\s+(?:Warning|Error)\(s\)|Time Elapsed )/i.test(line) ||
    ERROR_LINE_RE.test(line);

  const isNoiseLine = (line) =>
    /^\s*(?:Start importing |Done importing asset:|-> \(artifact id:|Refreshing native plugins|Unloading \d+|Total:\s+[\d.]+\s*ms|Reloading assemblies|Platform modules|Mono path\[|Mono config path|Initialize engine version|\[Subsystems\]|GfxDevice:|Renderer:|Vendor:|VRAM:|Determining projects to restore|All projects are up-to-date|Restored |Restore complete|Compressing |Updating assets|AssetDatabase|Begin MonoManager ReloadAssembly|End MonoManager ReloadAssembly)/i.test(
      line,
    ) ||
    /^\s*Microsoft \(R\) Build Engine/i.test(line) ||
    /^\s*Copyright \(C\) Microsoft Corporation/i.test(line) ||
    /^\s*Build started /i.test(line);

  for (const line of lines) {
    if (isKeepLine(line)) {
      flushNoise();
      out.push(line);
      continue;
    }
    if (isNoiseLine(line)) {
      noiseOmitted += 1;
      continue;
    }
    if (line.trim() === '' && noiseOmitted > 0) {
      continue;
    }
    flushNoise();
    out.push(line);
  }
  flushNoise();
  return out;
}

function collapseTimestampedDuplicates(lines) {
  const TS_PREFIX_RE = /^(?:\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\]?\s+|\[\d{2}:\d{2}:\d{2}\]\s+)/;
  const keyOf = (line) => (ERROR_LINE_RE.test(line) ? null : line.replace(TS_PREFIX_RE, '').trim());
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const key = keyOf(lines[i]);
    if (!key) {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < lines.length && keyOf(lines[j]) === key) j += 1;
    const count = j - i;
    out.push(lines[i]);
    if (count > 2) {
      out.push(`  ... (${count - 1} similar lines with different timestamps omitted)`);
    } else if (count === 2) {
      out.push(lines[i + 1]);
    }
    i = j;
  }
  return out;
}

function compressGhActions(lines) {
  const stripped = lines.map((line) => line.replace(GH_ACTIONS_TIMESTAMP_RE, ''));
  const out = [];
  const knownGroup = /^(Runner Image(?: Provisioner)?|Operating System|Post job cleanup\.?)$/i;
  // Fold only known, boring runner metadata. Unknown lines, nested groups,
  // incomplete groups and any diagnostic context are retained verbatim.
  const metadata = /^(?:Hosted Compute Agent|Image: [\w.-]+|Version: [\w.-]+|Commit: [a-f0-9]+|Build Date: [\d:.TZ -]+|Worker ID: [\w{}.-]+|(?:Included Software|Image Release): https:\/\/\S+|Ubuntu|(?:\d+\.)+\d+|LTS|Post job cleanup\.?)$/i;
  const diagnostic = (line) =>
    !metadata.test(line.trim()) && (ERROR_LINE_RE.test(line) ||
      /##\[(?:error|warning|notice)\]|\bwarning\b|exit code|:\d+(?::\d+)?\b/i.test(line));

  for (let i = 0; i < stripped.length; i += 1) {
    const start = stripped[i].match(/^##\[group\](.*)$/);
    if (!start) {
      out.push(stripped[i]);
      continue;
    }

    let depth = 1;
    let nested = false;
    let end = i + 1;
    for (; end < stripped.length; end += 1) {
      if (/^##\[group\]/.test(stripped[end])) {
        depth += 1;
        nested = true;
      } else if (/^##\[endgroup\]\s*$/.test(stripped[end])) {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (depth !== 0) {
      for (; i < stripped.length; i += 1) out.push(stripped[i]);
      break;
    }

    const body = stripped.slice(i + 1, end);
    const near = stripped.slice(Math.max(0, i - 2), end + 3);
    if (!nested && knownGroup.test(start[1].trim()) &&
        body.length > 0 && body.every((line) => metadata.test(line.trim())) &&
        !near.some(diagnostic)) {
      out.push(`${start[1].trim()}: ${body.map((line) => line.trim()).join('; ')}`);
    } else {
      for (let j = i; j <= end; j += 1) out.push(stripped[j]);
    }
    i = end;
  }
  return out;
}

function compressBuild(lines) {
  const out = [];
  let noiseOmitted = 0;

  const flushNoise = () => {
    if (noiseOmitted > 0) {
      out.push(`... (${noiseOmitted} download/compile/install lines omitted)`);
      noiseOmitted = 0;
    }
  };

  for (const line of lines) {
    const progress =
      JVM_BUILD_PROGRESS_RE.test(line) ||
      /^\s*(Downloading|Downloaded|Compiling|Installing|Installed(?! \d+ packages?\b)|Updating|Packing|Unpacking|Preparing|Collecting|Using cached|Requirement already satisfied|Fresh|Checking|npm http (?:fetch|cache)|Progress: resolved)\b/i.test(
        line,
      );
    if (
      progress &&
      !ERROR_LINE_RE.test(line) &&
      !/\b(?:warn(?:ing)?s?|err|errors|failures|conflicts?|peer|vulnerabilit(?:y|ies)|audit|incompatible|done|build success(?:ful)?)\b/i.test(
        line,
      )
    ) {
      noiseOmitted += 1;
      continue;
    }
    if (/^\s*$/.test(line) && noiseOmitted > 0) {
      continue;
    }
    flushNoise();
    out.push(line);
  }
  flushNoise();
  return out;
}

function compressJsonLines(lines) {
  const errors = [];
  const groups = new Map();
  const nonJson = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('{')) {
      nonJson.push(line);
      continue;
    }
    try {
      const obj = JSON.parse(trimmed);
      const level = String(obj.level || obj.severity || obj.lvl || 'info').toLowerCase();
      const msg = String(obj.msg || obj.message || obj.event || trimmed.slice(0, 80));
      if (['error', 'fatal', 'critical', 'warn', 'warning'].includes(level)) {
        errors.push(`[${level}] ${msg}${obj.err || obj.error ? ` — ${obj.err || obj.error}` : ''}`);
      } else {
        const key = `${level}|${msg}`;
        groups.set(key, (groups.get(key) || 0) + 1);
      }
    } catch {
      nonJson.push(line);
    }
  }

  const out = [];
  for (const [key, count] of groups.entries()) {
    const [level, msg] = key.split('|');
    out.push(count > 1 ? `[${level}] ${msg} (×${count})` : `[${level}] ${msg}`);
  }
  if (errors.length > 0) {
    out.push('--- warnings/errors ---');
    out.push(...collapseConsecutiveDuplicates(errors));
  }
  if (nonJson.length > 0) {
    out.push(...collapseConsecutiveDuplicates(nonJson));
  }
  return out;
}

const GENERIC_PASS_RE = /^(?:.*\b(?:tests?|checks?|assertions?|specs?|validations?)\s+passed\.?(?:\s*\(.*\))?|(?:PASS|OK)(?:\s+.*)?)$/i;
const GENERIC_KEEP_RE = /\b(?:fail(?:ed|ure)?|error|exception|assert(?:ion)?|warn(?:ing)?|skip(?:ped)?|0 passed|0 failed)\b/i;

function collapsePassingStatusLines(lines) {
  const out = [];
  let run = [];
  const flush = () => {
    if (run.length >= 4) {
      out.push(`... (${run.length} passing lines omitted)`);
    } else {
      out.push(...run);
    }
    run = [];
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (
      trimmed &&
      GENERIC_PASS_RE.test(trimmed) &&
      !ERROR_LINE_RE.test(trimmed) &&
      !GENERIC_KEEP_RE.test(trimmed)
    ) {
      run.push(line);
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out;
}

function isDiagnosticOrSummary(line, index, lines) {
  // A count of hidden passing lines isn't a test summary.
  if (line.startsWith('... (') && line.endsWith(' omitted)')) return false;
  // ESLint puts the path on the line before the first diagnostic.
  if (line.trim() && /^\s*\d+:\d+\s+(?:error|warning)\b/i.test(lines[index + 1] || '')) return true;
  return ERROR_LINE_RE.test(line) || GENERIC_KEEP_RE.test(line) ||
    /\b(?:\w*(?:Error|Exception)|warnings?|errors?|failures?|critical|summary|exit code|\d+ passed)\b/i.test(line) ||
    /^\s*(?:at\s|File "|\(Filename:|Stack (?:Begin|End)|Script '|Expected:|Received:|left:|right:|Test Files|Tests:|Duration|Total:|test result:|ℹ |×|✖)/i.test(line) ||
    /\.\w{1,16}:\d+/.test(line);
}

function applyTokenBudget(lines, maxTokens, coverageKeep) {
  if (estimateTokens(lines.join('\n').trim()) <= maxTokens) return lines;

  // Reserve diagnostics first. Charge each line for its following newline,
  // with one extra character because the final line has no terminator.
  const keep = lines.map((line, i) => coverageKeep.has(line) || isDiagnosticOrSummary(line, i, lines));
  // Keep the entire compressed stack and the exception after its last frame,
  // including exceptions like KeyboardInterrupt that lack an Error suffix.
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== PYTHON_TRACEBACK || !PYTHON_FRAME_RE.test(lines[i + 1])) continue;
    while (lines[i + 1]?.startsWith('  ')) keep[++i] = true;
    if (i + 1 < lines.length) keep[i + 1] = true;
  }
  let remaining = maxTokens * CHARS_PER_TOKEN + 1;
  for (let i = 0; i < lines.length; i += 1) {
    if (keep[i]) remaining -= lines[i].length + 1;
  }

  const out = [];
  const marker = '...';
  const markerCost = marker.length + 1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (keep[i]) {
      out.push(line);
    } else if (line.length + 1 + markerCost <= remaining) {
      out.push(line);
      remaining -= line.length + 1;
    } else if (remaining >= markerCost) {
      const prefix = line.slice(0, remaining - markerCost).replace(/[\uD800-\uDBFF]$/, '');
      out.push(prefix + marker);
      remaining = 0;
    }
  }
  return out;
}

function compressGeneric(lines, maxLines, preserveDiagnostics) {
  const deduped = collapsePassingStatusLines(
    collapseTimestampedDuplicates(collapseConsecutiveDuplicates(lines)),
  );
  if (deduped.length <= maxLines) return deduped;

  const headSize = Math.min(20, Math.floor(maxLines * 0.2));
  const tailSize = Math.min(30, Math.floor(maxLines * 0.3));
  const keepIndices = new Set();

  for (let i = 0; i < headSize; i += 1) keepIndices.add(i);
  for (let i = Math.max(0, deduped.length - tailSize); i < deduped.length; i += 1) {
    keepIndices.add(i);
  }
  for (let i = headSize; i < deduped.length - tailSize; i += 1) {
    if (preserveDiagnostics ? isDiagnosticOrSummary(deduped[i], i, deduped) : ERROR_LINE_RE.test(deduped[i])) {
      keepIndices.add(i);
      if (i + 1 < deduped.length) keepIndices.add(i + 1);
    }
  }

  const sorted = [...keepIndices].sort((a, b) => a - b);
  const out = [];
  let prev = -1;
  for (const idx of sorted) {
    if (prev !== -1 && idx > prev + 1) {
      out.push(`... (${idx - prev - 1} lines omitted)`);
    }
    out.push(deduped[idx]);
    prev = idx;
  }
  return out;
}

/**
 * Compile `keepPatterns` or `dropPatterns` (regular expressions, or strings used as patterns) and throw a clear error for an
 * invalid one.
 * @param {Array<string|RegExp>} [patterns]
 * @param {string} [label] Name used in the error message
 * @returns {RegExp[]}
 */
export function compileKeepPatterns(patterns = [], label = 'keep pattern') {
  return patterns.map((pattern) => {
    try {
      // Drop g and y: their lastIndex state would make repeated test() calls skip lines
      return pattern instanceof RegExp
        ? new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''))
        : new RegExp(String(pattern));
    } catch (error) {
      throw new SyntaxError(`Invalid ${label} ${JSON.stringify(String(pattern))}: ${error.message}`);
    }
  });
}

/**
 * Compresses noisy command output while preserving diagnostics and summaries.
 *
 * @param {string} rawText
 * @param {object} [options]
 * @param {string} [options.format] Force a format instead of auto-detecting
 * @param {number} [options.maxLines] Soft cap for generic fallback (default 120)
 * @param {number} [options.maxTokens] Soft token cap, with diagnostics and summaries taking priority
 * @param {number} [options.contextLines] Context lines kept around git diffs (default 2)
 * @param {boolean} [options.redact] Scrub common secrets before compression
 * @param {boolean} [options.quietOnPass] Keep only the concise summary for clean exit-code 0 output
 * @param {number|null} [options.exitCode] Command exit code used by quiet-on-pass
 * @param {Array<string|RegExp>} [options.keepPatterns] Raw lines matching any pattern always stay in the output
 * @param {Array<string|RegExp>} [options.dropPatterns] Raw lines matching any pattern are removed before compression,
 *   except lines that look like errors or match keepPatterns
 */
export function compressOutput(rawText, options = {}) {
  const { maxTokens } = options;
  if (maxTokens !== undefined && !isValidTokenBudget(maxTokens)) {
    throw new RangeError('maxTokens must be a positive integer');
  }
  const keepRegexes = compileKeepPatterns(options.keepPatterns);
  const dropRegexes = compileKeepPatterns(options.dropPatterns, 'drop pattern');
  const raw = options.redact === true ? redactSecrets(rawText) : String(rawText ?? '');
  const cleaned = cleanTerminalText(raw);
  let format = options.format && options.format !== 'auto' ? options.format : detectFormat(cleaned);
  // Git progress uses standalone CR updates; exposing segments only in this
  // format prevents a progress update from swallowing an intervening diagnostic.
  const transferText = raw.replace(/\r(?!\n)/g, '\n');
  if ((!options.format || options.format === 'auto') && format === 'generic' &&
      detectFormat(cleanTerminalText(transferText)) === 'git-transfer') format = 'git-transfer';
  const allLines = (format === 'git-transfer' ? cleanTerminalText(transferText) : cleaned).split('\n');
  // Error-looking lines and lines that match a keep pattern are never dropped
  const rawLines =
    dropRegexes.length === 0
      ? allLines
      : allLines.filter(
          (line) =>
            ERROR_LINE_RE.test(line) ||
            keepRegexes.some((regex) => regex.test(line)) ||
            !dropRegexes.some((regex) => regex.test(line)),
        );
  const droppedCount = allLines.length - rawLines.length;
  const maxLines = options.maxLines ?? 120;
  const contextLines = options.contextLines ?? 2;

  const coverageKeep = new Set();
  let resultLines;
  switch (format) {
    case 'pytest':
      resultLines = compressPythonTracebacks(compressPytest(rawLines, coverageKeep));
      break;
    case 'python-traceback':
      resultLines = compressPythonTracebacks(rawLines);
      break;
    case 'cargo-test':
      resultLines = compressCargoTest(rawLines);
      break;
    case 'js-test':
      resultLines = compressJsTest(rawLines);
      break;
    case 'playwright-test':
      resultLines = compressPlaywrightTest(rawLines);
      break;
    case 'curl-verbose':
      resultLines = compressCurlVerbose(rawLines);
      break;
    case 'zig':
      resultLines = compressZig(rawLines);
      break;
    case 'cypress':
      resultLines = compressCypress(rawLines);
      break;
    case 'elixir':
      resultLines = compressElixir(rawLines);
      break;
    case 'bundler':
      resultLines = compressBundler(rawLines);
      break;
    case 'load-test':
      resultLines = compressLoadTest(rawLines);
      break;
    case 'dbt':
      resultLines = compressDbt(rawLines);
      break;
    case 'git-diff':
      resultLines = compressGitDiff(rawLines, contextLines);
      break;
    case 'git-transfer':
      resultLines = compressGitTransfer(rawLines);
      break;
    case 'git-status':
      resultLines = compressGitStatus(rawLines);
      break;
    case 'search':
      resultLines = compressSearch(rawLines);
      break;
    case 'snapshot':
      resultLines = compressSnapshot(rawLines);
      break;
    case 'git-log':
      resultLines = compressGitLog(rawLines);
      break;
    case 'go-test':
      resultLines = compressGoTest(rawLines);
      break;
    case 'lint':
      resultLines = compressLint(rawLines, isFormatterCheck(cleaned.slice(0, 12_000)));
      break;
    case 'roblox':
      resultLines = compressRoblox(rawLines);
      break;
    case 'unity-dotnet':
      resultLines = compressUnityDotnet(rawLines);
      break;
    case 'security-scan':
      resultLines = compressSecurityScan(rawLines);
      break;
    case 'docker-build':
      resultLines = compressDockerBuild(rawLines);
      break;
    case 'terraform':
      resultLines = compressTerraform(rawLines);
      break;
    case 'bazel':
      resultLines = compressBazel(rawLines);
      break;
    case 'gh-actions':
      resultLines = compressGhActions(rawLines);
      break;
    case 'build':
      resultLines = compressBuild(rawLines);
      break;
    case 'json-lines':
      resultLines = compressJsonLines(rawLines);
      break;
    default:
      resultLines = compressGeneric(rawLines, maxLines, maxTokens !== undefined);
      break;
  }

  if (droppedCount > 0) {
    resultLines = [`... (${droppedCount} line${droppedCount === 1 ? '' : 's'} dropped by drop-pattern)`, ...resultLines];
  }

  // Repeat diagnostic and action lines verbatim in GitHub, Git transfer and Terraform output.
  if (format !== 'gh-actions' && format !== 'git-transfer' && format !== 'terraform') {
    resultLines = collapseConsecutiveDuplicates(resultLines);
  }

  // Strip consecutive blank lines
  const finalLines = [];
  let lastBlank = false;
  for (const line of resultLines) {
    const isBlank = line.trim().length === 0;
    if (isBlank && lastBlank && format !== 'terraform') continue;
    finalLines.push(line);
    lastBlank = isBlank;
  }

  // Terraform reductions must never hide planned destructive actions or diagnostic context.
  const budgetedLines = maxTokens === undefined || format === 'terraform' ? finalLines : applyTokenBudget(finalLines, maxTokens, coverageKeep);
  let output = budgetedLines.join('\n').trim();
  if (options.quietOnPass && options.exitCode === 0 && output && format !== 'terraform' && coverageKeep.size === 0) {
    const nonEmpty = budgetedLines.filter((line) => line.trim().length > 0);
    const summary = nonEmpty.at(-1);
    const hasDiagnostic = nonEmpty
      .slice(0, -1)
      .some((line) => ERROR_LINE_RE.test(line) || /\bwarn(?:ing)?\b/i.test(line));
    if (!hasDiagnostic) output = summary;
  }
  if (keepRegexes.length > 0) {
    // Lines the compressor folded away, --max-lines or --max-tokens cut, or quiet-on-pass replaced come back
    // at the end, in their original order. A kept line can push the output past the token budget
    const present = new Set(output.split('\n').map((line) => line.trimEnd()));
    const missing = [];
    for (const line of rawLines) {
      const key = line.trimEnd();
      if (keepRegexes.some((regex) => regex.test(line)) && !present.has(key)) {
        present.add(key);
        missing.push(line);
      }
    }
    if (missing.length > 0) {
      output = `${output}\n... (${missing.length} line${missing.length === 1 ? '' : 's'} kept by keep-pattern)\n${missing.join('\n')}`.trim();
    }
  }
  const rawTokens = estimateTokens(raw);
  const slimTokens = estimateTokens(output);
  const savedTokens = Math.max(0, rawTokens - slimTokens);
  const savedPct = rawTokens > 0 ? Number((((rawTokens - slimTokens) / rawTokens) * 100).toFixed(1)) : 0;

  const utf8Bytes = (s) =>
    typeof Buffer !== 'undefined' ? Buffer.byteLength(s, 'utf8') : new TextEncoder().encode(s).length;

  return {
    format,
    output,
    stats: {
      rawLines: allLines.length,
      slimLines: budgetedLines.length,
      rawBytes: utf8Bytes(raw),
      slimBytes: utf8Bytes(output),
      rawTokens,
      slimTokens,
      savedTokens,
      savedPct,
    },
  };
}

export function formatStatsLine(result, exitCode = null) {
  const s = result.stats;
  const exit = exitCode === null ? '' : ` · exit ${exitCode}`;
  return `[slim-ctx:${result.format}${exit}] ${s.rawTokens.toLocaleString()} -> ${s.slimTokens.toLocaleString()} tok (-${s.savedPct.toFixed(1)}%) · ${s.rawLines} -> ${s.slimLines} lines`;
}
