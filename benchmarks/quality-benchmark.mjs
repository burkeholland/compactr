#!/usr/bin/env node
/**
 * Compactr quality benchmark.
 *
 * Measures whether Compactr saves tokens without sacrificing retrieval quality.
 * Golden tasks define relevant files and optional acceptable directories.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_COMPACTR_SCRIPT = path.join(SCRIPT_DIR, '..', 'skills', 'compactr', 'compactr.mjs');
const DEFAULT_LIMIT = 5;
const DEFAULT_MAX_MATCHES = 200;
const DEFAULT_MIN_WORKFLOW_SAVINGS = 25;
const MAX_GREP_FILE_BYTES = 200 * 1024;

const SKIP_DIRS = new Set([
  '.git', '.compactr', 'node_modules', 'dist', 'build', 'coverage',
  '.next', '.nuxt', '__pycache__', 'vendor', 'target', '.venv',
]);

const SKIP_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.woff', '.woff2',
  '.ttf', '.eot', '.mp4', '.mp3', '.pdf', '.zip', '.tar', '.gz',
  '.lock', '.sum', '.snap',
]);

function parseArgs(argv) {
  const args = {
    limit: DEFAULT_LIMIT,
    topK: DEFAULT_LIMIT,
    maxMatches: DEFAULT_MAX_MATCHES,
    minWorkflowSavings: DEFAULT_MIN_WORKFLOW_SAVINGS,
    compactrScript: DEFAULT_COMPACTR_SCRIPT,
  };

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--repo') args.repo = argv[++index];
    else if (arg === '--golden') args.golden = argv[++index];
    else if (arg === '--limit') args.limit = readInteger(argv[++index], DEFAULT_LIMIT);
    else if (arg === '--top-k') args.topK = readInteger(argv[++index], args.limit);
    else if (arg === '--max-matches') args.maxMatches = readInteger(argv[++index], DEFAULT_MAX_MATCHES);
    else if (arg === '--compactr-script') args.compactrScript = argv[++index];
    else if (arg === '--min-workflow-savings') args.minWorkflowSavings = readNumber(argv[++index], DEFAULT_MIN_WORKFLOW_SAVINGS);
    else if (arg === '--fail-on-regression') args.failOnRegression = true;
    else if (arg === '--json') args.json = true;
    else throw new Error(`Unknown option: ${arg}`);
  }

  return args;
}

function readInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function estimateTokens(text) {
  return Math.ceil(String(text).length / 4);
}

function toPosix(value) {
  return value.split(path.sep).join('/').replaceAll('\\', '/');
}

function normalizeRel(value) {
  return toPosix(value).replace(/^\.\//, '');
}

function walkFiles(dir, repoPath, results = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.env') continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkFiles(abs, repoPath, results);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SKIP_EXTS.has(ext)) continue;
      results.push(toPosix(path.relative(repoPath, abs)));
    }
  }
  return results;
}

function extractSearchTerm(query) {
  const stopwords = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'have', 'has']);
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length >= 4 && !stopwords.has(word));
  return words.sort((a, b) => b.length - a.length)[0] ?? query.split(' ')[0];
}

function runCompactrQuery({ repoPath, query, limit, compactrScript }) {
  const result = spawnSync(process.execPath, [
    compactrScript,
    'query',
    query,
    '--limit',
    String(limit),
  ], {
    cwd: repoPath,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });

  const raw = result.stdout ?? '';
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Parse failure is represented as an empty candidate list plus stderr below.
  }

  const candidates = (parsed?.read ?? parsed?.results ?? [])
    .map((item) => normalizeRel(item.path))
    .filter(Boolean);

  return {
    name: 'compactr',
    raw,
    paths: unique(candidates),
    discoveryTokens: estimateTokens(raw),
    stderr: result.stderr?.trim() || null,
  };
}

async function runNodeGrep({ repoPath, term, maxMatches }) {
  const allFiles = walkFiles(repoPath, repoPath);
  const regex = new RegExp(escapeRegex(term), 'gi');
  const matchingPaths = [];
  const matchLines = [];
  let totalMatches = 0;

  for (const rel of allFiles) {
    if (totalMatches >= maxMatches) break;
    const abs = path.join(repoPath, rel);
    let stat;
    try {
      stat = statSync(abs);
    } catch {
      continue;
    }
    if (stat.size > MAX_GREP_FILE_BYTES) continue;

    let text;
    try {
      text = await readFile(abs, 'utf8');
    } catch {
      continue;
    }

    const lines = text.split('\n');
    let fileMatched = false;
    for (let lineIndex = 0; lineIndex < lines.length && totalMatches < maxMatches; lineIndex++) {
      if (regex.test(lines[lineIndex])) {
        regex.lastIndex = 0;
        if (!fileMatched) {
          matchingPaths.push(rel);
          fileMatched = true;
        }
        matchLines.push(`${rel}:${lineIndex + 1}:${lines[lineIndex]}`);
        totalMatches++;
      } else {
        regex.lastIndex = 0;
      }
    }
  }

  const fileListRaw = matchingPaths.join('\n');
  const lineListRaw = matchLines.join('\n');

  return {
    fileList: {
      name: 'grep-files',
      raw: fileListRaw,
      paths: unique(matchingPaths.map(normalizeRel)),
      discoveryTokens: estimateTokens(fileListRaw),
    },
    lineList: {
      name: 'grep-lines',
      raw: lineListRaw,
      paths: unique(matchingPaths.map(normalizeRel)),
      discoveryTokens: estimateTokens(lineListRaw),
    },
    capped: totalMatches >= maxMatches,
  };
}

async function readFileTokens(repoPath, rel, cache) {
  const normalized = normalizeRel(rel);
  if (cache.has(normalized)) return cache.get(normalized);
  const abs = path.join(repoPath, normalized);
  let tokens = 0;
  try {
    tokens = estimateTokens(await readFile(abs, 'utf8'));
  } catch {
    tokens = 0;
  }
  cache.set(normalized, tokens);
  return tokens;
}

async function evaluateMethod({ repoPath, task, method, topK, fileTokenCache }) {
  const topPaths = method.paths.slice(0, topK);
  const relevance = topPaths.map((candidate) => isRelevant(candidate, task));
  const firstHitIndex = relevance.findIndex(Boolean);
  const hit = firstHitIndex !== -1;
  const filesRead = hit ? firstHitIndex + 1 : topPaths.length;
  let readTokens = 0;

  for (const candidate of topPaths.slice(0, filesRead)) {
    readTokens += await readFileTokens(repoPath, candidate, fileTokenCache);
  }

  const exactRelevant = relevantFiles(task);
  const exactHits = topPaths.filter((candidate) => exactRelevant.has(candidate)).length;

  return {
    name: method.name,
    discoveryTokens: method.discoveryTokens,
    readTokens,
    workflowTokens: method.discoveryTokens + readTokens,
    candidates: topPaths,
    hit,
    miss: !hit,
    filesReadToHit: hit ? filesRead : null,
    precisionAtK: topPaths.length > 0
      ? relevance.filter(Boolean).length / topPaths.length
      : 0,
    recallAtK: exactRelevant.size > 0
      ? exactHits / exactRelevant.size
      : null,
    mrr: hit ? 1 / (firstHitIndex + 1) : 0,
  };
}

function relevantFiles(task) {
  return new Set([
    ...(task.relevant ?? []),
    ...(task.mustInclude ?? []),
  ].map(normalizeRel));
}

function acceptableDirs(task) {
  return (task.acceptableDirs ?? []).map((dir) => {
    const normalized = normalizeRel(dir);
    return normalized.endsWith('/') ? normalized : `${normalized}/`;
  });
}

function isRelevant(candidate, task) {
  const normalized = normalizeRel(candidate);
  if (relevantFiles(task).has(normalized)) return true;
  return acceptableDirs(task).some((dir) => normalized.startsWith(dir));
}

function validateTasks(tasks, repoPath) {
  for (const [index, task] of tasks.entries()) {
    if (!task.query) throw new Error(`Golden task ${index + 1} is missing "query".`);
    const files = [...relevantFiles(task)];
    if (files.length === 0 && acceptableDirs(task).length === 0) {
      throw new Error(`Golden task "${task.query}" needs relevant files or acceptableDirs.`);
    }
    for (const rel of files) {
      if (!existsSync(path.join(repoPath, rel))) {
        throw new Error(`Golden task "${task.query}" references missing file: ${rel}`);
      }
    }
  }
}

function aggregate(results, methodName) {
  const methodResults = results.map((result) => result.methods[methodName]);
  const count = methodResults.length || 1;
  const recalls = methodResults
    .map((result) => result.recallAtK)
    .filter((value) => value !== null);

  return {
    method: methodName,
    discoveryTokens: sum(methodResults, 'discoveryTokens'),
    readTokens: sum(methodResults, 'readTokens'),
    workflowTokens: sum(methodResults, 'workflowTokens'),
    hitRate: methodResults.filter((result) => result.hit).length / count,
    missRate: methodResults.filter((result) => result.miss).length / count,
    precisionAtK: average(methodResults.map((result) => result.precisionAtK)),
    recallAtK: recalls.length > 0 ? average(recalls) : null,
    mrr: average(methodResults.map((result) => result.mrr)),
    avgFilesReadToHit: average(methodResults
      .map((result) => result.filesReadToHit)
      .filter((value) => value !== null)),
  };
}

function sum(items, key) {
  return items.reduce((total, item) => total + item[key], 0);
}

function average(values) {
  if (values.length === 0) return 0;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function pct(value) {
  return `${Math.round(value * 100)}%`;
}

function tokenSavings(baseline, candidate) {
  if (baseline === 0) return 0;
  return (baseline - candidate) / baseline;
}

function col(value, width, right = true) {
  const text = String(value);
  return right ? text.padStart(width) : text.padEnd(width);
}

function printSummary({ repoPath, goldenPath, results, aggregates, topK }) {
  console.log('\nCompactr Quality Benchmark');
  console.log(`Repository : ${repoPath}`);
  console.log(`Golden     : ${goldenPath}`);
  console.log(`Tasks      : ${results.length}`);
  console.log(`Top K      : ${topK}`);

  console.log('\n── Aggregate quality + cost ─────────────────────────────────────────────');
  console.log(
    col('Method', 12, false) +
    col('Discovery', 12) +
    col('Read', 12) +
    col('Workflow', 12) +
    col('Hit', 8) +
    col('MRR', 8) +
    col('P@K', 8) +
    col('R@K', 8),
  );
  for (const item of aggregates) {
    console.log(
      col(item.method, 12, false) +
      col(item.discoveryTokens, 12) +
      col(item.readTokens, 12) +
      col(item.workflowTokens, 12) +
      col(pct(item.hitRate), 8) +
      col(item.mrr.toFixed(2), 8) +
      col(item.precisionAtK.toFixed(2), 8) +
      col(item.recallAtK === null ? 'n/a' : item.recallAtK.toFixed(2), 8),
    );
  }

  const compactr = aggregates.find((item) => item.method === 'compactr');
  const grepFiles = aggregates.find((item) => item.method === 'grep-files');
  const grepLines = aggregates.find((item) => item.method === 'grep-lines');
  console.log('\nWorkflow token savings:');
  console.log(`  vs grep-files: ${pct(tokenSavings(grepFiles.workflowTokens, compactr.workflowTokens))}`);
  console.log(`  vs grep-lines: ${pct(tokenSavings(grepLines.workflowTokens, compactr.workflowTokens))}`);

  console.log('\n── Per task ──────────────────────────────────────────────────────────────');
  console.log(
    col('Query', 34, false) +
    col('Compactr', 18) +
    col('grep-files', 18) +
    col('grep-lines', 18),
  );
  for (const result of results) {
    console.log(
      col(truncate(result.query, 33), 34, false) +
      col(formatMethod(result.methods.compactr), 18) +
      col(formatMethod(result.methods['grep-files']), 18) +
      col(formatMethod(result.methods['grep-lines']), 18),
    );
  }
}

function formatMethod(result) {
  const hit = result.hit ? `hit@${result.filesReadToHit}` : 'miss';
  return `${hit}/${result.workflowTokens}t`;
}

function truncate(value, width) {
  return value.length > width ? `${value.slice(0, width - 1)}…` : value;
}

function checkRegression({ aggregates, minWorkflowSavings }) {
  const compactr = aggregates.find((item) => item.method === 'compactr');
  const grepLines = aggregates.find((item) => item.method === 'grep-lines');
  const workflowSavings = tokenSavings(grepLines.workflowTokens, compactr.workflowTokens);
  const minSavings = minWorkflowSavings / 100;
  const failures = [];

  if (compactr.hitRate < grepLines.hitRate) {
    failures.push(`Compactr hit rate ${pct(compactr.hitRate)} is below grep-lines ${pct(grepLines.hitRate)}.`);
  }
  if (compactr.mrr + 0.001 < grepLines.mrr) {
    failures.push(`Compactr MRR ${compactr.mrr.toFixed(2)} is below grep-lines ${grepLines.mrr.toFixed(2)}.`);
  }
  if (workflowSavings < minSavings) {
    failures.push(`Compactr workflow savings ${pct(workflowSavings)} are below ${minWorkflowSavings}%.`);
  }

  return failures;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function unique(items) {
  return [...new Set(items.filter(Boolean))];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.repo || !args.golden) {
    console.error('Usage: node benchmarks/quality-benchmark.mjs --repo <path> --golden <golden.json> [--limit 5] [--top-k 5] [--json] [--fail-on-regression]');
    process.exit(1);
  }

  const repoPath = path.resolve(args.repo);
  const goldenPath = path.resolve(args.golden);
  const compactrScript = path.resolve(args.compactrScript);
  const tasks = JSON.parse(readFileSync(goldenPath, 'utf8'));
  validateTasks(tasks, repoPath);

  const build = spawnSync(process.execPath, [compactrScript, 'build'], {
    cwd: repoPath,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
  if (build.status !== 0) {
    throw new Error(`Compactr build failed: ${build.stderr || build.stdout}`);
  }

  const fileTokenCache = new Map();
  const results = [];

  for (const task of tasks) {
    const term = task.searchTerm ?? extractSearchTerm(task.query);
    const [compactr, grep] = await Promise.all([
      Promise.resolve(runCompactrQuery({
        repoPath,
        query: task.query,
        limit: args.limit,
        compactrScript,
      })),
      runNodeGrep({
        repoPath,
        term,
        maxMatches: args.maxMatches,
      }),
    ]);

    results.push({
      query: task.query,
      searchTerm: term,
      grepCapped: grep.capped,
      methods: {
        compactr: await evaluateMethod({
          repoPath,
          task,
          method: compactr,
          topK: args.topK,
          fileTokenCache,
        }),
        'grep-files': await evaluateMethod({
          repoPath,
          task,
          method: grep.fileList,
          topK: args.topK,
          fileTokenCache,
        }),
        'grep-lines': await evaluateMethod({
          repoPath,
          task,
          method: grep.lineList,
          topK: args.topK,
          fileTokenCache,
        }),
      },
    });
  }

  const aggregates = ['compactr', 'grep-files', 'grep-lines']
    .map((method) => aggregate(results, method));

  const output = {
    repoPath,
    goldenPath,
    topK: args.topK,
    aggregates,
    results,
    savings: {
      workflowVsGrepFiles: tokenSavings(
        aggregates.find((item) => item.method === 'grep-files').workflowTokens,
        aggregates.find((item) => item.method === 'compactr').workflowTokens,
      ),
      workflowVsGrepLines: tokenSavings(
        aggregates.find((item) => item.method === 'grep-lines').workflowTokens,
        aggregates.find((item) => item.method === 'compactr').workflowTokens,
      ),
    },
  };

  if (args.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    printSummary({ repoPath, goldenPath, results, aggregates, topK: args.topK });
  }

  if (args.failOnRegression) {
    const failures = checkRegression({
      aggregates,
      minWorkflowSavings: args.minWorkflowSavings,
    });
    if (failures.length > 0) {
      for (const failure of failures) console.error(failure);
      process.exitCode = 1;
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
