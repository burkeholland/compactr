# Compactr benchmarks

This folder contains the benchmark runners and golden task sets for measuring Compactr cost and retrieval quality.

## Files

| File | Purpose |
| --- | --- |
| `token-benchmark.mjs` | Compares discovery-token cost for Compactr, `grep-files`, and `grep-lines`; optional `--workflow` estimates file-read cost. |
| `quality-benchmark.mjs` | Deterministic regression benchmark against golden relevant files and acceptable directories. |
| `ai-benchmark.mjs` | Calls `copilot -p` to choose files from each discovery method, then scores the AI-selected files. |
| `urlist-agent-benchmark.mjs` | Clones `burkeholland/urlist`, disables pushes in the clone, verifies hook map creation, runs real Copilot model comparisons with and without Compactr, and emits JSON plus HTML dashboard results. |
| `compactr-quality.json` | Small golden set for this repository. |
| `urlist-quality.json` | Golden task set for `burkeholland/urlist`. |
| `vscode-quality.json` | Golden set for a local `microsoft/vscode` checkout. |

## Run token benchmark

```powershell
node .\benchmarks\token-benchmark.mjs --repo . --workflow
node .\benchmarks\token-benchmark.mjs --repo C:\vscode-bench --queries .\benchmarks\vscode-queries.json --workflow --reads-without 2
```

`--workflow` models discovery plus file reads. Use `--reads-with` and `--reads-without` to tune how many files an agent reads after Compactr vs. grep.

## Run deterministic quality benchmark

```powershell
node .\benchmarks\quality-benchmark.mjs --repo . --golden .\benchmarks\compactr-quality.json
node .\benchmarks\quality-benchmark.mjs --repo C:\vscode-bench --golden .\benchmarks\vscode-quality.json --fail-on-regression
```

This is the stable regression gate. It reports discovery tokens, read tokens, workflow tokens, hit rate, MRR, precision@K, and recall@K. `--fail-on-regression` fails when Compactr is worse than `grep-lines` on hit rate or MRR, or when workflow savings are below `--min-workflow-savings` (default 25%).

## Run AI benchmark

```powershell
node .\benchmarks\ai-benchmark.mjs --repo . --golden .\benchmarks\compactr-quality.json --max-tasks 1
node .\benchmarks\ai-benchmark.mjs --repo C:\vscode-bench --golden .\benchmarks\vscode-quality.json --max-tasks 1
```

The AI benchmark calls `copilot -p`, asks Copilot which discovered files it would read first, and scores those selections against the same golden tasks. Use this for sampling agent behavior; it is slower, spends Copilot requests, and can vary run to run.

## Run urlist real-agent benchmark

```powershell
node .\benchmarks\urlist-agent-benchmark.mjs --models claude-sonnet-4.6,gpt-5.5,claude-opus-4.7 --runs 1
node .\benchmarks\urlist-agent-benchmark.mjs --models gpt-5.5 --max-tasks 1 --runs 1
node .\benchmarks\urlist-agent-benchmark.mjs --models gpt-5.5 --task-ids add-link-notes-feature --runs 1
node .\benchmarks\urlist-agent-benchmark.mjs --benchmark-mode candidate --models gpt-5.5 --max-tasks 1 --runs 1
```

The runner uses only `burkeholland/urlist`. It clones into `.bench-cache\urlist`, checks out a pinned commit, and sets the clone's push URL to `DISABLED_BY_COMPACTR_BENCHMARK` before running anything. The default `cold-start` benchmark gives Copilot only the task: compactr mode instructs it to query Compactr before broad search, while baseline mode forbids Compactr and `.compactr`. `--benchmark-mode candidate` keeps the older precomputed-candidate benchmark. It compares `compactr` mode against `baseline` mode, resets the clone between each Copilot run, records Copilot token summaries, the JSONL `result.usage` object, transcript/tool signals, and updates:

- `benchmarks\results\urlist-agent-dashboard.html`
- `benchmarks\results\urlist-agent-history.json`
- `benchmarks\results\urlist-agent-latest.json`

The dashboard is a rolling tabular view with drill-in details for each run. It shows Copilot-reported AI Credits plus input, cached input, output, and total tokens from the CLI token summary. Cost comparisons prefer AI Credits because cached tokens are not equivalent to uncached input; token totals are still shown separately. When Copilot does not report input/total tokens, token comparisons use the larger of task-relevant observed transcript tokens and the rough prompt-plus-read estimate so parser undercounts do not decide winners. It also shows whether Compactr appears in the transcript and how many tool calls were observed. It reports whatever happened; it does not fabricate missing usage or quality numbers.

## Golden task format

```json
{
  "query": "extension host activation",
  "searchTerm": "extensionHost",
  "relevant": ["src/vs/workbench/api/common/extensionHostMain.ts"],
  "acceptableDirs": ["src/vs/workbench/api"]
}
```

- `query`: natural-language task passed to Compactr and the AI benchmark.
- `searchTerm`: optional grep term; if omitted, the benchmark extracts one from `query`.
- `relevant`: exact known-good files used for recall@K.
- `acceptableDirs`: broader directories that count as relevant for hit rate and precision@K.
