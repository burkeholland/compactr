#!/usr/bin/env node
/**
 * Compactr Benchmark
 *
 * Measures the token cost of file discovery using Compactr vs. the two
 * approaches an agent would fall back to without it:
 *
 *   - grep-files  : file-path-only results (like file_search / rg -l)
 *   - grep-lines  : file paths + matching lines (like grep_search / rg -n)
 *
 * Usage:
 *   node benchmarks/token-benchmark.mjs --repo <path>
 *   node benchmarks/token-benchmark.mjs --repo <path> --queries queries.json
 *   node benchmarks/token-benchmark.mjs --repo <path> --limit 5 --json
 *   node benchmarks/token-benchmark.mjs --repo <path> --workflow
 *
 * Options:
 *   --repo           Path to the repository to benchmark against (required)
 *   --queries        JSON file containing an array of query strings
 *   --limit          Max results returned by compactr per query (default: 5)
 *   --context        Lines of context around each grep match (default: 0)
 *   --workflow       Also estimate full round-trip token cost including file reads
 *   --reads-with     Estimated file reads per query when using compactr (default: 1)
 *   --reads-without  Estimated file reads per query without compactr (default: 3)
 *   --json           Print raw JSON results instead of the summary table
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const COMPACTR_SCRIPT = path.join(SCRIPT_DIR, '..', 'skills', 'compactr', 'compactr.mjs');

// ── Defaults ──────────────────────────────────────────────────────────────────

const DEFAULT_QUERIES = [
  'authentication middleware',
  'database connection',
  'error handling',
  'API routes handler',
  'user model schema',
  'configuration settings',
  'file upload',
  'logging utility',
  'test helpers fixtures',
  'environment variables',
];

const SKIP_DIRS = new Set([
  '.git', '.compactr', 'node_modules', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '__pycache__', 'vendor', 'target', '.venv',
]);

const SKIP_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.woff', '.woff2',
  '.ttf', '.eot', '.mp4', '.mp3', '.pdf', '.zip', '.tar', '.gz',
  '.lock', '.sum', '.snap',
]);

const MAX_GREP_FILE_BYTES = 200 * 1024; // skip large files during grep walk
const MAX_GREP_MATCHES = 200;           // cap so a single noisy term doesn't inflate baseline

// ── Token estimation ──────────────────────────────────────────────────────────

/** GPT-4 family: ~4 chars per token on average. */
function estimateTokens(text) {
  return Math.ceil(text.length / 4);
}

// ── Argument parsing ──────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { limit: 5, context: 0, readsWith: 1, readsWithout: 3 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo') args.repo = argv[++i];
    else if (argv[i] === '--queries') args.queriesFile = argv[++i];
    else if (argv[i] === '--limit') args.limit = parseInt(argv[++i], 10);
    else if (argv[i] === '--context') args.context = parseInt(argv[++i], 10);
    else if (argv[i] === '--workflow') args.workflow = true;
    else if (argv[i] === '--reads-with') args.readsWith = parseInt(argv[++i], 10);
    else if (argv[i] === '--reads-without') args.readsWithout = parseInt(argv[++i], 10);
    else if (argv[i] === '--json') args.json = true;
  }
  return args;
}

// ── Compactr runner ───────────────────────────────────────────────────────────

function runCompactrQuery(repoPath, query, limit) {
  const start = Date.now();
  const result = spawnSync(process.execPath, [
    COMPACTR_SCRIPT, 'query', query, '--limit', String(limit),
  ], { cwd: repoPath, encoding: 'utf8', timeout: 15_000 });

  const raw = result.stdout ?? '';
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { /* ignore */ }

  return {
    raw,
    tokens: estimateTokens(raw),
    durationMs: Date.now() - start,
    fileCount: parsed?.results?.length ?? parsed?.read?.length ?? 0,
    warning: result.stderr?.trim() || null,
  };
}

// ── Pure-Node grep (portable, no rg dependency) ───────────────────────────────

/**
 * Walk a directory tree and collect all text file paths.
 * Returns relative paths from repoPath.
 */
function walkFiles(dir, repoPath, results = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return results; }

  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.env') continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(abs, repoPath, results);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SKIP_EXTS.has(ext)) continue;
      results.push(path.relative(repoPath, abs));
    }
  }
  return results;
}

/**
 * Search files for a term. Returns two baseline outputs:
 *
 *   fileList  — one path per matching file  (simulates file_search / rg -l)
 *   lineList  — "path:lineNo:line" per match (simulates grep_search / rg -n)
 */
async function runNodeGrep(repoPath, term, { contextLines = 0, maxMatches = MAX_GREP_MATCHES } = {}) {
  const start = Date.now();
  const allFiles = walkFiles(repoPath, repoPath);
  const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');

  const matchingPaths = [];
  const matchLines = [];
  let totalMatches = 0;

  for (const rel of allFiles) {
    if (totalMatches >= maxMatches) break;
    const abs = path.join(repoPath, rel);

    let stat;
    try { stat = statSync(abs); } catch { continue; }
    if (stat.size > MAX_GREP_FILE_BYTES) continue;

    let text;
    try { text = await readFile(abs, 'utf8'); } catch { continue; }

    const lines = text.split('\n');
    let fileMatched = false;

    for (let i = 0; i < lines.length && totalMatches < maxMatches; i++) {
      if (regex.test(lines[i])) {
        regex.lastIndex = 0; // reset after test
        if (!fileMatched) {
          matchingPaths.push(rel);
          fileMatched = true;
        }
        // Collect lines with optional context
        const lo = Math.max(0, i - contextLines);
        const hi = Math.min(lines.length - 1, i + contextLines);
        for (let j = lo; j <= hi; j++) {
          matchLines.push(`${rel}:${j + 1}:${lines[j]}`);
        }
        totalMatches++;
      } else {
        regex.lastIndex = 0;
      }
    }
  }

  const fileListOutput = matchingPaths.join('\n');
  const lineListOutput = matchLines.join('\n');

  return {
    fileList: {
      raw: fileListOutput,
      tokens: estimateTokens(fileListOutput),
      fileCount: matchingPaths.length,
    },
    lineList: {
      raw: lineListOutput,
      tokens: estimateTokens(lineListOutput),
    },
    durationMs: Date.now() - start,
    capped: totalMatches >= maxMatches,
  };
}

// ── Term extraction ───────────────────────────────────────────────────────────

/**
 * For grep comparison, pick the most distinctive single term from the query.
 * Uses the longest word that's likely to appear in code.
 */
function extractSearchTerm(query) {
  const stopwords = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'have', 'has']);
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !stopwords.has(w));
  // Prefer multi-char words; sort by length desc
  return words.sort((a, b) => b.length - a.length)[0] ?? query.split(' ')[0];
}

// ── Table printer ─────────────────────────────────────────────────────────────

function col(s, w, right = true) {
  const str = String(s);
  return right ? str.padStart(w) : str.padEnd(w);
}

function printTable(results) {
  const QW = 32, TW = 10, FW = 7, SW = 14;
  const W = QW + TW + FW + TW + FW + TW + SW + SW;
  const line = '─'.repeat(W);

  console.log('\n' + line);
  console.log(
    col('Query', QW, false) +
    col('Compactr', TW) + col('Files', FW) +
    col('grep-files', TW) + col('Files', FW) +
    col('grep-lines', TW) +
    col('Save vs -files', SW) +
    col('Save vs -lines', SW),
  );
  console.log(
    col('', QW, false) +
    col('tokens', TW) + col('', FW) +
    col('tokens', TW) + col('', FW) +
    col('tokens', TW) +
    col('tokens (%)', SW) +
    col('tokens (%)', SW),
  );
  console.log(line);

  let tc = 0, tgf = 0, tgl = 0;

  for (const r of results) {
    const label = r.query.length > QW - 1 ? r.query.slice(0, QW - 2) + '…' : r.query;
    const svf = r.grepFiles.tokens - r.compactr.tokens;
    const svl = r.grepLines.tokens - r.compactr.tokens;
    const pctf = r.grepFiles.tokens > 0
      ? `(${Math.round((1 - r.compactr.tokens / r.grepFiles.tokens) * 100)}%)`
      : '';
    const pctl = r.grepLines.tokens > 0
      ? `(${Math.round((1 - r.compactr.tokens / r.grepLines.tokens) * 100)}%)`
      : '';
    const signf = svf >= 0 ? '+' : '';
    const signl = svl >= 0 ? '+' : '';

    console.log(
      col(label, QW, false) +
      col(r.compactr.tokens, TW) + col(r.compactr.fileCount, FW) +
      col(r.grepFiles.tokens, TW) + col(r.grepFiles.fileCount, FW) +
      col(r.grepLines.tokens, TW) +
      col(`${signf}${svf} ${pctf}`, SW) +
      col(`${signl}${svl} ${pctl}`, SW),
    );

    tc += r.compactr.tokens;
    tgf += r.grepFiles.tokens;
    tgl += r.grepLines.tokens;
  }

  console.log(line);
  const svfTotal = tgf - tc;
  const svlTotal = tgl - tc;
  const pctfTotal = tgf > 0 ? Math.round((1 - tc / tgf) * 100) : 0;
  const pctlTotal = tgl > 0 ? Math.round((1 - tc / tgl) * 100) : 0;
  const signfTotal = svfTotal >= 0 ? '+' : '';
  const signlTotal = svlTotal >= 0 ? '+' : '';

  console.log(
    col('TOTAL', QW, false) +
    col(tc, TW) + col('', FW) +
    col(tgf, TW) + col('', FW) +
    col(tgl, TW) +
    col(`${signfTotal}${svfTotal} (${pctfTotal}%)`, SW) +
    col(`${signlTotal}${svlTotal} (${pctlTotal}%)`, SW),
  );
  console.log(line);

  console.log(`
Columns:
  Compactr   — tokens in the compactr query JSON (ranked read plan by default)
  grep-files — tokens if the agent got only a file-path list (like file_search / rg -l)
  grep-lines — tokens if the agent got file:line:content matches (like grep_search / rg -n)

Note: these savings are for the discovery step only. Compactr also reduces downstream
file-read cost because summaries + scores let agents pick fewer files to open.
Use --workflow to model the full round-trip cost including estimated file reads.
`);
}

/**
 * Compute average token size of source files in the repo.
 * Samples up to maxSamples files for speed.
 */
async function avgFileTokens(repoPath, maxSamples = 100) {
  const files = walkFiles(repoPath, repoPath);
  const sample = files.length <= maxSamples
    ? files
    : files.filter((_, i) => i % Math.ceil(files.length / maxSamples) === 0);

  let total = 0;
  let count = 0;
  for (const rel of sample) {
    try {
      const text = await readFile(path.join(repoPath, rel), 'utf8');
      total += estimateTokens(text);
      count++;
    } catch { /* skip unreadable */ }
  }
  return count > 0 ? Math.round(total / count) : 500;
}

function printWorkflowTable(results, avgTokens, readsWith, readsWithout) {
  console.log(`\n── Workflow estimate (discovery + file reads) ${'─'.repeat(35)}`);
  console.log(`   Avg file size  : ~${avgTokens} tokens`);
  console.log(`   Reads w/ cmpct : ${readsWith} file(s) per query`);
  console.log(`   Reads w/o cmpct: ${readsWithout} file(s) per query\n`);

  const QW = 32, TW = 14, SW = 16;
  const W = QW + TW + TW + SW;
  const line = '─'.repeat(W);

  console.log(line);
  console.log(
    col('Query', QW, false) +
    col('With Compactr', TW) +
    col('Without (grep)', TW) +
    col('Saved', SW),
  );
  console.log(
    col('', QW, false) +
    col('tokens', TW) +
    col('tokens', TW) +
    col('tokens (%)', SW),
  );
  console.log(line);

  let twc = 0, twoc = 0;
  const fileReadCost = avgTokens;

  for (const r of results) {
    // Without compactr: grep-lines discovery + (readsWithout × avg file)
    // Use grep-lines as baseline (closest to what grep_search returns)
    const withoutCost = r.grepLines.tokens + readsWithout * fileReadCost;
    // With compactr: if it returns no files, model the honest fallback to grep.
    const compactrReadCount = r.compactr.fileCount === 0 ? 0 : Math.min(readsWith, r.compactr.fileCount);
    const fallbackCost = r.compactr.fileCount === 0 ? withoutCost : 0;
    const withCost = r.compactr.tokens + compactrReadCount * fileReadCost + fallbackCost;
    const saved = withoutCost - withCost;
    const pct = withoutCost > 0 ? Math.round((saved / withoutCost) * 100) : 0;
    const sign = saved >= 0 ? '+' : '';
    const label = r.query.length > QW - 1 ? r.query.slice(0, QW - 2) + '…' : r.query;

    console.log(
      col(label, QW, false) +
      col(withCost, TW) +
      col(withoutCost, TW) +
      col(`${sign}${saved} (${pct}%)`, SW),
    );
    twc += withCost;
    twoc += withoutCost;
  }

  console.log(line);
  const totalSaved = twoc - twc;
  const totalPct = twoc > 0 ? Math.round((totalSaved / twoc) * 100) : 0;
  const totalSign = totalSaved >= 0 ? '+' : '';
  console.log(
    col('TOTAL', QW, false) +
    col(twc, TW) +
    col(twoc, TW) +
    col(`${totalSign}${totalSaved} (${totalPct}%)`, SW),
  );
  console.log(line);
  console.log(`\n  With Compactr  = discovery tokens + up to ${readsWith} × ${fileReadCost} (avg file)`);
  console.log(`                 = falls back to grep when Compactr returns no files`);
  console.log(`  Without Compactr = grep-lines tokens + ${readsWithout} × ${fileReadCost} (avg file)`);
  console.log(`  Tune --reads-with / --reads-without to match your observed agent behaviour.\n`);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!args.repo) {
    console.error(
      'Usage: node benchmarks/token-benchmark.mjs --repo <path> [--queries <file.json>] [--limit <n>] [--context <n>] [--workflow] [--reads-with <n>] [--reads-without <n>] [--json]',
    );
    process.exit(1);
  }

  const repoPath = path.resolve(args.repo);

  let queries = DEFAULT_QUERIES;
  if (args.queriesFile) {
    queries = JSON.parse(readFileSync(args.queriesFile, 'utf8'));
  }

  if (!args.json) {
    console.log(`\nCompactr Benchmark`);
    console.log(`Repository : ${repoPath}`);
    console.log(`Queries    : ${queries.length}`);
    console.log(`Limit      : ${args.limit} results per compactr query`);
    console.log(`\nBuilding / refreshing Compactr map…`);
  }

  const buildResult = spawnSync(process.execPath, [COMPACTR_SCRIPT, 'build'], {
    cwd: repoPath,
    encoding: 'utf8',
    timeout: 120_000,
  });

  if (!args.json && buildResult.stdout) {
    try {
      const b = JSON.parse(buildResult.stdout);
      console.log(`Map status : ${b.status} | ${b.files ?? '?'} files | ${b.durationMs}ms`);
    } catch { /* ignore */ }
  }

  if (!args.json) console.log(`\nRunning ${queries.length} queries…\n`);

  const results = [];

  for (const query of queries) {
    const term = extractSearchTerm(query);

    const [compactr, grep] = await Promise.all([
      Promise.resolve(runCompactrQuery(repoPath, query, args.limit)),
      runNodeGrep(repoPath, term, { contextLines: args.context }),
    ]);

    if (!args.json) {
      process.stdout.write(`  ${query.padEnd(40)} compactr=${compactr.tokens}t  grep-files=${grep.fileList.tokens}t  grep-lines=${grep.lineList.tokens}t${grep.capped ? ' (capped)' : ''}\n`);
    }

    results.push({
      query,
      term,
      compactr: {
        tokens: compactr.tokens,
        fileCount: compactr.fileCount,
        durationMs: compactr.durationMs,
      },
      grepFiles: {
        tokens: grep.fileList.tokens,
        fileCount: grep.fileList.fileCount,
      },
      grepLines: {
        tokens: grep.lineList.tokens,
        capped: grep.capped,
      },
      grepDurationMs: grep.durationMs,
    });
  }

  if (args.json) {
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  printTable(results);

  if (args.workflow) {
    const avg = await avgFileTokens(repoPath);
    printWorkflowTable(results, avg, args.readsWith, args.readsWithout);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
