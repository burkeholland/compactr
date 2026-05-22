#!/usr/bin/env node
/**
 * Real Copilot benchmark for Compactr on burkeholland/urlist.
 *
 * This runner clones urlist into a local cache, disables pushes in that clone,
 * verifies the Compactr hook can create the map, then asks Copilot to solve
 * golden discovery tasks with and without Compactr across a model matrix.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_REPO_URL = 'https://github.com/burkeholland/urlist.git';
const DEFAULT_REPO_REF = '57205c55cc77f02aab98712b5f19c06a6cd85a4c';
const DEFAULT_CACHE_DIR = path.join(REPO_ROOT, '.bench-cache');
const DEFAULT_CLONE_DIR = path.join(DEFAULT_CACHE_DIR, 'urlist');
const DEFAULT_GOLDEN = path.join(SCRIPT_DIR, 'urlist-quality.json');
const DEFAULT_COMPACTR_SCRIPT = path.join(REPO_ROOT, 'skills', 'compactr', 'compactr.mjs');
const DEFAULT_MODELS = ['claude-sonnet-4.6', 'gpt-5.5', 'claude-opus-4.7'];
const DEFAULT_MODES = ['compactr', 'baseline'];
const DEFAULT_RUNS = 1;
const DEFAULT_MAX_TASKS = Number.POSITIVE_INFINITY;
const DEFAULT_TIMEOUT_MS = 240_000;
const DEFAULT_BENCHMARK_MODE = 'cold-start';
const MAX_FILE_CHARS = 6000;
const DASHBOARD_FILE = 'urlist-agent-dashboard.html';
const HISTORY_FILE = 'urlist-agent-history.json';
const LATEST_FILE = 'urlist-agent-latest.json';

function parseArgs(argv) {
  const args = {
    repoUrl: DEFAULT_REPO_URL,
    repoRef: DEFAULT_REPO_REF,
    cloneDir: DEFAULT_CLONE_DIR,
    golden: DEFAULT_GOLDEN,
    compactrScript: DEFAULT_COMPACTR_SCRIPT,
    copilotBin: 'copilot',
    models: DEFAULT_MODELS,
    modes: DEFAULT_MODES,
    runs: DEFAULT_RUNS,
    maxTasks: DEFAULT_MAX_TASKS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    benchmarkMode: DEFAULT_BENCHMARK_MODE,
    outDir: path.join(SCRIPT_DIR, 'results'),
  };

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--repo-url') args.repoUrl = argv[++index];
    else if (arg === '--repo-ref') args.repoRef = argv[++index];
    else if (arg === '--clone-dir') args.cloneDir = argv[++index];
    else if (arg === '--golden') args.golden = argv[++index];
    else if (arg === '--compactr-script') args.compactrScript = argv[++index];
    else if (arg === '--copilot-bin') args.copilotBin = argv[++index];
    else if (arg === '--models') args.models = splitList(argv[++index]);
    else if (arg === '--modes') args.modes = splitList(argv[++index]);
    else if (arg === '--runs') args.runs = readInteger(argv[++index], DEFAULT_RUNS);
    else if (arg === '--max-tasks') args.maxTasks = readInteger(argv[++index], DEFAULT_MAX_TASKS);
    else if (arg === '--task-ids') args.taskIds = splitList(argv[++index]);
    else if (arg === '--benchmark-mode') args.benchmarkMode = argv[++index];
    else if (arg === '--timeout-ms') args.timeoutMs = readInteger(argv[++index], DEFAULT_TIMEOUT_MS);
    else if (arg === '--out-dir') args.outDir = argv[++index];
    else if (arg === '--json') args.json = true;
    else if (arg === '--skip-copilot') args.skipCopilot = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!['cold-start', 'candidate'].includes(args.benchmarkMode)) {
    throw new Error(`Unknown benchmark mode: ${args.benchmarkMode}`);
  }

  return args;
}

function splitList(value) {
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function readInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });
  if (options.check !== false && result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed:\n${result.stderr || result.stdout}`);
  }
  return result;
}

function ensureClone({ repoUrl, repoRef, cloneDir }) {
  mkdirSync(path.dirname(path.resolve(cloneDir)), { recursive: true });
  if (!existsSync(path.join(cloneDir, '.git'))) {
    run('git', ['clone', '--no-tags', repoUrl, cloneDir]);
  }

  run('git', ['remote', 'set-url', '--push', 'origin', 'DISABLED_BY_COMPACTR_BENCHMARK'], { cwd: cloneDir });
  run('git', ['fetch', '--no-tags', 'origin', repoRef], { cwd: cloneDir });
  run('git', ['checkout', '--detach', repoRef], { cwd: cloneDir });
  run('git', ['remote', 'set-url', '--push', 'origin', 'DISABLED_BY_COMPACTR_BENCHMARK'], { cwd: cloneDir });

  return {
    path: path.resolve(cloneDir),
    commit: run('git', ['rev-parse', 'HEAD'], { cwd: cloneDir }).stdout.trim(),
    pushUrl: run('git', ['remote', 'get-url', '--push', 'origin'], { cwd: cloneDir }).stdout.trim(),
  };
}

function resetRepoState(repoPath) {
  run('git', ['reset', '--hard', 'HEAD'], { cwd: repoPath });
  run('git', ['clean', '-fdx', '-e', '.compactr/'], { cwd: repoPath });
}

async function prepareRunRepo({ repoPath, compactrScript, mode, benchmarkMode }) {
  resetRepoState(repoPath);
  if (benchmarkMode !== 'cold-start') return;
  if (mode === 'compactr') {
    await buildMapForBenchmark({ repoPath, compactrScript });
  } else {
    rmSync(path.join(repoPath, '.compactr'), { recursive: true, force: true });
  }
}

async function buildMapForBenchmark({ repoPath, compactrScript }) {
  const build = run(process.execPath, [compactrScript, 'build'], {
    cwd: repoPath,
  });
  if (build.status !== 0) {
    throw new Error(`Compactr build failed: ${build.stderr || build.stdout}`);
  }
}

async function verifyHook({ repoPath, compactrScript }) {
  rmSync(path.join(repoPath, '.compactr'), { recursive: true, force: true });
  const payload = JSON.stringify({ cwd: repoPath });
  const hook = run(process.execPath, [compactrScript, 'hook-session-start'], {
    cwd: repoPath,
    input: payload,
  });
  const mapPath = path.join(repoPath, '.compactr', 'project-map.json');
  if (!existsSync(mapPath)) {
    throw new Error(`hook-session-start did not create ${mapPath}`);
  }

  const map = JSON.parse(await readFile(mapPath, 'utf8'));
  return {
    exitCode: hook.status,
    mapPath: '.compactr/project-map.json',
    schemaVersion: map.schemaVersion,
    status: map.stats?.status ?? null,
    fileCount: map.files?.length ?? 0,
    generatedAt: map.generatedAt,
  };
}

async function buildDiscovery({ repoPath, compactrScript, task }) {
  const compactr = run(process.execPath, [compactrScript, 'query', task.query, '--limit', '8'], {
    cwd: repoPath,
  });
  const compactrRaw = compactr.stdout.trim();
  let compactrPaths = [];
  try {
    const parsed = JSON.parse(compactrRaw);
    compactrPaths = (parsed.read ?? parsed.results ?? []).map((item) => normalizeRel(item.path)).filter(Boolean);
  } catch {
    compactrPaths = [];
  }

  const baselinePaths = await grepFiles(repoPath, task.searchTerm ?? extractSearchTerm(task.query));
  return {
    compactr: { raw: compactrRaw, paths: compactrPaths },
    baseline: { raw: baselinePaths.join('\n'), paths: baselinePaths },
  };
}

async function grepFiles(repoPath, term) {
  const args = ['--files-with-matches', '--fixed-strings', '--ignore-case', term, '.'];
  const result = run('git', ['grep', ...args], { cwd: repoPath, check: false });
  if (result.status !== 0 && !result.stdout.trim()) return [];
  return unique(result.stdout.split(/\r?\n/).map(normalizeRel).filter(Boolean));
}

function extractSearchTerm(query) {
  const stopwords = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'where', 'does']);
  const words = query.toLowerCase().split(/\s+/).filter((word) => word.length >= 4 && !stopwords.has(word));
  return words.sort((a, b) => b.length - a.length)[0] ?? query.split(' ')[0];
}

async function buildPrompt({ task, mode, discovery }) {
  const candidates = discovery.paths.slice(0, 20);
  return `You are evaluating repository discovery for a benchmark. Do not run git push and do not contact any remote except normal local tool execution.

Repository: burkeholland/urlist
Task kind: ${task.kind ?? 'discovery'}
Task: ${task.query}

Discovery mode: ${mode}
Discovery output:
${discovery.raw || '<no discovery results>'}

Inspect the repository as needed, but keep the work minimal. If this is a feature/change task, identify the files an agent would need to edit or understand first; you do not need to complete the implementation.

Return ONLY strict JSON:
{"paths":["relative/path.ts"],"answer":"one sentence","confidence":"high|medium|low"}

Rules:
- Choose paths from the repository.
- Prefer paths from the discovery output when it has useful candidates.
- Do not invent paths.
- Do not include markdown.
- If you edit files while exploring, the benchmark will roll back the clone before the next run.

Allowed discovery candidates:
${candidates.map((item) => `- ${item}`).join('\n') || '- none'}`;
}

async function buildColdStartPrompt({ task, mode, compactrScript }) {
  const compactrInstruction = mode === 'compactr'
    ? `Compactr is available. Before broad grep, glob, find, file listing, or repo-wide search, run this from the repository root and inspect the returned files first:
node "${compactrScript}" query "${escapePromptArg(task.query)}"

If Compactr returns useful files for this planning task, avoid repo-wide search and answer from the returned paths/reasons. Do not read files unless a specific returned path looks ambiguous or contradictory; this benchmark scores the file plan, not implementation details. If Compactr returns no useful files or the returned files do not explain the task, continue with normal search.`
    : `Compactr is not available in this run. Do not read .compactr, do not run compactr.mjs, and do not use the Compactr map. Use normal repository discovery tools.`;

  return `You are participating in a cold-start repository benchmark. Do not run git push and do not contact any remote except normal local tool execution.

Repository: burkeholland/urlist
Task kind: ${task.kind ?? 'discovery'}
Task: ${task.query}

${compactrInstruction}

Work as a real coding agent would from a cold start. Inspect the repository as needed. If this is a feature/change task, identify the files an agent would need to edit or understand first; you do not need to complete the implementation.

Return ONLY strict JSON:
{"paths":["relative/path.ts"],"answer":"one sentence","confidence":"high|medium|low"}

Rules:
- Choose repository-relative paths.
- Do not invent paths.
- Do not include markdown.
- If you edit files while exploring, the benchmark will roll back the clone before the next run.`;
}

function escapePromptArg(value) {
  return String(value).replaceAll('"', '\\"');
}

function runCopilot({ copilotBin, repoPath, model, prompt, timeoutMs }) {
  const args = [
    '-p',
    prompt.replace(/\s*\r?\n\s*/g, ' ').trim(),
    '--model',
    model,
    '--allow-all',
    '--stream',
    'off',
    '--no-color',
  ];
  return spawnCopilot(copilotBin, args, repoPath, timeoutMs);
}

function spawnCopilot(copilotBin, args, cwd, timeoutMs) {
  if (process.platform !== 'win32') {
    return spawnSync(copilotBin, args, { cwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  }

  const scriptPath = path.join(os.tmpdir(), `compactr-agent-bench-${process.pid}-${Date.now()}.ps1`);
  const script = `$ErrorActionPreference = 'Stop'
$cmd = $env:COMPACTR_BENCH_COPILOT_BIN
if (-not (Test-Path -LiteralPath $cmd -ErrorAction SilentlyContinue)) {
  $cmd = (Get-Command $env:COMPACTR_BENCH_COPILOT_BIN).Source
}
$raw = $env:COMPACTR_BENCH_ARGS | ConvertFrom-Json
$copilotArgs = @()
foreach ($arg in $raw) { $copilotArgs += [string]$arg }
& $cmd @copilotArgs
`;
  writeFileSync(scriptPath, script, 'utf8');
  try {
    return spawnSync(windowsPowerShellBinary(), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      cwd,
      env: {
        ...process.env,
        COMPACTR_BENCH_COPILOT_BIN: copilotBin,
        COMPACTR_BENCH_ARGS: JSON.stringify(args),
      },
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    });
  } finally {
    rmSync(scriptPath, { force: true });
  }
}

function windowsPowerShellBinary() {
  const pwsh = spawnSync('pwsh.exe', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return pwsh.error ? 'powershell.exe' : 'pwsh.exe';
}

function parseCopilotJsonl(raw) {
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // Ignore non-JSON fragments.
    }
  }

  const assistant = [...events].reverse().find((event) => event.type === 'assistant.message');
  const result = [...events].reverse().find((event) => event.type === 'result');
  const content = assistant?.data?.content ?? raw;
  const transcript = analyzeTranscript(events);
  const tokenSummary = parseTokenSummary(raw);
  const creditSummary = parseCreditSummary(raw);
  const observedTotalTokens = transcript.transcriptTokensEstimate;
  const observedInputTokens = typeof assistant?.data?.outputTokens === 'number'
    ? Math.max(0, observedTotalTokens - assistant.data.outputTokens)
    : observedTotalTokens;
  return {
    content,
    parsed: parseResponseJson(content),
    usage: {
      ...(result?.usage ?? {}),
      ...(creditSummary ? { aiCredits: creditSummary.aiCredits } : {}),
    },
    outputTokens: tokenSummary?.outputTokens ?? assistant?.data?.outputTokens ?? null,
    inputTokens: tokenSummary?.inputTokens ?? assistant?.data?.inputTokens ?? assistant?.data?.usage?.inputTokens ?? result?.usage?.inputTokens ?? null,
    totalTokens: tokenSummary?.totalTokens ?? assistant?.data?.totalTokens ?? assistant?.data?.usage?.totalTokens ?? result?.usage?.totalTokens ?? null,
    cachedInputTokens: tokenSummary?.cachedInputTokens ?? null,
    observedInputTokens,
    observedTotalTokens,
    model: assistant?.data?.model ?? null,
    eventTypes: events.map((event) => event.type),
    transcript,
  };
}

function parseTokenSummary(raw) {
  const match = String(raw).match(/Tokens\s+↑\s*([0-9]+(?:\.[0-9]+)?)(k?)\s*(?:\(([0-9]+(?:\.[0-9]+)?)(k?)\s+cached\))?\s*•\s*↓\s*([0-9]+(?:\.[0-9]+)?)(k?)/i);
  if (!match) return null;
  const inputTokens = parseTokenAmount(match[1], match[2]);
  const cachedInputTokens = match[3] ? parseTokenAmount(match[3], match[4]) : null;
  const outputTokens = parseTokenAmount(match[5], match[6]);
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

function parseCreditSummary(raw) {
  const match = String(raw).match(/AI Credits\s+([0-9]+(?:\.[0-9]+)?)/i);
  if (!match) return null;
  const aiCredits = Number(match[1]);
  return Number.isFinite(aiCredits) ? { aiCredits } : null;
}

function parseTokenAmount(value, suffix) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return 0;
  return Math.round(amount * (String(suffix).toLowerCase() === 'k' ? 1000 : 1));
}

function analyzeTranscript(events) {
  const toolRequests = [];
  for (const event of events) {
    const requests = event?.data?.toolRequests;
    if (Array.isArray(requests)) {
      for (const request of requests) {
        const name = request.name ?? request.toolName ?? request.function?.name ?? 'unknown';
        toolRequests.push({
          name,
          arguments: request.arguments ?? request.input ?? request.function?.arguments ?? null,
        });
      }
    }
    if (event.type && String(event.type).startsWith('tool.')) {
      toolRequests.push({
        name: event.data?.name ?? event.data?.toolName ?? event.tool_start_name ?? event.type,
        arguments: event.data?.arguments ?? event.data?.input ?? null,
      });
    }
  }

  const actionToolRequests = toolRequests.filter((request) => isActionToolName(request.name));
  const evidenceText = JSON.stringify(actionToolRequests).toLowerCase();
  const compactrUsed = /compactr\.mjs|project-map\.json|compactr["'\s]+query|run compactr query/.test(evidenceText);
  const broadSearchMatches = evidenceText.match(/\b(rg|grep|git grep|glob|find|get-childitem|search)\b/g) ?? [];
  const fileReadMatches = evidenceText.match(/\b(read|view|get-content|cat)\b/g) ?? [];

  return {
    toolCallCount: actionToolRequests.length,
    toolRequests: actionToolRequests.slice(0, 40),
    compactrUsed,
    broadSearchCount: broadSearchMatches.length,
    fileReadSignalCount: fileReadMatches.length,
    transcriptTokensEstimate: estimateRelevantTranscriptTokens(events),
  };
}

function estimateRelevantTranscriptTokens(events) {
  const parts = [];
  for (const event of events) {
    const type = String(event?.type ?? '');
    if (!type || type.startsWith('session.')) continue;

    if (type === 'assistant.message') {
      addTextPart(parts, event.data?.content ?? event.assistant_content);
      continue;
    }
    if (type === 'user.message') {
      addTextPart(parts, event.data?.content ?? event.user_content);
      continue;
    }
    if (type.startsWith('tool.')) {
      addTextPart(parts, event.data?.name ?? event.tool_start_name);
      addTextPart(parts, event.data?.arguments ?? event.data?.input ?? event.tool_complete_result_content);
      addTextPart(parts, event.data?.output ?? event.data?.result ?? event.data?.content);
      continue;
    }

    const requests = event?.data?.toolRequests;
    if (Array.isArray(requests)) {
      addTextPart(parts, requests.map((request) => ({
        name: request.name ?? request.toolName ?? request.function?.name,
        arguments: request.arguments ?? request.input ?? request.function?.arguments,
      })));
    }
  }
  return estimateTokens(parts.join('\n'));
}

function addTextPart(parts, value) {
  if (value === null || value === undefined || value === '') return;
  parts.push(typeof value === 'string' ? value : JSON.stringify(value));
}

function isActionToolName(name) {
  const normalized = String(name ?? '').toLowerCase();
  if (!normalized || normalized === 'unknown') return false;
  if (normalized.startsWith('session.')) return false;
  if (normalized.startsWith('assistant.')) return false;
  if (normalized.startsWith('tool.execution')) return false;
  if (normalized === 'report_intent') return false;
  return true;
}

function parseResponseJson(text) {
  const candidates = [
    text.trim(),
    text.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1],
    ...extractJsonObjects(text).reverse(),
  ].filter(Boolean);

  for (const candidate of candidates) {
    for (const variant of [candidate, candidate.replace(/\r?\n\s*/g, '')]) {
      try {
        const parsed = JSON.parse(variant);
        return {
          paths: Array.isArray(parsed.paths) ? parsed.paths.map(normalizeRel).filter(Boolean) : [],
          answer: typeof parsed.answer === 'string' ? parsed.answer : '',
          confidence: typeof parsed.confidence === 'string' ? parsed.confidence : '',
          parseOk: true,
        };
      } catch {
        // Try next candidate.
      }
    }
  }
  return { paths: [], answer: '', confidence: 'low', parseOk: false };
}

function extractJsonObjects(text) {
  const objects = [];
  const source = String(text);
  for (let start = 0; start < source.length; start++) {
    if (source[start] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < source.length; index++) {
      const ch = source[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '{') depth++;
      if (ch === '}') depth--;
      if (depth === 0) {
        objects.push(source.slice(start, index + 1));
        start = index;
        break;
      }
    }
  }
  return objects;
}

async function scoreRun({ repoPath, task, discovery, parsed }) {
  const returned = unique(parsed.paths);
  const selected = returned.filter((filePath) => existsSync(path.join(repoPath, filePath)));
  const invalid = returned.filter((filePath) => !existsSync(path.join(repoPath, filePath)));
  const relevance = selected.map((candidate) => isRelevant(candidate, task));
  const firstHitIndex = relevance.findIndex(Boolean);
  const exactRelevant = relevantFiles(task);
  let readTokens = 0;
  for (const filePath of firstHitIndex === -1 ? selected : selected.slice(0, firstHitIndex + 1)) {
    readTokens += estimateTokens((await readFileLimited(path.join(repoPath, filePath))).text);
  }

  return {
    selected,
    invalid,
    hit: firstHitIndex !== -1,
    firstRelevantRank: firstHitIndex === -1 ? null : firstHitIndex + 1,
    precisionAtSelected: selected.length ? relevance.filter(Boolean).length / selected.length : 0,
    recallAtSelected: exactRelevant.size ? selected.filter((candidate) => exactRelevant.has(candidate)).length / exactRelevant.size : null,
    discoveryCandidateCount: discovery.paths.length,
    discoveryIncludedRelevant: discovery.paths.some((candidate) => isRelevant(candidate, task)),
    readTokens,
  };
}

async function readFileLimited(filePath) {
  const text = await readFile(filePath, 'utf8');
  return { text: text.length > MAX_FILE_CHARS ? text.slice(0, MAX_FILE_CHARS) : text };
}

function relevantFiles(task) {
  return new Set([...(task.relevant ?? []), ...(task.mustInclude ?? [])].map(normalizeRel));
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

function aggregate(results) {
  const groups = new Map();
  for (const result of results) {
    if (result.status === 'skipped') continue;
    const key = `${result.benchmarkMode ?? 'candidate'}\u0000${result.model}\u0000${result.mode}`;
    const group = groups.get(key) ?? [];
    group.push(result);
    groups.set(key, group);
  }
  return [...groups.entries()].map(([key, rows]) => {
    const [benchmarkMode, model, mode] = key.split('\u0000');
    return {
      benchmarkMode,
      model,
      mode,
      runs: rows.length,
      successRate: average(rows.map((row) => row.success ? 1 : 0)),
      hitRate: average(rows.map((row) => row.score.hit ? 1 : 0)),
      avgFirstRelevantRank: average(rows.map((row) => row.score.firstRelevantRank).filter((value) => value !== null)),
      avgPrecision: average(rows.map((row) => row.score.precisionAtSelected)),
      avgReadTokens: average(rows.map((row) => row.score.readTokens)),
      avgAiCredits: average(rows.map((row) => row.usage?.aiCredits).filter((value) => typeof value === 'number')),
      avgPremiumRequests: average(rows.map((row) => row.usage?.premiumRequests).filter((value) => typeof value === 'number')),
      avgDurationMs: average(rows.map((row) => row.usage?.sessionDurationMs).filter((value) => typeof value === 'number')),
      avgOutputTokens: average(rows.map((row) => row.reportedOutputTokens).filter((value) => typeof value === 'number')),
      avgInputTokens: average(rows.map((row) => row.inputTokens).filter((value) => typeof value === 'number')),
      avgTotalTokens: average(rows.map((row) => row.totalTokens).filter((value) => typeof value === 'number')),
      avgObservedInputTokens: average(rows.map((row) => row.observedInputTokens).filter((value) => typeof value === 'number')),
      avgObservedTotalTokens: average(rows.map((row) => row.observedTotalTokens).filter((value) => typeof value === 'number')),
      avgEstimatedInputTokens: average(rows.map((row) => row.estimatedInputTokens).filter((value) => typeof value === 'number')),
      avgEstimatedTotalTokens: average(rows.map((row) => row.estimatedTotalTokens).filter((value) => typeof value === 'number')),
      avgToolCalls: average(rows.map((row) => row.transcript?.toolCallCount).filter((value) => typeof value === 'number')),
      compactrUsedRate: average(rows.map((row) => row.transcript?.compactrUsed ? 1 : 0)),
    };
  });
}

function compareEfficiency(results) {
  const pairs = new Map();
  for (const result of results) {
    if (result.status === 'skipped') continue;
    const key = [
      result.benchmarkMode ?? 'candidate',
      result.sessionId,
      result.run,
      result.model,
      result.task.id ?? result.task.query,
    ].join('\u0000');
    const pair = pairs.get(key) ?? {};
    pair[result.mode] = result;
    pairs.set(key, pair);
  }

  const comparisons = [];
  for (const pair of pairs.values()) {
    if (!pair.compactr || !pair.baseline) continue;
    const compactrTokens = tokenCost(pair.compactr);
    const baselineTokens = tokenCost(pair.baseline);
    const compactrAiCredits = aiCreditCost(pair.compactr);
    const baselineAiCredits = aiCreditCost(pair.baseline);
    const delta = baselineTokens === null || compactrTokens === null
      ? null
      : (baselineTokens - compactrTokens) / baselineTokens;
    const costDelta = baselineAiCredits === null || compactrAiCredits === null
      ? null
      : (baselineAiCredits - compactrAiCredits) / baselineAiCredits;
    comparisons.push({
      sessionId: pair.compactr.sessionId,
      benchmarkMode: pair.compactr.benchmarkMode ?? 'candidate',
      run: pair.compactr.run,
      model: pair.compactr.model,
      taskId: pair.compactr.task.id ?? pair.compactr.task.query,
      task: pair.compactr.task.query,
      compactrTokens,
      baselineTokens,
      compactrAiCredits,
      baselineAiCredits,
      delta,
      winner: delta === null ? 'unknown' : delta > 0 ? 'compactr' : delta < 0 ? 'baseline' : 'tie',
      costDelta,
      costWinner: costDelta === null ? 'unknown' : costDelta > 0 ? 'compactr' : costDelta < 0 ? 'baseline' : 'tie',
      compactrHit: pair.compactr.score.hit,
      baselineHit: pair.baseline.score.hit,
    });
  }
  return comparisons;
}

function tokenCost(result) {
  if (typeof result.totalTokens === 'number') return result.totalTokens;
  if (typeof result.observedTotalTokens === 'number' && typeof result.estimatedTotalTokens === 'number') {
    return Math.max(result.observedTotalTokens, result.estimatedTotalTokens);
  }
  if (typeof result.observedTotalTokens === 'number') return result.observedTotalTokens;
  if (typeof result.estimatedTotalTokens === 'number') return result.estimatedTotalTokens;
  return null;
}

function aiCreditCost(result) {
  return typeof result.usage?.aiCredits === 'number' ? result.usage.aiCredits : null;
}

function average(values) {
  if (!values.length) return null;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function estimateTokens(text) {
  return Math.ceil(String(text).length / 4);
}

function normalizeRel(value) {
  return String(value).replaceAll('\\', '/').replace(/^\.\//, '');
}

function unique(items) {
  return [...new Set(items.filter(Boolean))];
}

function summarizeFailure({ skipped, exitCode, parsed, score, raw }) {
  if (skipped) return 'Skipped by --skip-copilot; no Copilot call was made.';
  if (exitCode !== 0) return `copilot exited with code ${exitCode ?? 'unknown'}. ${firstLine(raw)}`;
  if (!parsed.parseOk) return `Could not parse the Copilot response as strict JSON. ${firstLine(raw)}`;
  if (parsed.paths.length === 0) return 'Copilot returned a parseable response with no paths.';
  if (score.selected.length === 0 && score.invalid.length > 0) return `Copilot returned only paths that do not exist: ${score.invalid.join(', ')}`;
  if (!score.hit) return 'Copilot completed, but selected files did not match the golden relevant files.';
  return '';
}

function firstLine(value) {
  return String(value ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.slice(0, 240) ?? '';
}

function safeJsonForScript(value) {
  return JSON.stringify(value).replaceAll('</script', '<\\/script');
}

function readHistory(historyPath) {
  try {
    const parsed = JSON.parse(readFileSync(historyPath, 'utf8'));
    return Array.isArray(parsed.sessions) ? parsed.sessions : [];
  } catch {
    return [];
  }
}

async function writeHistory({ historyPath, latestPath, sessionOutput }) {
  const sessions = readHistory(historyPath).filter((session) => session.sessionId !== sessionOutput.sessionId);
  sessions.push(sessionOutput);
  const history = {
    generatedAt: new Date().toISOString(),
    benchmark: 'urlist-agent-history',
    sessions,
    results: sessions.flatMap((session) => session.results.map((result) => ({
      ...normalizeResult(result),
      sessionId: session.sessionId,
      generatedAt: session.generatedAt,
      repository: session.repository,
    }))),
  };
  history.aggregates = aggregate(history.results);
  history.efficiency = summarizeEfficiency(compareEfficiency(history.results));
  history.comparisons = compareEfficiency(history.results);
  await writeFile(historyPath, `${JSON.stringify(history, null, 2)}\n`, 'utf8');
  await writeFile(latestPath, `${JSON.stringify(sessionOutput, null, 2)}\n`, 'utf8');
  return history;
}

function normalizeResult(result) {
  const normalized = { ...result };
  if (!normalized.benchmarkMode) normalized.benchmarkMode = 'candidate';
  normalized.transcript = normalizeTranscript(normalized.transcript);
  const creditSummary = parseCreditSummary(`${normalized.rawResponseTail ?? ''}\n${normalized.rawResponsePreview ?? ''}`);
  if (creditSummary && typeof normalized.usage?.aiCredits !== 'number') {
    normalized.usage = { ...(normalized.usage ?? {}), aiCredits: creditSummary.aiCredits };
  }
  if (typeof normalized.observedTotalTokens !== 'number' && typeof normalized.transcript?.transcriptTokensEstimate === 'number') {
    normalized.observedTotalTokens = normalized.transcript.transcriptTokensEstimate;
  }
  if (typeof normalized.observedInputTokens !== 'number' && typeof normalized.observedTotalTokens === 'number') {
    normalized.observedInputTokens = Math.max(0, normalized.observedTotalTokens - (normalized.reportedOutputTokens ?? 0));
  }
  if (typeof normalized.estimatedInputTokens !== 'number' && typeof normalized.promptEstimateTokens === 'number') {
    normalized.estimatedInputTokens = normalized.promptEstimateTokens + (normalized.score?.readTokens ?? 0);
  }
  if (typeof normalized.estimatedInputTokens !== 'number' && typeof normalized.promptTokens === 'number') {
    normalized.estimatedInputTokens = normalized.promptTokens + (normalized.score?.readTokens ?? 0);
  }
  if (typeof normalized.estimatedTotalTokens !== 'number' && typeof normalized.estimatedInputTokens === 'number') {
    normalized.estimatedTotalTokens = normalized.estimatedInputTokens + (normalized.reportedOutputTokens ?? 0);
  }
  return normalized;
}

function normalizeTranscript(transcript) {
  if (!transcript) return transcript;
  const toolRequests = Array.isArray(transcript.toolRequests)
    ? transcript.toolRequests.filter((request) => isActionToolName(request.name))
    : [];
  const evidenceText = JSON.stringify(toolRequests).toLowerCase();
  return {
    ...transcript,
    toolCallCount: toolRequests.length,
    toolRequests,
    compactrUsed: /compactr\.mjs|project-map\.json|compactr["'\s]+query|run compactr query/.test(evidenceText),
  };
}

function summarizeEfficiency(comparisons) {
  const known = comparisons.filter((item) => typeof (item.costDelta ?? item.delta) === 'number');
  if (known.length === 0) {
    return {
      winner: 'unknown',
      medianDelta: null,
      compactrWins: 0,
      baselineWins: 0,
      ties: 0,
      summary: 'No comparable token totals were available.',
    };
  }
  const values = known.map((item) => item.costDelta ?? item.delta);
  const winnerFor = (item) => item.costWinner && item.costWinner !== 'unknown' ? item.costWinner : item.winner;
  const medianDelta = median(values);
  const compactrWins = known.filter((item) => winnerFor(item) === 'compactr').length;
  const baselineWins = known.filter((item) => winnerFor(item) === 'baseline').length;
  const ties = known.filter((item) => winnerFor(item) === 'tie').length;
  const winner = medianDelta > 0 ? 'compactr' : medianDelta < 0 ? 'baseline' : 'tie';
  const pct = Math.round(Math.abs(medianDelta) * 100);
  return {
    winner,
    medianDelta,
    compactrWins,
    baselineWins,
    ties,
    summary: winner === 'tie'
      ? 'Compactr and baseline are tied on median AI credit cost.'
      : `${winner === 'compactr' ? 'Compactr' : 'Baseline'} is ${pct}% more efficient on median AI credit cost.`,
  };
}

async function writeDashboard({ output, dashboardPath }) {
  const data = safeJsonForScript(output);
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Compactr Agent Benchmark</title>
  <script>
    (() => {
      const param = new URLSearchParams(window.location.search).get("clawpilotTheme");
      const theme =
        param || (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
      document.documentElement.setAttribute("data-theme", theme);
    })();
  </script>
  <style>
    :root {
      color-scheme: light;
      --cp-bg: #f7f4ef;
      --cp-bg-elevated: #fcfbf8;
      --cp-surface: #ffffff;
      --cp-surface-soft: #f5f5f5;
      --cp-border: #dedede;
      --cp-border-strong: #919191;
      --cp-text: #242424;
      --cp-text-muted: #5c5c5c;
      --cp-text-soft: #6f6f6f;
      --cp-accent: #b11f4b;
      --cp-accent-hover: #9a1a41;
      --cp-accent-soft: rgba(177, 31, 75, 0.08);
      --cp-accent-fg: #ffffff;
      --cp-success: #16a34a;
      --cp-danger: #dc2626;
      --cp-warning: #f59e0b;
      --cp-link: #0078d4;
      --cp-shadow: 0 18px 48px rgba(0, 0, 0, 0.12);
      --cp-overlay: rgba(255, 255, 255, 0.8);
      --cp-panel: rgba(255, 255, 255, 0.86);
      --cp-panel-strong: rgba(255, 255, 255, 0.96);
      --cp-sheen: rgba(255, 255, 255, 0.55);
      --cp-highlight: rgba(177, 31, 75, 0.12);
    }
    html[data-theme="dark"] {
      color-scheme: dark;
      --cp-bg: #3d3b3a;
      --cp-bg-elevated: #343231;
      --cp-surface: #292929;
      --cp-surface-soft: #2e2e2e;
      --cp-border: #474747;
      --cp-border-strong: #5f5f5f;
      --cp-text: #dedede;
      --cp-text-muted: #919191;
      --cp-text-soft: #b0b0b0;
      --cp-accent: #fd8ea1;
      --cp-accent-hover: #fb7b91;
      --cp-accent-soft: rgba(253, 142, 161, 0.14);
      --cp-accent-fg: #1a1a1a;
      --cp-success: #4ade80;
      --cp-danger: #f87171;
      --cp-warning: #fbbf24;
      --cp-link: #4da6ff;
      --cp-shadow: 0 18px 48px rgba(0, 0, 0, 0.32);
      --cp-overlay: rgba(41, 41, 41, 0.88);
      --cp-panel: rgba(41, 41, 41, 0.72);
      --cp-panel-strong: rgba(41, 41, 41, 0.96);
      --cp-sheen: rgba(255, 255, 255, 0.04);
      --cp-highlight: rgba(253, 142, 161, 0.12);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background:
        radial-gradient(circle at top right, color-mix(in srgb, var(--cp-accent) 18%, transparent) 0, transparent 34rem),
        linear-gradient(to bottom right, var(--cp-bg-elevated), var(--cp-bg));
      color: var(--cp-text);
      font-family: "Segoe UI", Aptos, Calibri, -apple-system, BlinkMacSystemFont, sans-serif;
    }
    main { max-width: 1320px; margin: 0 auto; padding: 40px 24px 56px; }
    header { display: flex; justify-content: space-between; gap: 24px; align-items: flex-start; margin-bottom: 28px; }
    h1 { margin: 0 0 8px; font-size: clamp(2.5rem, 6vw, 5.5rem); line-height: .9; letter-spacing: -0.06em; }
    h2 { margin: 0 0 14px; font-size: 20px; letter-spacing: -0.02em; }
    p { margin: 0; color: var(--cp-text-muted); }
    code, pre { font-family: Consolas, "Courier New", Courier, monospace; }
    .kicker { font-family: Consolas, "Courier New", Courier, monospace; text-transform: uppercase; letter-spacing: .08em; color: var(--cp-accent); font-size: 12px; margin-bottom: 10px; }
    .badge { display: inline-flex; align-items: center; border: 1px solid var(--cp-border); border-radius: 9999px; padding: 7px 12px; color: var(--cp-text-muted); background: var(--cp-panel-strong); font-size: 13px; font-family: Consolas, "Courier New", Courier, monospace; }
    .grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
    .card { background: var(--cp-panel-strong); border: 1px solid var(--cp-border); border-radius: 16px; box-shadow: 0 1px 3px color-mix(in srgb, var(--cp-text) 4%, transparent), 0 4px 16px color-mix(in srgb, var(--cp-text) 6%, transparent); padding: 18px; }
    .metric { font-size: 30px; font-weight: 750; margin-top: 6px; letter-spacing: -0.04em; }
    .muted { color: var(--cp-text-muted); font-size: 13px; }
    .table-wrap { overflow-x: auto; border: 1px solid var(--cp-border); border-radius: 12px; }
    table { width: 100%; border-collapse: collapse; min-width: 960px; }
    th, td { border-bottom: 1px solid var(--cp-border); padding: 10px 10px; text-align: left; vertical-align: top; }
    th { color: var(--cp-text-muted); background: var(--cp-surface-soft); font-size: 11px; text-transform: uppercase; letter-spacing: .07em; font-family: Consolas, "Courier New", Courier, monospace; }
    tr:last-child td { border-bottom: 0; }
    .pill { border-radius: 9999px; padding: 3px 9px; background: var(--cp-accent-soft); color: var(--cp-accent); font-size: 12px; font-weight: 650; }
    .pill.base { background: var(--cp-surface-soft); color: var(--cp-text-muted); }
    .ok { color: var(--cp-success); }
    .bad { color: var(--cp-danger); }
    .warn { color: var(--cp-warning); }
    .section { margin-top: 16px; }
    .bar { height: 8px; border-radius: 0.625rem; background: var(--cp-surface-soft); overflow: hidden; border: 1px solid var(--cp-border); }
    .bar span { display: block; height: 100%; background: var(--cp-accent); }
    details { margin-top: 8px; }
    summary { cursor: pointer; color: var(--cp-link); font-size: 13px; }
    pre { margin: 8px 0 0; padding: 12px; border-radius: 10px; background: var(--cp-surface-soft); border: 1px solid var(--cp-border); overflow: auto; max-width: 720px; max-height: 340px; white-space: pre-wrap; font-size: 12px; }
    .nowrap { white-space: nowrap; }
    .mono { font-family: Consolas, "Courier New", Courier, monospace; }
    @media (max-width: 1100px) { .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } header { flex-direction: column; } }
    @media (max-width: 560px) { .grid { grid-template-columns: 1fr; } main { padding: 20px 12px; } }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <div class="kicker">$ copilot -p benchmark</div>
        <h1>Compactr Agent Benchmark</h1>
        <p>Single rolling dashboard for real Copilot runs on burkeholland/urlist. No invented numbers: missing usage means the CLI did not report it.</p>
      </div>
      <span class="badge" id="generated"></span>
    </header>
    <section class="grid" id="metrics"></section>
    <section class="card section">
      <h2>Model comparison</h2>
      <div id="aggregate"></div>
    </section>
    <section class="card section">
      <h2>Efficiency comparison</h2>
      <div id="comparison"></div>
    </section>
    <section class="card section">
      <h2>Run details</h2>
      <div id="details"></div>
    </section>
  </main>
  <script>
    const data = ${data};
    const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
    const fmtPct = value => value === null || value === undefined ? 'n/a' : Math.round(value * 100) + '%';
    const fmtNum = value => value === null || value === undefined || Number.isNaN(value) ? 'n/a' : Number(value).toFixed(2).replace(/\\.00$/, '');
    const fmtInt = value => value === null || value === undefined || Number.isNaN(value) ? 'not reported' : String(Math.round(value));
    const fmtMode = mode => '<span class="pill ' + (mode === 'baseline' ? 'base' : '') + '">' + esc(mode) + '</span>';
    const rows = data.results || [];
    document.getElementById('generated').textContent = new Date(data.generatedAt).toLocaleString();
    const completed = rows.filter(r => r.status !== 'skipped');
    const totalRuns = completed.length;
    const hitRate = totalRuns ? completed.filter(r => r.score.hit).length / totalRuns : null;
    const successRate = totalRuns ? completed.filter(r => r.success).length / totalRuns : null;
    const compactrRows = data.aggregates.filter(r => r.mode === 'compactr');
    const baselineRows = data.aggregates.filter(r => r.mode === 'baseline');
    const avg = rows => rows.length ? rows.reduce((t, r) => t + (r.hitRate ?? 0), 0) / rows.length : null;
    const efficiency = data.efficiency || {};
    document.getElementById('metrics').innerHTML = [
      ['Sessions', data.sessions ? data.sessions.length : 1, 'Benchmark invocations captured in this dashboard'],
      ['Runs', totalRuns, 'Copilot sessions, excluding explicit skips'],
      ['Overall hit rate', fmtPct(hitRate), 'Selected at least one relevant file'],
      ['Success rate', fmtPct(successRate), 'Copilot exited cleanly and returned parseable JSON'],
      ['Efficiency', efficiency.summary || 'No comparable compactr/baseline pairs yet.', 'Based on actual totals when reported, otherwise the larger of observed transcript tokens and prompt/read estimate']
    ].map(([label, value, note]) => '<div class="card"><div class="muted">' + label + '</div><div class="metric">' + value + '</div><div class="muted">' + note + '</div></div>').join('');
    document.getElementById('aggregate').innerHTML = '<div class="table-wrap"><table><thead><tr><th>Benchmark</th><th>Model</th><th>Mode</th><th>Runs</th><th>Success</th><th>Hit</th><th>Avg rank</th><th>Precision</th><th>AI credits</th><th>Input tokens</th><th>Output tokens</th><th>Total tokens</th><th>Tool calls</th><th>Compactr used</th><th>Premium</th><th>Duration</th></tr></thead><tbody>' +
      data.aggregates.map(row => '<tr><td><code>' + esc(row.benchmarkMode || 'candidate') + '</code></td><td><code>' + esc(row.model) + '</code></td><td>' + fmtMode(row.mode) + '</td><td>' + row.runs + '</td><td>' + fmtPct(row.successRate) + '</td><td><div class="bar"><span style="width:' + Math.max(0, Math.min(100, (row.hitRate ?? 0) * 100)) + '%"></span></div><div class="muted">' + fmtPct(row.hitRate) + '</div></td><td>' + fmtNum(row.avgFirstRelevantRank) + '</td><td>' + fmtPct(row.avgPrecision) + '</td><td>' + fmtNum(row.avgAiCredits) + '</td><td>' + fmtInt(row.avgInputTokens ?? row.avgObservedInputTokens ?? row.avgEstimatedInputTokens) + (row.avgInputTokens == null ? '<div class="muted">' + (row.avgObservedInputTokens == null ? 'estimated' : 'observed') + '</div>' : '') + '</td><td>' + fmtInt(row.avgOutputTokens) + '</td><td>' + fmtInt(row.avgTotalTokens ?? row.avgObservedTotalTokens ?? row.avgEstimatedTotalTokens) + (row.avgTotalTokens == null ? '<div class="muted">' + (row.avgObservedTotalTokens == null ? 'estimated' : 'observed') + '</div>' : '') + '</td><td>' + fmtNum(row.avgToolCalls) + '</td><td>' + fmtPct(row.compactrUsedRate) + '</td><td>' + fmtNum(row.avgPremiumRequests) + '</td><td>' + fmtNum((row.avgDurationMs ?? 0) / 1000) + 's</td></tr>').join('') +
      '</tbody></table></div>';
    document.getElementById('comparison').innerHTML = '<div class="table-wrap"><table><thead><tr><th>Benchmark</th><th>Task</th><th>Model</th><th>Compactr credits</th><th>Baseline credits</th><th>Cost winner</th><th>Cost delta</th><th>Compactr tokens</th><th>Baseline tokens</th><th>Token winner</th><th>Token delta</th><th>Hit quality</th></tr></thead><tbody>' +
      (data.comparisons || []).slice().reverse().map(row => '<tr><td><code>' + esc(row.benchmarkMode || 'candidate') + '</code></td><td>' + esc(row.task) + '</td><td><code>' + esc(row.model) + '</code></td><td>' + fmtNum(row.compactrAiCredits) + '</td><td>' + fmtNum(row.baselineAiCredits) + '</td><td>' + fmtMode(row.costWinner || 'unknown') + '</td><td>' + (row.costDelta == null ? 'n/a' : (row.costDelta > 0 ? 'Compactr ' : row.costDelta < 0 ? 'Baseline ' : 'Tie ') + fmtPct(Math.abs(row.costDelta))) + '</td><td>' + fmtInt(row.compactrTokens) + '</td><td>' + fmtInt(row.baselineTokens) + '</td><td>' + fmtMode(row.winner) + '</td><td>' + (row.delta == null ? 'n/a' : (row.delta > 0 ? 'Compactr ' : row.delta < 0 ? 'Baseline ' : 'Tie ') + fmtPct(Math.abs(row.delta))) + '</td><td><span class="' + (row.compactrHit ? 'ok' : 'bad') + '">compactr ' + (row.compactrHit ? 'hit' : 'miss') + '</span><br><span class="' + (row.baselineHit ? 'ok' : 'bad') + '">baseline ' + (row.baselineHit ? 'hit' : 'miss') + '</span></td></tr>').join('') +
      '</tbody></table></div>';
    document.getElementById('details').innerHTML = '<div class="table-wrap"><table><thead><tr><th>Run</th><th>Task</th><th>Model</th><th>Mode</th><th>Status</th><th>Selected files</th><th>Usage</th><th>Drill-in</th></tr></thead><tbody>' +
      rows.slice().reverse().map((row, index) => {
        const statusClass = row.score.hit ? 'ok' : row.status === 'skipped' ? 'warn' : row.success ? 'warn' : 'bad';
        const status = row.status === 'skipped' ? 'skipped' : row.score.hit ? 'hit@' + row.score.firstRelevantRank : row.success ? 'miss' : 'failed';
        const detail = {
          sessionId: row.sessionId,
          benchmarkMode: row.benchmarkMode,
          startedAt: row.startedAt,
          exitCode: row.exitCode,
          status: row.status,
          failureReason: row.failureReason,
          answer: row.answer,
          confidence: row.confidence,
          selected: row.score.selected,
          invalid: row.score.invalid,
          goldenRelevant: row.task.relevant,
          acceptableDirs: row.task.acceptableDirs,
          discovery: row.discovery,
          usage: row.usage,
          promptTokens: row.promptTokens,
          inputTokens: row.inputTokens,
          cachedInputTokens: row.cachedInputTokens,
          observedInputTokens: row.observedInputTokens,
          estimatedInputTokens: row.estimatedInputTokens,
          reportedOutputTokens: row.reportedOutputTokens,
          totalTokens: row.totalTokens,
          observedTotalTokens: row.observedTotalTokens,
          estimatedTotalTokens: row.estimatedTotalTokens,
          transcript: row.transcript,
          rawResponsePreview: row.rawResponsePreview,
          rawResponseTail: row.rawResponseTail
        };
        return '<tr><td><code>' + esc(row.sessionId || row.run) + '</code><div class="muted">' + esc(row.benchmarkMode || 'candidate') + '</div></td><td>' + esc(row.task.query) + '</td><td><code>' + esc(row.model) + '</code></td><td>' + fmtMode(row.mode) + '</td><td class="' + statusClass + '">' + status + (row.failureReason ? '<div class="muted">' + esc(row.failureReason) + '</div>' : '') + '<div class="muted">tools: ' + fmtInt(row.transcript && row.transcript.toolCallCount) + ' · compactr: ' + ((row.transcript && row.transcript.compactrUsed) ? 'yes' : 'no') + '</div></td><td>' + (row.score.selected.map(p => '<code>' + esc(p) + '</code>').join('<br>') || '<span class="muted">none</span>') + '</td><td><span class="muted">credits:</span> ' + fmtNum(row.usage && row.usage.aiCredits) + '<br><span class="muted">input:</span> ' + fmtInt(row.inputTokens ?? row.observedInputTokens ?? row.estimatedInputTokens) + (row.inputTokens == null ? ' <span class="muted">(' + (row.observedInputTokens == null ? 'est.' : 'observed') + ')</span>' : '') + (row.cachedInputTokens == null ? '' : '<br><span class="muted">cached:</span> ' + fmtInt(row.cachedInputTokens)) + '<br><span class="muted">output:</span> ' + fmtInt(row.reportedOutputTokens) + '<br><span class="muted">total:</span> ' + fmtInt(row.totalTokens ?? row.observedTotalTokens ?? row.estimatedTotalTokens) + (row.totalTokens == null ? ' <span class="muted">(' + (row.observedTotalTokens == null ? 'est.' : 'observed') + ')</span>' : '') + '<br><span class="muted">premium:</span> ' + fmtNum(row.usage && row.usage.premiumRequests) + '<br><span class="muted">duration:</span> ' + fmtNum(((row.usage && row.usage.sessionDurationMs) || 0) / 1000) + 's</td><td><details><summary>open</summary><pre>' + esc(JSON.stringify(detail, null, 2)) + '</pre></details></td></tr>';
      }).join('') +
      '</tbody></table></div>';
  </script>
</body>
</html>`;
  await writeFile(dashboardPath, html, 'utf8');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const clone = ensureClone(args);
  if (clone.pushUrl !== 'DISABLED_BY_COMPACTR_BENCHMARK') {
    throw new Error(`Refusing to run: push URL is not disabled (${clone.pushUrl}).`);
  }

  const hook = await verifyHook({ repoPath: clone.path, compactrScript: path.resolve(args.compactrScript) });
  const allTasks = JSON.parse(readFileSync(path.resolve(args.golden), 'utf8'));
  const selectedTasks = args.taskIds?.length
    ? allTasks.filter((task) => args.taskIds.includes(task.id))
    : allTasks;
  const tasks = selectedTasks.slice(0, args.maxTasks);
  if (tasks.length === 0) {
    throw new Error(`No benchmark tasks matched ${args.taskIds?.join(',') ?? 'the requested selection'}.`);
  }
  const results = [];
  const sessionId = new Date().toISOString().replace(/[:.]/g, '-');

  for (const runIndex of Array.from({ length: args.runs }, (_, index) => index + 1)) {
    for (const task of tasks) {
      const discovery = args.benchmarkMode === 'candidate'
        ? await buildDiscovery({
          repoPath: clone.path,
          compactrScript: path.resolve(args.compactrScript),
          task,
        })
        : {
          compactr: { raw: '', paths: [] },
          baseline: { raw: '', paths: [] },
        };

      for (const model of args.models) {
        for (const mode of args.modes) {
          const prompt = args.benchmarkMode === 'candidate'
            ? await buildPrompt({ task, mode, discovery: discovery[mode] })
            : await buildColdStartPrompt({
              task,
              mode,
              compactrScript: path.resolve(args.compactrScript),
            });
          const startedAt = new Date().toISOString();
          let parsed = { paths: [], answer: '', confidence: 'low' };
          let usage = null;
          let success = false;
          let raw = '';
          let status = null;
          let outputModel = null;
          let reportedOutputTokens = null;
          let reportedInputTokens = null;
          let reportedTotalTokens = null;
          let cachedInputTokens = null;
          let observedInputTokens = null;
          let observedTotalTokens = null;
          let transcript = null;
          let runStatus = args.skipCopilot ? 'skipped' : 'pending';
          const promptTokens = estimateTokens(prompt);

          if (!args.skipCopilot) {
            await prepareRunRepo({
              repoPath: clone.path,
              compactrScript: path.resolve(args.compactrScript),
              mode,
              benchmarkMode: args.benchmarkMode,
            });
            const copilot = runCopilot({
              copilotBin: args.copilotBin,
              repoPath: clone.path,
              model,
              prompt,
              timeoutMs: args.timeoutMs,
            });
            raw = `${copilot.stdout ?? ''}${copilot.stderr ? `\n${copilot.stderr}` : ''}`.trim();
            status = copilot.status;
            const decoded = parseCopilotJsonl(raw);
            parsed = decoded.parsed;
            usage = decoded.usage;
            outputModel = decoded.model;
            reportedOutputTokens = decoded.outputTokens;
            reportedInputTokens = decoded.inputTokens;
            reportedTotalTokens = decoded.totalTokens;
            cachedInputTokens = decoded.cachedInputTokens;
            observedInputTokens = decoded.observedInputTokens;
            observedTotalTokens = decoded.observedTotalTokens;
            transcript = decoded.transcript;
            success = copilot.status === 0 && parsed.parseOk;
            runStatus = success ? 'completed' : 'failed';
          }
          resetRepoState(clone.path);

          const score = await scoreRun({
            repoPath: clone.path,
            task,
            discovery: discovery[mode],
            parsed,
          });
          const estimatedInputTokens = promptTokens + score.readTokens;
          const failureReason = summarizeFailure({
            skipped: args.skipCopilot,
            exitCode: status,
            parsed,
            score,
            raw,
          });

          results.push({
            id: `${sessionId}-${results.length + 1}`,
            run: runIndex,
            sessionId,
            benchmarkMode: args.benchmarkMode,
            startedAt,
            model,
            outputModel,
            mode,
            task,
            status: runStatus,
            success,
            exitCode: status,
            usage,
            inputTokens: reportedInputTokens,
            totalTokens: reportedTotalTokens,
            cachedInputTokens,
            observedInputTokens,
            observedTotalTokens,
            reportedOutputTokens,
            promptTokens,
            estimatedInputTokens,
            estimatedTotalTokens: estimatedInputTokens + (reportedOutputTokens ?? 0),
            answer: parsed.answer,
            confidence: parsed.confidence,
            failureReason,
            score,
            discovery: {
              candidateCount: discovery[mode].paths.length,
              includedRelevant: score.discoveryIncludedRelevant,
              candidates: discovery[mode].paths.slice(0, 20),
            },
            transcript: transcript ?? {
              toolCallCount: 0,
              toolRequests: [],
              compactrUsed: false,
              broadSearchCount: 0,
              fileReadSignalCount: 0,
              transcriptTokensEstimate: 0,
            },
          rawResponsePreview: raw.slice(0, 4000),
          rawResponseTail: raw.slice(-4000),
        });
        }
      }
    }
  }

  mkdirSync(path.resolve(args.outDir), { recursive: true });
  const generatedAt = new Date().toISOString();
  const sessionOutput = {
    sessionId,
    generatedAt,
    benchmark: 'urlist-agent',
    repository: {
      url: args.repoUrl,
      path: clone.path,
      commit: clone.commit,
      pushUrl: clone.pushUrl,
    },
    hook,
    benchmarkMode: args.benchmarkMode,
    models: args.models,
    modes: args.modes,
    runs: args.runs,
    tasks,
    aggregates: aggregate(results),
    efficiency: summarizeEfficiency(compareEfficiency(results)),
    comparisons: compareEfficiency(results),
    results,
  };

  const outDir = path.resolve(args.outDir);
  const latestPath = path.join(outDir, LATEST_FILE);
  const historyPath = path.join(outDir, HISTORY_FILE);
  const dashboardPath = path.join(outDir, DASHBOARD_FILE);
  const history = await writeHistory({ historyPath, latestPath, sessionOutput });
  await writeDashboard({ output: history, dashboardPath });

  if (args.json) {
    console.log(JSON.stringify({ latestPath, historyPath, dashboardPath, aggregates: history.aggregates }, null, 2));
  } else {
    console.log('\nCompactr urlist agent benchmark');
    console.log(`Repository : ${clone.path}`);
    console.log(`Commit     : ${clone.commit}`);
    console.log(`Push URL   : ${clone.pushUrl}`);
    console.log(`Map files  : ${hook.fileCount}`);
    console.log(`Latest     : ${latestPath}`);
    console.log(`History    : ${historyPath}`);
    console.log(`Dashboard  : ${dashboardPath}`);
    for (const row of history.aggregates) {
      console.log(`${row.model} ${row.mode}: hit=${row.hitRate === null ? 'n/a' : Math.round(row.hitRate * 100) + '%'} success=${row.successRate === null ? 'n/a' : Math.round(row.successRate * 100) + '%'}`);
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
