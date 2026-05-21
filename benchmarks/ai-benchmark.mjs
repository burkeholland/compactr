#!/usr/bin/env node
/**
 * Compactr AI benchmark.
 *
 * Runs discovery, asks `copilot -p` which files it would read first, then scores
 * the AI-selected files against golden relevant files.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_COMPACTR_SCRIPT = path.join(SCRIPT_DIR, '..', 'skills', 'compactr', 'compactr.mjs');
const DEFAULT_METHODS = ['compactr', 'grep-files', 'grep-lines'];
const DEFAULT_LIMIT = 5;
const DEFAULT_TOP_K = 5;
const DEFAULT_CANDIDATE_LIMIT = 25;
const DEFAULT_MAX_MATCHES = 200;
const DEFAULT_MIN_WORKFLOW_SAVINGS = 25;
const MAX_GREP_FILE_BYTES = 200 * 1024;
const MAX_DISCOVERY_CHARS = 12_000;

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
    copilotBin: 'copilot',
    compactrScript: DEFAULT_COMPACTR_SCRIPT,
    methods: DEFAULT_METHODS,
    limit: DEFAULT_LIMIT,
    topK: DEFAULT_TOP_K,
    candidateLimit: DEFAULT_CANDIDATE_LIMIT,
    maxMatches: DEFAULT_MAX_MATCHES,
    minWorkflowSavings: DEFAULT_MIN_WORKFLOW_SAVINGS,
  };

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--repo') args.repo = argv[++index];
    else if (arg === '--golden') args.golden = argv[++index];
    else if (arg === '--copilot-bin') args.copilotBin = argv[++index];
    else if (arg === '--compactr-script') args.compactrScript = argv[++index];
    else if (arg === '--methods') args.methods = argv[++index].split(',').map((item) => item.trim()).filter(Boolean);
    else if (arg === '--limit') args.limit = readInteger(argv[++index], DEFAULT_LIMIT);
    else if (arg === '--top-k') args.topK = readInteger(argv[++index], DEFAULT_TOP_K);
    else if (arg === '--candidate-limit') args.candidateLimit = readInteger(argv[++index], DEFAULT_CANDIDATE_LIMIT);
    else if (arg === '--max-matches') args.maxMatches = readInteger(argv[++index], DEFAULT_MAX_MATCHES);
    else if (arg === '--max-tasks') args.maxTasks = readInteger(argv[++index], Number.POSITIVE_INFINITY);
    else if (arg === '--min-workflow-savings') args.minWorkflowSavings = readNumber(argv[++index], DEFAULT_MIN_WORKFLOW_SAVINGS);
    else if (arg === '--fail-on-regression') args.failOnRegression = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--dry-run') args.dryRun = true;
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
  return toPosix(String(value)).replace(/^\.\//, '');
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
    // Parse failure is surfaced via stderr and empty paths.
  }

  const rows = (parsed?.read ?? parsed?.results ?? [])
    .filter((item) => item?.path)
    .map((item) => ({
      path: normalizeRel(item.path),
      why: item.why ?? item.reason ?? '',
      summary: item.summary ?? '',
    }));

  return {
    name: 'compactr',
    raw,
    rows,
    paths: unique(rows.map((row) => row.path)),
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
        matchLines.push(`${rel}:${lineIndex + 1}:${lines[lineIndex].trim()}`);
        totalMatches++;
      } else {
        regex.lastIndex = 0;
      }
    }
  }

  const fileListRaw = matchingPaths.join('\n');
  const lineListRaw = matchLines.join('\n');
  const paths = unique(matchingPaths.map(normalizeRel));

  return {
    fileList: {
      name: 'grep-files',
      raw: fileListRaw,
      rows: paths.map((filePath) => ({ path: filePath })),
      paths,
      discoveryTokens: estimateTokens(fileListRaw),
    },
    lineList: {
      name: 'grep-lines',
      raw: lineListRaw,
      rows: paths.map((filePath) => ({ path: filePath })),
      paths,
      discoveryTokens: estimateTokens(lineListRaw),
    },
    capped: totalMatches >= maxMatches,
  };
}

function buildPrompt({ task, method, topK, candidateLimit }) {
  const candidatePaths = method.paths.slice(0, candidateLimit);
  const discovery = formatDiscovery(method, candidateLimit);
  return `You are participating in a repository file-discovery benchmark.

Repository task:
${task.query}

Discovery method:
${method.name}

Discovery output:
${discovery}

Choose up to ${topK} file paths from the discovery output that an agent should read first to solve the task.
Only choose paths that appear in the discovery output. Prefer the smallest useful set, in read order.
If any allowed candidate paths are listed, return at least one path. Do not return an empty paths array unless the allowed candidate list says "none".

Allowed candidate paths:
${candidatePaths.map((item) => `- ${item}`).join('\n') || '- none'}

Return ONLY strict JSON with this shape:
{"paths":["relative/path.ts"],"rationale":"short reason"}`;
}

function formatDiscovery(method, candidateLimit) {
  if (method.name === 'compactr') {
    return JSON.stringify({
      read: method.rows.slice(0, candidateLimit).map((row) => ({
        path: row.path,
        ...(row.why ? { why: row.why } : {}),
        ...(row.summary ? { summary: row.summary } : {}),
      })),
    });
  }

  const raw = method.raw.length > MAX_DISCOVERY_CHARS
    ? `${method.raw.slice(0, MAX_DISCOVERY_CHARS)}\n...<truncated>`
    : method.raw;
  return raw || '<no results>';
}

function runCopilot({ copilotBin, repoPath, prompt, dryRun }) {
  if (dryRun) {
    return {
      raw: '{"paths":[],"rationale":"dry run"}',
      promptTokens: estimateTokens(prompt),
      responseTokens: 0,
      parsed: { paths: [], rationale: 'dry run' },
    };
  }

  const cliPrompt = prompt.replace(/\s*\r?\n\s*/g, ' ').trim();
  const result = spawnCopilot({ copilotBin, repoPath, prompt: cliPrompt });

  const raw = `${result.stdout ?? ''}${result.stderr ? `\n${result.stderr}` : ''}`.trim();
  const response = extractCopilotResponse(raw);
  const parsed = parseJsonFromText(response);
  return {
    raw: response,
    promptTokens: estimateTokens(cliPrompt),
    responseTokens: estimateTokens(response),
    parsed,
    status: result.status,
  };
}

function spawnCopilot({ copilotBin, repoPath, prompt }) {
  const args = [
    '-p',
    prompt,
    '--allow-all-tools',
    '--allow-all-paths',
    '--stream',
    'off',
    '--silent',
    '--no-color',
    '--output-format',
    'json',
  ];

  if (process.platform !== 'win32') {
    return spawnSync(copilotBin, args, {
      cwd: repoPath,
      encoding: 'utf8',
      timeout: 180_000,
      windowsHide: true,
    });
  }

  const scriptPath = path.join(os.tmpdir(), `compactr-ai-copilot-${process.pid}-${Date.now()}.ps1`);
  const script = `$ErrorActionPreference = 'Stop'
$cmd = $env:COMPACTR_AI_COPILOT_BIN
if (-not (Test-Path -LiteralPath $cmd -ErrorAction SilentlyContinue)) {
  $cmd = (Get-Command $env:COMPACTR_AI_COPILOT_BIN).Source
}
$prompt = $env:COMPACTR_AI_PROMPT
& $cmd -p $prompt --allow-all-tools --allow-all-paths --stream off --silent --no-color --output-format json
`;
  writeFileSync(scriptPath, script, 'utf8');
  try {
    return spawnSync(windowsPowerShellBinary(), [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
    ], {
      cwd: repoPath,
      env: {
        ...process.env,
        COMPACTR_AI_COPILOT_BIN: copilotBin,
        COMPACTR_AI_PROMPT: prompt,
      },
      encoding: 'utf8',
      timeout: 180_000,
      windowsHide: true,
    });
  } finally {
    try {
      unlinkSync(scriptPath);
    } catch {
      // Best-effort cleanup of a temporary wrapper script.
    }
  }
}

function windowsPowerShellBinary() {
  const pwsh = spawnSync('pwsh.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return pwsh.error ? 'powershell.exe' : 'pwsh.exe';
}

function extractCopilotResponse(jsonl) {
  let finalMessage = '';
  let deltaMessage = '';

  for (const line of jsonl.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'assistant.message' && typeof event.data?.content === 'string') {
      finalMessage = event.data.content;
    } else if (event.type === 'assistant.message_delta' && typeof event.data?.deltaContent === 'string') {
      deltaMessage += event.data.deltaContent;
    }
  }

  return (finalMessage || deltaMessage || jsonl).trim();
}

function parseJsonFromText(text) {
  const trimmed = text.trim();
  const candidates = [
    trimmed,
    trimmed.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1],
    trimmed.match(/(\{[\s\S]*\})/)?.[1],
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      return {
        paths: Array.isArray(parsed.paths) ? parsed.paths.map(normalizeRel) : [],
        rationale: typeof parsed.rationale === 'string' ? parsed.rationale : '',
      };
    } catch {
      // Try the next candidate.
    }
  }

  return { paths: [], rationale: 'Could not parse JSON response.' };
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

async function evaluateAiSelection({ repoPath, task, method, ai, topK, fileTokenCache }) {
  const allowed = new Set(method.paths);
  const selected = unique((ai.parsed?.paths ?? [])
    .map(normalizeRel)
    .filter((filePath) => allowed.has(filePath)))
    .slice(0, topK);
  const relevance = selected.map((candidate) => isRelevant(candidate, task));
  const firstHitIndex = relevance.findIndex(Boolean);
  const hit = firstHitIndex !== -1;
  const filesRead = hit ? firstHitIndex + 1 : selected.length;
  let readTokens = 0;

  for (const candidate of selected.slice(0, filesRead)) {
    readTokens += await readFileTokens(repoPath, candidate, fileTokenCache);
  }

  const exactRelevant = relevantFiles(task);
  const exactHits = selected.filter((candidate) => exactRelevant.has(candidate)).length;
  const aiTokens = ai.promptTokens + ai.responseTokens;

  return {
    name: method.name,
    discoveryTokens: method.discoveryTokens,
    aiTokens,
    readTokens,
    workflowTokens: method.discoveryTokens + aiTokens + readTokens,
    selected,
    rationale: ai.parsed?.rationale ?? '',
    hit,
    miss: !hit,
    filesReadToHit: hit ? filesRead : null,
    precisionAtK: selected.length > 0
      ? relevance.filter(Boolean).length / selected.length
      : 0,
    recallAtK: exactRelevant.size > 0
      ? exactHits / exactRelevant.size
      : null,
    mrr: hit ? 1 / (firstHitIndex + 1) : 0,
    rawAiResponse: ai.raw,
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
  const methodResults = results
    .map((result) => result.methods[methodName])
    .filter(Boolean);
  const count = methodResults.length || 1;
  const recalls = methodResults
    .map((result) => result.recallAtK)
    .filter((value) => value !== null);

  return {
    method: methodName,
    discoveryTokens: sum(methodResults, 'discoveryTokens'),
    aiTokens: sum(methodResults, 'aiTokens'),
    readTokens: sum(methodResults, 'readTokens'),
    workflowTokens: sum(methodResults, 'workflowTokens'),
    hitRate: methodResults.filter((result) => result.hit).length / count,
    missRate: methodResults.filter((result) => result.miss).length / count,
    precisionAtK: average(methodResults.map((result) => result.precisionAtK)),
    recallAtK: recalls.length > 0 ? average(recalls) : null,
    mrr: average(methodResults.map((result) => result.mrr)),
  };
}

function sum(items, key) {
  return items.reduce((total, item) => total + item[key], 0);
}

function average(values) {
  if (values.length === 0) return 0;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function tokenSavings(baseline, candidate) {
  if (baseline === 0) return 0;
  return (baseline - candidate) / baseline;
}

function pct(value) {
  return `${Math.round(value * 100)}%`;
}

function col(value, width, right = true) {
  const text = String(value);
  return right ? text.padStart(width) : text.padEnd(width);
}

function truncate(value, width) {
  return value.length > width ? `${value.slice(0, width - 1)}…` : value;
}

function printSummary({ repoPath, goldenPath, results, aggregates, topK }) {
  console.log('\nCompactr AI Benchmark');
  console.log(`Repository : ${repoPath}`);
  console.log(`Golden     : ${goldenPath}`);
  console.log(`Tasks      : ${results.length}`);
  console.log(`Top K      : ${topK}`);

  console.log('\n── Aggregate AI quality + cost ─────────────────────────────────────────');
  console.log(
    col('Method', 12, false) +
    col('Disc', 10) +
    col('AI', 10) +
    col('Read', 10) +
    col('Workflow', 12) +
    col('Hit', 8) +
    col('MRR', 8) +
    col('P@K', 8) +
    col('R@K', 8),
  );
  for (const item of aggregates) {
    console.log(
      col(item.method, 12, false) +
      col(item.discoveryTokens, 10) +
      col(item.aiTokens, 10) +
      col(item.readTokens, 10) +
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
  if (compactr && grepFiles) console.log(`\nWorkflow token savings vs grep-files: ${pct(tokenSavings(grepFiles.workflowTokens, compactr.workflowTokens))}`);
  if (compactr && grepLines) console.log(`Workflow token savings vs grep-lines: ${pct(tokenSavings(grepLines.workflowTokens, compactr.workflowTokens))}`);

  console.log('\n── Per task ─────────────────────────────────────────────────────────────');
  console.log(
    col('Query', 34, false) +
    aggregates.map((item) => col(item.method, 20)).join(''),
  );
  for (const result of results) {
    console.log(
      col(truncate(result.query, 33), 34, false) +
      aggregates.map((item) => col(formatMethod(result.methods[item.method]), 20)).join(''),
    );
  }
}

function formatMethod(result) {
  if (!result) return 'n/a';
  const hit = result.hit ? `hit@${result.filesReadToHit}` : 'miss';
  return `${hit}/${result.workflowTokens}t`;
}

function checkRegression({ aggregates, minWorkflowSavings }) {
  const compactr = aggregates.find((item) => item.method === 'compactr');
  const grepLines = aggregates.find((item) => item.method === 'grep-lines');
  if (!compactr || !grepLines) return [];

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
    console.error('Usage: node benchmarks/ai-benchmark.mjs --repo <path> --golden <golden.json> [--methods compactr,grep-files,grep-lines] [--max-tasks 1] [--json]');
    process.exit(1);
  }

  const repoPath = path.resolve(args.repo);
  const goldenPath = path.resolve(args.golden);
  const compactrScript = path.resolve(args.compactrScript);
  const tasks = JSON.parse(readFileSync(goldenPath, 'utf8')).slice(0, args.maxTasks);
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

    const methods = {
      compactr,
      'grep-files': grep.fileList,
      'grep-lines': grep.lineList,
    };
    const methodResults = {};

    for (const methodName of args.methods) {
      const method = methods[methodName];
      if (!method) throw new Error(`Unknown method: ${methodName}`);
      const prompt = buildPrompt({
        task,
        method,
        topK: args.topK,
        candidateLimit: args.candidateLimit,
      });
      const ai = runCopilot({
        copilotBin: args.copilotBin,
        repoPath,
        prompt,
        dryRun: args.dryRun,
      });
      methodResults[methodName] = await evaluateAiSelection({
        repoPath,
        task,
        method,
        ai,
        topK: args.topK,
        fileTokenCache,
      });
    }

    results.push({
      query: task.query,
      searchTerm: term,
      grepCapped: grep.capped,
      methods: methodResults,
    });
  }

  const aggregates = args.methods.map((method) => aggregate(results, method));
  const output = {
    repoPath,
    goldenPath,
    topK: args.topK,
    aggregates,
    results,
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
