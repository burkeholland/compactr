# Compactr

Compactr is a GitHub Copilot CLI plugin that creates a local repository map at `.compactr/project-map.json` and exposes a `compactr` skill for low-token file discovery.

## Install locally

From this directory:

```powershell
copilot plugin install .
```

Restart Copilot CLI, then verify:

```text
/plugin list
/skills list
```

## Use during development

```powershell
node .\skills\compactr\compactr.mjs build
node .\skills\compactr\compactr.mjs query "auth middleware"
node .\skills\compactr\compactr.mjs query "auth middleware" --verbose
node .\skills\compactr\compactr.mjs status
```

`query` returns terse ranked starting points so agents spend fewer tokens during discovery:

```json
{"read":[{"path":"src/auth/session.ts","why":"symbol:createSession; import:jwt","summary":"Session helpers for auth tokens."}],"alsoExplore":[{"path":"src/auth/","why":"near matched files"}],"note":"Starting points, not exhaustive. For planning, use paths/reasons as candidate answers; do not read files unless a path is ambiguous."}
```

Use `--verbose` for scores, full imports/exports, hashes, mtimes, and map metadata. Compactr is best for semantic discovery where ranked paths and directory hints help avoid blind repo scans; if you already know the exact path or symbol, a direct search/read tool is cheaper.

The plugin also contributes hooks:

- `sessionStart`: bounded incremental refresh, with background fallback.
- `postToolUse`: best-effort async refresh after file mutation tools.

## Benchmark quality and cost

Use the scripts in `benchmarks\` for token and quality checks. `token-benchmark.mjs` estimates discovery tokens, `quality-benchmark.mjs` proves token savings without losing retrieval quality, `ai-benchmark.mjs` asks Copilot itself to choose files from each discovery method, and `urlist-agent-benchmark.mjs` runs real Copilot model comparisons on a local read-only clone of `burkeholland/urlist`.

```powershell
node .\benchmarks\token-benchmark.mjs --repo . --workflow
node .\benchmarks\quality-benchmark.mjs --repo . --golden .\benchmarks\compactr-quality.json
node .\benchmarks\quality-benchmark.mjs --repo C:\vscode-bench --golden .\benchmarks\vscode-quality.json --fail-on-regression
node .\benchmarks\ai-benchmark.mjs --repo C:\vscode-bench --golden .\benchmarks\vscode-quality.json --max-tasks 1
node .\benchmarks\urlist-agent-benchmark.mjs --models claude-sonnet-4.6,gpt-5.5,claude-opus-4.7 --runs 1
```

Quality benchmark tasks declare a query plus relevant files and optional acceptable directories. The benchmark reports discovery tokens, file-read tokens, workflow tokens, hit rate, MRR, precision@K, and recall@K for Compactr, `grep-files`, and `grep-lines`.

The AI benchmark uses the same golden tasks, but inserts an AI selection step: it calls `copilot -p`, asks Copilot which discovered files it would read first, then scores the selected paths against the golden set. Its workflow cost includes discovery tokens, estimated Copilot prompt/response tokens, and file-read tokens until the first relevant hit.

The urlist agent benchmark defaults to a cold-start run: it clones `burkeholland/urlist` into `.bench-cache\urlist`, disables the clone's push URL, verifies the Compactr session-start hook creates `.compactr\project-map.json`, resets the clone between Copilot runs, compares Compactr-first against Compactr-forbidden baseline behavior, records actual Copilot token summaries, usage fields, and transcript/tool signals, uses a conservative token proxy only when Copilot does not report input/total tokens, and updates a rolling dashboard at `benchmarks\results\urlist-agent-dashboard.html`.

See `benchmarks\README.md` for benchmark file descriptions, golden task format, and recommended commands.

## Optional instruction

If Copilot does not reliably use Compactr before broad search, run:

```powershell
node .\skills\compactr\compactr.mjs install-instructions
```

This appends a short `.github/copilot-instructions.md` reminder to query Compactr before broad repository search.
