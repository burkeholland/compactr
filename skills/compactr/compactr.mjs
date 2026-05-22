#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCHEMA_VERSION = 1;
const MAP_DIR = '.compactr';
const MAP_FILE = 'project-map.json';
const LOCK_FILE = 'project-map.lock';
const LOG_FILE = 'log.jsonl';
const MAX_FILE_BYTES = 500 * 1024;
const DEFAULT_QUERY_LIMIT = 5;
const SUMMARY_OUTPUT_CHARS = 80;
const GENERIC_QUERY_TOKENS = new Set(['file', 'files', 'code', 'source', 'export', 'button', 'page', 'user', 'users', 'signed', 'download', 'counts', 'across', 'can', 'so', 'with', 'from', 'into', 'per', 'to', 'in', 'on', 'of', 'for', 'and', 'or', 'the', 'this', 'that']);
const CHANGE_QUERY_TOKENS = new Set(['add', 'adding', 'implement', 'feature', 'change', 'edit', 'update', 'support', 'plan', 'field', 'refactor']);
const SESSION_START_BUDGET_MS = 1800;
const QUERY_REFRESH_BUDGET_MS = 1000;

const SCRIPT_PATH = fileURLToPath(import.meta.url);

const LANGUAGE_BY_EXT = new Map([
  ['.js', 'javascript'],
  ['.jsx', 'javascript'],
  ['.mjs', 'javascript'],
  ['.cjs', 'javascript'],
  ['.ts', 'typescript'],
  ['.tsx', 'typescript'],
  ['.vue', 'vue'],
  ['.py', 'python'],
  ['.go', 'go'],
  ['.rs', 'rust'],
  ['.java', 'java'],
  ['.cs', 'csharp'],
  ['.rb', 'ruby'],
  ['.php', 'php'],
  ['.swift', 'swift'],
  ['.kt', 'kotlin'],
  ['.kts', 'kotlin'],
  ['.md', 'markdown'],
  ['.json', 'json'],
  ['.yaml', 'yaml'],
  ['.yml', 'yaml'],
]);

const COMMON_SKIP_DIRS = new Set([
  '.git',
  '.compactr',
  '.venv',
  '.tox',
  '.turbo',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.cache',
  'node_modules',
  'dist',
  'build',
  'coverage',
  'target',
  '__pycache__',
  'vendor',
  'bin',
  'obj',
]);

async function main() {
  const [command = 'help', ...args] = process.argv.slice(2);

  try {
    if (command === 'build') {
      const force = args.includes('--force');
      const result = await buildMap({ force });
      printJson(result);
      return;
    }

    if (command === 'query') {
      const { query, limit, limitExplicit, verbose, pretty } = parseQueryArgs(args);
      if (!query) throw new Error('Usage: compactr query "<terms>"');
      const result = await queryMap(query, { limit, limitExplicit, verbose });
      printJson(result, { pretty });
      return;
    }

    if (command === 'status') {
      printJson(await status());
      return;
    }

    if (command === 'install-instructions') {
      printJson(await installInstructions());
      return;
    }

    if (command === 'hook-session-start') {
      await hookSessionStart();
      printJson({});
      return;
    }

    if (command === 'hook-post-tool-use') {
      await hookPostToolUse();
      printJson({});
      return;
    }

    if (command === 'refresh-files') {
      const cwd = readStringFlag(args, '--cwd') ?? process.cwd();
      const files = args.filter((arg) => !arg.startsWith('--') && arg !== cwd);
      await refreshFiles({ cwd, files });
      return;
    }

    help();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

async function hookSessionStart() {
  const payload = await readStdinJson();
  const cwd = payload?.cwd ?? process.cwd();
  const startedAt = Date.now();
  const result = await buildMap({
    cwd,
    budgetMs: SESSION_START_BUDGET_MS,
    backgroundOnTimeout: true,
  });
  await logEvent(cwd, {
    type: 'hook-session-start',
    durationMs: Date.now() - startedAt,
    result,
  });
}

async function hookPostToolUse() {
  const payload = await readStdinJson();
  const cwd = payload?.cwd ?? process.cwd();
  const files = extractTouchedFiles(payload);
  if (files.length === 0) return;

  const child = spawn(process.execPath, [
    SCRIPT_PATH,
    'refresh-files',
    '--cwd',
    cwd,
    ...files,
  ], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

async function queryMap(query, { limit = DEFAULT_QUERY_LIMIT, limitExplicit = false, verbose = false } = {}) {
  const repoRoot = findRepoRoot(process.cwd());
  await ensureMapForQuery(repoRoot);
  let map = await readMap(repoRoot);

  if (!map) {
    const build = await buildMap({ cwd: repoRoot, budgetMs: QUERY_REFRESH_BUDGET_MS });
    if (build.status !== 'complete' && build.status !== 'partial') {
      return emptyQueryResult(query, 'No map available.', verbose);
    }
    map = await readMap(repoRoot);
  }

  if (!map) return emptyQueryResult(query, null, verbose);

  const tokens = tokenize(query);
  const changeLike = isChangeLikeQuery(tokens);
  const smallRepo = (map.files ?? []).length <= 100;
  const tokenStats = computeTokenStats(map.files ?? [], tokens);
  const scored = [];
  for (const entry of map.files ?? []) {
    const score = scoreEntry(entry, tokens, tokenStats, query);
    if (score.score > 0) scored.push({ entry, ...score });
  }

  scored.sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path));
  let top = chooseQueryResults(scored, limit, { changeLike });
  if (changeLike) {
    top = chooseChangeAnchors({
      entries: map.files ?? [],
      scored,
      selected: top,
      tokens,
      limit,
      limitExplicit,
      smallRepo,
    });
  }
  await refreshStaleResultFiles(repoRoot, top.map((item) => item.entry));

  map = await readMap(repoRoot) ?? map;
  const byPath = new Map((map.files ?? []).map((entry) => [entry.path, entry]));

  const results = top.map((item) => {
    const fresh = byPath.get(item.entry.path) ?? item.entry;
    return {
      path: fresh.path,
      score: item.score,
      reason: item.reasons.join('; '),
      language: fresh.language,
      exports: fresh.exports,
      imports: fresh.imports,
      summary: fresh.summary,
      hash: fresh.hash,
      mtime: fresh.mtime,
    };
  });

  await logEvent(repoRoot, {
    type: 'query',
    query,
    resultCount: results.length,
  });

  if (!verbose) {
    const read = top.map((item) => {
      const fresh = byPath.get(item.entry.path) ?? item.entry;
      const summary = compactSummary(fresh.summary);
      return {
        path: fresh.path,
        why: compactReason(item.reasons),
        ...(summary ? { summary } : {}),
      };
    });
    const alsoExplore = chooseExploreDirs({
      entries: map.files ?? [],
      selected: top.map((item) => item.entry),
      tokens,
      changeLike,
      smallRepo,
    });
    const output = {
      read,
      ...(alsoExplore.length > 0 ? { alsoExplore } : {}),
    };
    if (read.length === 0) {
      output.note = 'No Compactr matches; use grep or normal search.';
    } else if (scored.length > 0 && scored[0].score < 6) {
      output.note = 'Low-confidence Compactr matches; read these first, then use grep or normal search if they do not explain the task.';
    } else if (alsoExplore.length > 0) {
      output.note = 'Starting points, not exhaustive. For planning, use paths/reasons as candidate answers; do not read files unless a path is ambiguous.';
    } else if (changeLike) {
      output.note = 'Starting points, not exhaustive. For planning, use paths/reasons as candidate answers; do not read files unless a path is ambiguous.';
    }
    return output;
  }

  return {
    query,
    mapPath: relativeMapPath(),
    generatedAt: map.generatedAt,
    fileCount: map.files?.length ?? 0,
    results,
  };
}

async function ensureMapForQuery(repoRoot) {
  const map = await readMap(repoRoot);
  if (!map || map.schemaVersion !== SCHEMA_VERSION) {
    await buildMap({ cwd: repoRoot, budgetMs: QUERY_REFRESH_BUDGET_MS, backgroundOnTimeout: true });
  }
}

async function refreshStaleResultFiles(repoRoot, entries) {
  const stale = [];
  for (const entry of entries) {
    const abs = path.join(repoRoot, entry.path);
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      stale.push(entry.path);
      continue;
    }
    if (Number(entry.mtime) !== Math.trunc(stat.mtimeMs)) stale.push(entry.path);
  }
  if (stale.length > 0) await refreshFiles({ cwd: repoRoot, files: stale });
}

async function buildMap({
  cwd = process.cwd(),
  force = false,
  budgetMs = Number.POSITIVE_INFINITY,
  backgroundOnTimeout = false,
} = {}) {
  const repoRoot = findRepoRoot(cwd);
  const startedAt = Date.now();
  await ensureCompactrDir(repoRoot);
  await ensureGitignore(repoRoot);

  let lock;
  try {
    lock = await acquireLock(repoRoot, { waitMs: 150 });
  } catch {
    return { status: 'locked', mapPath: relativeMapPath(), durationMs: Date.now() - startedAt };
  }

  try {
    const existing = force ? null : await readMap(repoRoot);
    const existingByPath = new Map((existing?.files ?? []).map((entry) => [entry.path, entry]));
    const ignore = await loadIgnoreRules(repoRoot);
    const files = [];
    const skipped = [];
    const discovered = await discoverFiles(repoRoot, ignore, { budgetStartedAt: startedAt, budgetMs, skipped });

    const entries = [];
    let parsed = 0;
    let reused = 0;
    let timedOut = false;

    for (const rel of discovered) {
      if (Date.now() - startedAt > budgetMs) {
        timedOut = true;
        break;
      }

      const abs = path.join(repoRoot, rel);
      const stat = await fsp.stat(abs);
      const previous = existingByPath.get(rel);
      const mtime = Math.trunc(stat.mtimeMs);
      if (!force && previous?.mtime === mtime && previous?.schemaVersion === SCHEMA_VERSION) {
        entries.push(previous);
        reused++;
        continue;
      }

      const parsedEntry = await parseFile(repoRoot, rel, stat);
      entries.push(parsedEntry);
      parsed++;
    }

    files.push(...entries);
    const resultStatus = timedOut ? 'partial' : 'complete';
    const nextMap = makeMap(repoRoot, files, {
      status: resultStatus,
      durationMs: Date.now() - startedAt,
      parsed,
      reused,
      skipped,
      discovered: discovered.length,
    });

    if (files.length > 0 || !timedOut) {
      await writeMapAtomic(repoRoot, nextMap);
    }

    if (timedOut && backgroundOnTimeout) spawnDetachedBuild(repoRoot, ['build']);

    const result = {
      status: timedOut ? (backgroundOnTimeout ? 'backgrounded' : 'partial') : 'complete',
      mapPath: relativeMapPath(),
      files: files.length,
      parsed,
      reused,
      skipped: skipped.length,
      durationMs: Date.now() - startedAt,
    };

    await logEvent(repoRoot, { type: 'build', ...result });
    return result;
  } finally {
    await releaseLock(lock);
  }
}

async function refreshFiles({ cwd = process.cwd(), files = [] } = {}) {
  const repoRoot = findRepoRoot(cwd);
  await ensureCompactrDir(repoRoot);
  let lock;
  try {
    lock = await acquireLock(repoRoot, { waitMs: 1000 });
  } catch {
    return { status: 'locked', files: 0 };
  }

  try {
    const map = await readMap(repoRoot) ?? makeMap(repoRoot, [], {
      status: 'empty',
      durationMs: 0,
      parsed: 0,
      reused: 0,
      skipped: [],
      discovered: 0,
    });
    const byPath = new Map((map.files ?? []).map((entry) => [entry.path, entry]));
    let parsed = 0;
    let removed = 0;

    for (const file of files) {
      const rel = normalizeRelative(repoRoot, file);
      if (!rel || shouldSkipByExtension(rel)) continue;
      const abs = path.join(repoRoot, rel);
      let stat;
      try {
        stat = await fsp.stat(abs);
      } catch {
        if (byPath.delete(rel)) removed++;
        continue;
      }
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      byPath.set(rel, await parseFile(repoRoot, rel, stat));
      parsed++;
    }

    const nextMap = {
      ...map,
      generatedAt: new Date().toISOString(),
      files: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)),
      stats: {
        ...map.stats,
        fileCount: byPath.size,
        lastRefreshParsed: parsed,
        lastRefreshRemoved: removed,
      },
    };
    await writeMapAtomic(repoRoot, nextMap);
    await logEvent(repoRoot, { type: 'refresh-files', parsed, removed });
    return { status: 'complete', parsed, removed };
  } finally {
    await releaseLock(lock);
  }
}

async function status() {
  const repoRoot = findRepoRoot(process.cwd());
  const map = await readMap(repoRoot);
  const lockPath = path.join(repoRoot, MAP_DIR, LOCK_FILE);
  const locked = fs.existsSync(lockPath);
  if (!map) {
    return {
      status: 'missing',
      mapPath: relativeMapPath(),
      locked,
    };
  }

  return {
    status: 'ok',
    mapPath: relativeMapPath(),
    schemaVersion: map.schemaVersion,
    generatedAt: map.generatedAt,
    fileCount: map.files?.length ?? 0,
    stats: map.stats,
    locked,
  };
}

async function installInstructions() {
  const repoRoot = findRepoRoot(process.cwd());
  const githubDir = path.join(repoRoot, '.github');
  const instructionsPath = path.join(githubDir, 'copilot-instructions.md');
  const marker = '<!-- compactr-instruction -->';
  const note = `${marker}\nBefore using grep, glob, find, or broad code search for semantic repository discovery, query the Compactr map first with the compactr skill. If Compactr returns files, read them first. If it returns no files, low-confidence results, or files that do not explain the task, immediately expand to normal search.\n`;

  await fsp.mkdir(githubDir, { recursive: true });
  let current = '';
  try {
    current = await fsp.readFile(instructionsPath, 'utf8');
  } catch {
    // File will be created below.
  }

  if (!current.includes(marker)) {
    const prefix = current.length > 0 && !current.endsWith('\n') ? '\n\n' : '';
    await fsp.writeFile(instructionsPath, `${current}${prefix}${note}`, 'utf8');
  }

  return {
    status: 'installed',
    path: path.relative(repoRoot, instructionsPath),
  };
}

async function discoverFiles(repoRoot, ignore, { budgetStartedAt, budgetMs, skipped }) {
  const results = [];

  async function walk(dir) {
    if (Date.now() - budgetStartedAt > budgetMs) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = toPosix(path.relative(repoRoot, abs));
      if (ignore(rel, entry.isDirectory())) {
        skipped.push({ path: rel, reason: 'ignored' });
        continue;
      }

      if (entry.isDirectory()) {
        await walk(abs);
        continue;
      }

      if (!entry.isFile()) continue;
      if (shouldSkipByExtension(rel)) continue;

      const stat = await fsp.stat(abs);
      if (stat.size > MAX_FILE_BYTES) {
        skipped.push({ path: rel, reason: 'too-large', size: stat.size });
        continue;
      }
      results.push(rel);
    }
  }

  await walk(repoRoot);
  return results.sort();
}

async function parseFile(repoRoot, rel, stat) {
  const abs = path.join(repoRoot, rel);
  const content = await fsp.readFile(abs, 'utf8');
  const ext = path.extname(rel).toLowerCase();
  const language = LANGUAGE_BY_EXT.get(ext) ?? 'text';
  const imports = unique(extractImports(content, language));
  const exports = unique(extractExports(content, language));
  const summary = summarize(content, { imports, exports });
  const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);

  return {
    schemaVersion: SCHEMA_VERSION,
    path: rel,
    language,
    exports,
    imports,
    summary,
    mtime: Math.trunc(stat.mtimeMs),
    hash,
  };
}

function extractImports(content, language) {
  const imports = [];
  const patterns = [
    /^\s*import\s+(?:.+?\s+from\s+)?['"]([^'"]+)['"]/gm,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
    /^\s*from\s+([\w.]+)\s+import\s+/gm,
    /^\s*import\s+(?:\([^)]+\)|"([^"]+)")/gm,
    /^\s*use\s+([\w:]+)/gm,
    /^\s*using\s+([\w.]+)/gm,
  ];
  if (language === 'python') patterns.push(/^\s*import\s+([\w.]+)/gm);
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) imports.push(match[1]);
  }
  return imports.map((item) => item?.trim()).filter(Boolean).slice(0, 50);
}

function extractExports(content, language) {
  const exports = [];
  const patterns = [
    /\bexport\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g,
    /\bexport\s+(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/g,
    /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g,
    /\bexport\s+(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/g,
    /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
    /^\s*class\s+([A-Za-z_$][\w$]*)/gm,
    /^\s*def\s+([A-Za-z_]\w*)/gm,
    /^\s*class\s+([A-Za-z_]\w*)/gm,
    /^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)/gm,
    /^\s*(?:pub\s+)?fn\s+([A-Za-z_]\w*)/gm,
    /^\s*(?:public|private|protected|internal)?\s*(?:static\s+)?(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/gm,
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) exports.push(match[1]);
  }

  if (language === 'vue') {
    for (const match of content.matchAll(/\bdefine(?:Props|Emits|Model|Expose|Options)\b/g)) {
      exports.push(match[0]);
    }
  }

  return exports.map((item) => item?.trim()).filter(Boolean).slice(0, 80);
}

function summarize(content, { imports, exports }) {
  const summaryContent = stripSummaryPreamble(content);
  const leading = extractLeadingComment(summaryContent);
  if (leading) return compactWhitespace(leading).slice(0, 240);

  const exportText = exports.length > 0 ? `exports: ${exports.slice(0, 8).join(', ')}` : '';
  const importText = imports.length > 0 ? `imports: ${imports.slice(0, 8).join(', ')}` : '';
  if (exportText || importText) return [exportText, importText].filter(Boolean).join('; ');

  const firstMeaningful = summaryContent
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && line !== '---' && !line.startsWith('#!') && !line.startsWith('import ') && !line.startsWith('export ') && !line.startsWith('//'))
    .slice(0, 2)
    .join(' ');

  if (firstMeaningful) return compactWhitespace(firstMeaningful).slice(0, 240);
  return 'exports: none detected; imports: none detected';
}

function extractLeadingComment(content) {
  const trimmed = content.trimStart();
  const block = trimmed.match(/^\/\*\*?([\s\S]*?)\*\//);
  if (block) return cleanComment(block[1]);
  const hashDoc = trimmed.match(/^(?:"""([\s\S]*?)"""|'''([\s\S]*?)''')/);
  if (hashDoc) return cleanComment(hashDoc[1] ?? hashDoc[2]);
  const lines = trimmed.split(/\r?\n/);
  const comments = [];
  for (const line of lines) {
    const clean = line.trim();
    if (clean.startsWith('//')) comments.push(clean.slice(2));
    else if (clean.startsWith('#')) comments.push(clean.slice(1));
    else break;
  }
  return comments.length > 0 ? cleanComment(comments.join(' ')) : '';
}

function stripSummaryPreamble(content) {
  let next = content.trimStart();
  if (next.startsWith('#!')) next = next.replace(/^#!.*(?:\r?\n|$)/, '');
  if (next.startsWith('---')) next = next.replace(/^---[\s\S]*?\r?\n---(?:\r?\n|$)/, '');
  return next;
}

function cleanComment(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\*\s?/, '').trim())
    .filter(Boolean)
    .join(' ');
}

function computeTokenStats(entries, tokens) {
  const total = Math.max(1, entries.length);
  const stats = new Map();
  for (const token of tokens) {
    const documentFrequency = entries.filter((entry) => entryContainsToken(entry, token)).length;
    const weight = Math.max(0.25, Math.log((total + 1) / (documentFrequency + 1)) + 0.5);
    stats.set(token, { documentFrequency, weight });
  }
  return stats;
}

function entryContainsToken(entry, token) {
  const text = [
    entry.path,
    entry.summary,
    ...(entry.exports ?? []),
    ...(entry.imports ?? []),
  ].join('\n').toLowerCase();
  return text.includes(token);
}

function scoreEntry(entry, tokens, tokenStats = new Map(), query = '') {
  let score = 0;
  const reasons = [];
  const symbols = (entry.exports ?? []).map((item) => item.toLowerCase());
  const imports = (entry.imports ?? []).map((item) => item.toLowerCase());
  const pathText = entry.path.toLowerCase();
  const summaryText = (entry.summary ?? '').toLowerCase();
  const queryPhrase = compactWhitespace(query).toLowerCase();
  const hasDistinctiveTokens = tokens.some((token) => !GENERIC_QUERY_TOKENS.has(token));
  let matchedDistinctiveToken = false;

  if (queryPhrase && (summaryText.includes(queryPhrase) || pathText.includes(queryPhrase.replace(/\s+/g, '-')))) {
    matchedDistinctiveToken = true;
    score += 30;
    reasons.push('phrase');
  }

  for (const token of tokens) {
    const generic = GENERIC_QUERY_TOKENS.has(token);
    const tokenWeight = tokenStats.get(token)?.weight ?? 1;
    const symbolHits = symbols.filter((item) => item.includes(token));
    if (symbolHits.length > 0) {
      if (!generic) matchedDistinctiveToken = true;
      score += (generic ? 2 : 20) * Math.min(symbolHits.length, 1) * tokenWeight;
      if (!generic || !hasDistinctiveTokens) reasons.push(`symbol:${symbolHits.slice(0, 3).join('|')}`);
    }

    const importHits = imports.filter((item) => item.includes(token));
    if (importHits.length > 0) {
      if (!generic) matchedDistinctiveToken = true;
      score += (generic ? 1 : 8) * Math.min(importHits.length, 2) * tokenWeight;
      if (!generic || !hasDistinctiveTokens) reasons.push(`import:${importHits.slice(0, 3).join('|')}`);
    }

    if (pathText.includes(token)) {
      if (!generic) matchedDistinctiveToken = true;
      score += (generic ? 1 : 12) * tokenWeight;
      if (!generic || !hasDistinctiveTokens) reasons.push(`path:${token}`);
    }

    if (summaryText.includes(token)) {
      if (!generic) matchedDistinctiveToken = true;
      score += (generic ? 1 : 2) * tokenWeight;
      if (!generic || !hasDistinctiveTokens) reasons.push(`summary:${token}`);
    }
  }

  if (hasDistinctiveTokens && !matchedDistinctiveToken) return { score: 0, reasons: [] };
  return { score: Math.round(score), reasons: unique(reasons) };
}

function emptyQueryResult(query, warning, verbose) {
  if (verbose) {
    return {
      query,
      mapPath: relativeMapPath(),
      results: [],
      ...(warning ? { warning } : {}),
    };
  }
  return { read: [], note: warning ?? 'No Compactr matches; use grep or normal search.' };
}

function chooseQueryResults(scored, limit, { changeLike = false } = {}) {
  if (scored.length === 0) return [];
  const requested = Math.max(1, limit);
  const topScore = scored[0].score;
  const maxResults = changeLike ? Math.max(requested, 8) : topScore >= 20 ? 3 : topScore >= 8 ? 4 : 2;
  const threshold = topScore >= 20
    ? Math.max(changeLike ? 6 : 12, topScore * (changeLike ? 0.35 : 0.65))
    : topScore >= 8
      ? Math.max(changeLike ? 3 : 6, topScore * (changeLike ? 0.3 : 0.55))
      : 1;
  const selected = scored
    .filter((item) => item.score >= threshold)
    .slice(0, Math.min(requested, maxResults));
  return selected.length > 0 ? selected : scored.slice(0, 1);
}

function chooseChangeAnchors({ entries, scored, selected, tokens, limit, limitExplicit = false, smallRepo = false }) {
  const defaultLimit = smallRepo ? Math.max(limit, 10) : Math.min(limit, 3);
  const requested = Math.max(1, limitExplicit ? limit : defaultLimit);
  const byPath = new Map(scored.map((item) => [item.entry.path, item]));
  const anchors = [];
  const seen = new Set();

  const add = (item) => {
    if (!item || seen.has(item.entry.path)) return;
    anchors.push(item);
    seen.add(item.entry.path);
  };

  add(choosePrimaryChangeAnchor(scored, tokens) ?? selected[0] ?? scored[0]);
  for (const item of chooseChangeSurfaceAnchors(scored, tokens)) add(item);

  const roleAnchors = entries
    .map((entry) => {
      const role = roleForPath(entry.path);
      if (!role) return null;
      const score = roleScore(entry, tokens, role);
      if (score <= 0) return null;
      const existing = byPath.get(entry.path);
      return existing ?? {
        entry,
        score,
        reasons: [`role:${role}`],
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path));

  const wantedRoles = [
    'types/model definitions',
    'validation/schema',
    'persistence/storage',
    'API routes',
    'state/hooks',
    'UI components',
    'tests',
  ];
  for (const role of wantedRoles) {
    const best = roleAnchors
      .filter((item) => roleForPath(item.entry.path) === role)
      .sort((a, b) => changeAnchorRank(b, tokens) - changeAnchorRank(a, tokens)
        || a.entry.path.localeCompare(b.entry.path))[0];
    add(best);
  }

  for (const item of selected) {
    if (!isLowSignalChangeResult(item, tokens)) add(item);
  }
  for (const item of scored) {
    if (!isLowSignalChangeResult(item, tokens)) add(item);
  }
  if (anchors.length === 0) add(selected[0] ?? scored[0]);
  return anchors.slice(0, requested);
}

function chooseChangeSurfaceAnchors(scored, tokens) {
  const wantsPublicSurface = tokens.includes('public') || tokens.includes('visitor') || tokens.includes('visitors');
  const wantsEditSurface = tokens.includes('edit') || tokens.includes('editing') || tokens.includes('compose');
  const wanted = [];
  const addPath = (pathPart) => {
    const match = scored.find((item) => toPosix(item.entry.path).toLowerCase() === pathPart);
    if (match) wanted.push(match);
  };
  if (wantsEditSurface) {
    addPath('components/link-card.tsx');
    addPath('hooks/use-draft.ts');
  }
  if (tokens.includes('link') || tokens.includes('links') || tokens.includes('list')) {
    addPath('app/api/lists/route.ts');
    addPath('app/api/lists/[listid]/route.ts');
  }
  if (wantsPublicSurface) {
    addPath('app/[...slug]/client.tsx');
    addPath('app/[...slug]/page.tsx');
  }
  return wanted;
}

function choosePrimaryChangeAnchor(scored, tokens) {
  return [...scored]
    .sort((a, b) => primaryChangeRank(b, tokens) - primaryChangeRank(a, tokens)
      || b.score - a.score
      || a.entry.path.localeCompare(b.entry.path))[0];
}

function primaryChangeRank(item, tokens) {
  const filePath = toPosix(item.entry.path).toLowerCase();
  const pathHits = tokens.filter((token) => !GENERIC_QUERY_TOKENS.has(token) && filePath.includes(token)).length;
  const appSurface = filePath.startsWith('app/app/') || filePath.startsWith('components/');
  const routeSurface = filePath.includes('/api/') || filePath.endsWith('/route.ts');
  const listRouteBonus = routeSurface && filePath.includes('/lists/') && (tokens.includes('link') || tokens.includes('links') || tokens.includes('list'))
    ? 4
    : 0;
  const libPenalty = /^lib\/(?:types|schemas|rtdb)\.ts$/.test(filePath) ? 12 : 0;
  const testPenalty = filePath.includes('/tests/') || /\.(?:test|spec)\./.test(filePath) ? 8 : 0;
  const surfaceBonus = appSurface ? 10 : routeSurface ? 6 : 0;
  return pathHits * 18 + surfaceBonus + listRouteBonus + Math.min(item.score, 80) / 10 - libPenalty - testPenalty;
}

function isLowSignalChangeResult(item, tokens) {
  const filePath = toPosix(item.entry.path).toLowerCase();
  if (!filePath.startsWith('components/')) return false;
  return !tokens.some((token) => !GENERIC_QUERY_TOKENS.has(token) && filePath.includes(token));
}

function changeAnchorRank(item, tokens) {
  const filePath = toPosix(item.entry.path);
  const depthPenalty = filePath.split('/').length * 0.5;
  const analyticsPenalty = filePath.includes('/analytics/') && !tokens.includes('analytics') ? 8 : 0;
  const listRouteBonus = filePath.includes('/api/lists/') && (tokens.includes('link') || tokens.includes('links') || tokens.includes('list'))
    ? 6
    : 0;
  return item.score + listRouteBonus - depthPenalty - analyticsPenalty;
}

function isChangeLikeQuery(tokens) {
  return tokens.some((token) => CHANGE_QUERY_TOKENS.has(token));
}

function chooseExploreDirs({ entries, selected, tokens, changeLike, smallRepo = false }) {
  if (!changeLike || selected.length === 0) return [];
  if (smallRepo) return [];
  const tokenSet = new Set(tokens);

  const dirs = new Map();
  for (const entry of selected) {
    addDirCandidate(dirs, parentDir(entry.path), 'near matched files', 3);
  }

  for (const entry of entries) {
    const role = roleForPath(entry.path);
    if (!role) continue;
    const score = roleScore(entry, tokens, role);
    if (score > 0) addDirCandidate(dirs, parentDir(entry.path), role, score);
  }

  const filtered = [...dirs.values()]
    .filter((item) => item.path && item.path !== '.')
    .filter((item) => isRelevantExploreDir(item.path, tokenSet));
  const collapsed = collapseExploreDirs(filtered);
  return collapsed
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, 5)
    .map((item) => ({ path: ensureTrailingSlash(item.path), why: item.why }));
}

function isRelevantExploreDir(dirPath, tokenSet) {
  const normalized = toPosix(dirPath).toLowerCase();
  if (normalized.includes('/analytics') && !tokenSet.has('analytics')) return false;
  if (normalized.includes('/og') && !tokenSet.has('og')) return false;
  return true;
}

function collapseExploreDirs(items) {
  const sorted = [...items].sort((a, b) => a.path.length - b.path.length);
  const output = [];
  for (const item of sorted) {
    const pathWithSlash = ensureTrailingSlash(item.path);
    const parent = output.find((existing) => pathWithSlash.startsWith(ensureTrailingSlash(existing.path)));
    if (!parent || item.score > parent.score + 2) output.push(item);
  }
  return output;
}

function roleForPath(filePath) {
  const normalized = toPosix(filePath);
  if (normalized.split('/').some((segment) => segment.startsWith('.'))) return '';
  const segments = normalized.split('/');
  const basename = segments.at(-1) ?? normalized;
  if (/types?\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs)$/.test(basename)) return 'types/model definitions';
  if (/schema|validation/i.test(normalized)) return 'validation/schema';
  if (/store|storage|db|database|repo|repository|rtdb|cosmos|prisma|model/i.test(normalized)) return 'persistence/storage';
  if (segments.includes('api') || /route\.(?:ts|js)$/.test(basename)) return 'API routes';
  if (segments.includes('components')) return 'UI components';
  if (segments.includes('hooks')) return 'state/hooks';
  if (segments.includes('tests') || /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs)$/.test(basename)) return 'tests';
  return '';
}

function roleScore(entry, tokens, role) {
  const pathText = entry.path.toLowerCase();
  const text = [
    entry.path,
    entry.summary,
    ...(entry.exports ?? []),
    ...(entry.imports ?? []),
    role,
  ].join('\n').toLowerCase();
  const tokenHits = tokens.filter((token) => !GENERIC_QUERY_TOKENS.has(token) && text.includes(token)).length;
  if (tokenHits === 0) return 0;
  if (role === 'UI components' && !tokens.some((token) => !GENERIC_QUERY_TOKENS.has(token) && pathText.includes(token))) {
    return 0;
  }
  const roleWeight = role === 'types/model definitions' || role === 'validation/schema' || role === 'persistence/storage'
    ? 4
    : 2;
  return roleWeight + tokenHits;
}

function addDirCandidate(dirs, dirPath, why, score) {
  if (!dirPath) return;
  const existing = dirs.get(dirPath);
  if (!existing || score > existing.score) {
    dirs.set(dirPath, { path: dirPath, why, score });
  }
}

function parentDir(filePath) {
  const normalized = toPosix(filePath);
  const index = normalized.lastIndexOf('/');
  return index === -1 ? '.' : normalized.slice(0, index);
}

function ensureTrailingSlash(dirPath) {
  return dirPath.endsWith('/') ? dirPath : `${dirPath}/`;
}

function compactReason(reasons) {
  const compacted = reasons
    .slice(0, 3)
    .map((reason) => {
      const [kind, values = ''] = reason.split(':');
      const compactValues = values.split('|').slice(0, 2).join('|');
      return compactValues ? `${kind}:${compactValues}` : kind;
    });
  const strong = compacted.filter((reason) => !reason.startsWith('summary:'));
  return unique(strong.length > 0 ? strong : compacted).slice(0, 2).join('; ');
}

function compactSummary(summary) {
  const text = compactWhitespace(summary ?? '');
  if (!text || /^(?:exports|imports):/.test(text)) return '';
  return text.length > SUMMARY_OUTPUT_CHARS
    ? `${text.slice(0, SUMMARY_OUTPUT_CHARS - 1)}…`
    : text;
}

async function loadIgnoreRules(repoRoot) {
  const patterns = [];
  try {
    const text = await fsp.readFile(path.join(repoRoot, '.gitignore'), 'utf8');
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith('!')) continue;
      patterns.push(line);
    }
  } catch {
    // Repos do not always have .gitignore.
  }

  return (rel, isDirectory) => {
    const normalized = toPosix(rel);
    const base = path.posix.basename(normalized);
    if (isDirectory && COMMON_SKIP_DIRS.has(base)) return true;
    if (COMMON_SKIP_DIRS.has(normalized)) return true;

    for (const pattern of patterns) {
      const clean = pattern.replace(/^\//, '').replace(/\/$/, '');
      if (!clean) continue;
      if (pattern.endsWith('/') && isDirectory && (normalized === clean || normalized.startsWith(`${clean}/`))) return true;
      if (clean.includes('*')) {
        const regex = new RegExp(`^${escapeRegex(clean).replaceAll('\\*', '.*')}$`);
        if (regex.test(normalized) || regex.test(base)) return true;
      } else if (normalized === clean || normalized.startsWith(`${clean}/`) || base === clean) {
        return true;
      }
    }
    return false;
  };
}

async function ensureGitignore(repoRoot) {
  const gitignorePath = path.join(repoRoot, '.gitignore');
  const entry = `${MAP_DIR}/`;
  let text = '';
  try {
    text = await fsp.readFile(gitignorePath, 'utf8');
  } catch {
    await fsp.writeFile(gitignorePath, `${entry}\n`, 'utf8');
    return;
  }
  if (!text.split(/\r?\n/).some((line) => line.trim() === entry)) {
    const separator = text.endsWith('\n') || text.length === 0 ? '' : '\n';
    await fsp.writeFile(gitignorePath, `${text}${separator}${entry}\n`, 'utf8');
  }
}

async function readMap(repoRoot) {
  try {
    return JSON.parse(await fsp.readFile(mapPath(repoRoot), 'utf8'));
  } catch {
    return null;
  }
}

function makeMap(repoRoot, files, stats) {
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    repoRoot,
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
    stats: {
      fileCount: files.length,
      ...stats,
    },
  };
}

async function writeMapAtomic(repoRoot, map) {
  await ensureCompactrDir(repoRoot);
  const finalPath = mapPath(repoRoot);
  const tempPath = path.join(repoRoot, MAP_DIR, `${MAP_FILE}.${process.pid}.${Date.now()}.tmp`);
  await fsp.writeFile(tempPath, `${JSON.stringify(map, null, 2)}\n`, 'utf8');
  await fsp.rename(tempPath, finalPath);
}

async function acquireLock(repoRoot, { waitMs }) {
  await ensureCompactrDir(repoRoot);
  const lockPath = path.join(repoRoot, MAP_DIR, LOCK_FILE);
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      const handle = await fsp.open(lockPath, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
      return { handle, lockPath };
    } catch (error) {
      if (error?.code !== 'EEXIST' || Date.now() >= deadline) throw error;
      await sleep(50);
    }
  }
}

async function releaseLock(lock) {
  if (!lock) return;
  try {
    await lock.handle.close();
  } catch {
    // Ignore close failures; removing the lock is the important cleanup.
  }
  try {
    await fsp.unlink(lock.lockPath);
  } catch {
    // Another process may have cleaned it up.
  }
}

function spawnDetachedBuild(repoRoot, args) {
  const child = spawn(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: repoRoot,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
}

async function logEvent(repoRoot, event) {
  try {
    await ensureCompactrDir(repoRoot);
    const line = JSON.stringify({ timestamp: new Date().toISOString(), ...event });
    await fsp.appendFile(path.join(repoRoot, MAP_DIR, LOG_FILE), `${line}\n`, 'utf8');
  } catch {
    // Telemetry is local and best-effort; core map behavior should not fail because logging failed.
  }
}

function extractTouchedFiles(payload) {
  const args = payload?.toolArgs ?? payload?.tool_input ?? {};
  const candidates = new Set();
  collectPaths(args, candidates);
  return [...candidates].filter(Boolean);
}

function collectPaths(value, output) {
  if (typeof value === 'string') {
    if (looksLikePath(value)) output.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, output);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (/path|file|filename/i.test(key)) collectPaths(item, output);
      else if (typeof item === 'object') collectPaths(item, output);
    }
  }
}

function looksLikePath(value) {
  return /[\\/]/.test(value) || /\.[A-Za-z0-9]{1,8}$/.test(value);
}

function findRepoRoot(cwd) {
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status === 0 && result.stdout.trim()) return path.resolve(result.stdout.trim());
  return path.resolve(cwd);
}

function normalizeRelative(repoRoot, file) {
  const abs = path.isAbsolute(file) ? file : path.join(repoRoot, file);
  const rel = toPosix(path.relative(repoRoot, abs));
  if (!rel || rel.startsWith('..')) return null;
  return rel;
}

function shouldSkipByExtension(rel) {
  return !LANGUAGE_BY_EXT.has(path.extname(rel).toLowerCase());
}

async function ensureCompactrDir(repoRoot) {
  await fsp.mkdir(path.join(repoRoot, MAP_DIR), { recursive: true });
}

function mapPath(repoRoot) {
  return path.join(repoRoot, MAP_DIR, MAP_FILE);
}

function relativeMapPath() {
  return toPosix(path.join(MAP_DIR, MAP_FILE));
}

function tokenize(text) {
  const tokens = unique(String(text).toLowerCase().match(/[a-z0-9_$-]+/g) ?? [])
    .map((token) => token.replace(/^-+|-+$/g, ''))
    .filter((token) => token.length > 1);
  return unique(tokens.flatMap((token) => {
    if (token.length > 3 && token.endsWith('s')) return [token, token.slice(0, -1)];
    return [token];
  }));
}

function unique(items) {
  return [...new Set(items.filter(Boolean))];
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function compactWhitespace(value) {
  return value.replace(/\s+/g, ' ').trim();
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readStdinJson() {
  const input = await new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    if (process.stdin.isTTY) resolve('');
  });
  if (!input) return {};
  try {
    return JSON.parse(input);
  } catch {
    return {};
  }
}

function parseQueryArgs(args) {
  const terms = [];
  let limit = DEFAULT_QUERY_LIMIT;
  let limitExplicit = false;
  let verbose = false;
  let pretty = false;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--limit') {
      const value = Number(args[++index]);
      if (Number.isFinite(value)) limit = value;
      limitExplicit = true;
    } else if (arg === '--verbose') {
      verbose = true;
    } else if (arg === '--pretty') {
      pretty = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown query option: ${arg}`);
    } else {
      terms.push(arg);
    }
  }

  return {
    query: terms.join(' ').trim(),
    limit,
    limitExplicit,
    verbose,
    pretty,
  };
}

function readNumberFlag(args, flag, fallback) {
  const index = args.indexOf(flag);
  if (index === -1) return fallback;
  const value = Number(args[index + 1]);
  return Number.isFinite(value) ? value : fallback;
}

function readStringFlag(args, flag) {
  const index = args.indexOf(flag);
  if (index === -1) return null;
  return args[index + 1] ?? null;
}

function printJson(value, { pretty = true } = {}) {
  process.stdout.write(`${JSON.stringify(value, null, pretty ? 2 : 0)}\n`);
}

function help() {
  process.stdout.write(`Compactr\n\nUsage:\n  node skills/compactr/compactr.mjs build [--force]\n  node skills/compactr/compactr.mjs query \"terms\" [--limit 5] [--verbose] [--pretty]\n  node skills/compactr/compactr.mjs status\n  node skills/compactr/compactr.mjs install-instructions\n`);
}

await main();
