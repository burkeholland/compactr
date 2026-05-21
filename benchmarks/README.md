# Compactr benchmarks

This folder contains the benchmark runners and golden task sets for measuring Compactr cost and retrieval quality.

## Files

| File | Purpose |
| --- | --- |
| `token-benchmark.mjs` | Compares discovery-token cost for Compactr, `grep-files`, and `grep-lines`; optional `--workflow` estimates file-read cost. |
| `quality-benchmark.mjs` | Deterministic regression benchmark against golden relevant files and acceptable directories. |
| `ai-benchmark.mjs` | Calls `copilot -p` to choose files from each discovery method, then scores the AI-selected files. |
| `compactr-quality.json` | Small golden set for this repository. |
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
