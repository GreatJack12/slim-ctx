/**
 * Auto-detects noisy command output format so the compressor can preserve
 * exact diagnostics while folding runner-specific boilerplate.
 */

export function detectFormat(text) {
  const sample = text.slice(0, 12_000);

  if (
    /^diff --git /m.test(sample) &&
    /^@@ [+-]\d+/m.test(sample)
  ) {
    return 'git-diff';
  }

  if (/^commit [0-9a-f]{40}\s*$/m.test(sample) && /^Author:\s+/m.test(sample)) {
    return 'git-log';
  }

  if (
    /^On branch \S+/m.test(sample) &&
    /(?:Changes to be committed:|Changes not staged for commit:|Untracked files:|nothing to commit, working tree clean)/m.test(sample)
  ) {
    return 'git-status';
  }

  // Playwright / browser accessibility tree snapshots (`- role "label" [ref=e12]:`)
  if (
    (sample.match(/^\s*-\s+(?:generic|document|main|navigation|button|link|heading|textbox|region|list|listitem|group|img|paragraph)\b.*\[ref=[^\]]+\]/gm) || []).length >= 3
  ) {
    return 'snapshot';
  }

  // Broad grep / rg / findstr output with repeated `path:line:text` lines (skip ISO timestamps!)
  const searchLines = sample
    .split('\n')
    .filter(
      (l) =>
        !/^\s*\[?\d{4}-\d{2}-\d{2}[T ]/.test(l) &&
        /^(?:[A-Za-z]:\\)?(?:[\w.-]+[\\/])*[\w.-]+\.[A-Za-z0-9]+:\d+:(?:\d+:)?\s*.+/.test(l),
    );
  if (searchLines.length >= 6 && !/^diff --git /m.test(sample) && !/error TS\d+:/m.test(sample) && !/:\d+:\d+:\s+[A-Z]{1,4}\d{3,4}\b/m.test(sample)) {
    return 'search';
  }

  if (
    /=== test session starts ===/i.test(sample) ||
    (/::test_/m.test(sample) && /\b(PASSED|FAILED)\b/m.test(sample)) ||
    /short test summary info/i.test(sample)
  ) {
    return 'pytest';
  }

  if (
    /^\s*running \d+ tests?\s*$/m.test(sample) &&
    /^\s*test .+ \.\.\. (ok|FAILED|ignored)/m.test(sample)
  ) {
    return 'cargo-test';
  }

  if (
    /(RUN\s+v\d+\.\d+|Test Files\s+\d+|Tests\s+\d+ passed|ℹ tests \d+)/m.test(sample) ||
    /^bun test v\d/m.test(sample) ||
    /^running \d+ tests? from .+_test\.[cm]?[jt]sx?\s*$/m.test(sample) ||
    (/^\s*(?:✓|✔|×|✖)\s+.+\(\d+(?:\.\d+)?\s?ms\)/m.test(sample)) ||
    /^\s*(?:PASS|FAIL)\s+\S+\.(?:test|spec)\.[jt]sx?/m.test(sample)
  ) {
    return 'js-test';
  }

  if (
    /^\s*=== RUN\s+\S+/m.test(sample) &&
    (/^\s*--- (?:PASS|FAIL|SKIP):\s+\S+/m.test(sample) || /^(?:PASS|FAIL)\s*$/m.test(sample))
  ) {
    return 'go-test';
  }

  if (
    /error TS\d+:/m.test(sample) ||
    /Found \d+ errors? in \d+ files?/m.test(sample) ||
    (/^\s*\d+:\d+\s+(?:error|warning)\s+.+\s{2,}\S+/m.test(sample) &&
      (/\b\d+ problems? \(\d+ errors?, \d+ warnings?\)/m.test(sample) || /^\s*[\\/A-Za-z0-9_.:-]+\.[cm]?[jt]sx?\s*$/m.test(sample))) ||
    (/^\S+:\d+:\d+:\s+[A-Z]{1,4}\d{3,4}\b/m.test(sample)) ||
    (/^[A-Z]{1,4}\d{3,4}\s+/m.test(sample) && /^--> .+:\d+:\d+/m.test(sample))
  ) {
    return 'lint';
  }

  if (
    /\[FLog::[A-Za-z0-9_]+\]/m.test(sample) ||
    (/(?:^|\n)\s*Stack Begin\s*$/m.test(sample) && /(?:^|\n)\s*Stack End\s*$/m.test(sample)) ||
    /Requested module experienced an error while loading|Infinite yield possible on '/m.test(sample)
  ) {
    return 'roblox';
  }

  if (
    /^\s*(?:Mono path\[0\]|Initialize engine version:|Start importing Assets\/|Refreshing native plugins|\[Physics::Module\])/m.test(sample) ||
    /(?:error|warning) CS\d{4}:/m.test(sample) ||
    (/Determining projects to restore\.\.\./m.test(sample) && /(?:Build (?:succeeded|FAILED)\.|Passed!\s+-\s+Failed:|Failed!\s+-\s+Failed:)/m.test(sample)) ||
    /^(?:Passed|Failed)!\s+-\s+Failed:\s+\d+,\s+Passed:\s+\d+/m.test(sample)
  ) {
    return 'unity-dotnet';
  }

  if (
    /^\s*(?:Downloading|Compiling|Installing|Installed|Updating|Packing|Unpacking)\s+/m.test(sample) ||
    /^\s*error\[E\d+\]:/m.test(sample)
  ) {
    return 'build';
  }

  const nonEmpty = sample.split('\n').filter((l) => l.trim().startsWith('{'));
  if (nonEmpty.length >= 4) {
    let parsed = 0;
    for (const line of nonEmpty.slice(0, 8)) {
      try {
        JSON.parse(line);
        parsed += 1;
      } catch {
        // Not valid NDJSON line
      }
    }
    if (parsed >= Math.min(4, nonEmpty.length)) {
      return 'json-lines';
    }
  }

  return 'generic';
}
