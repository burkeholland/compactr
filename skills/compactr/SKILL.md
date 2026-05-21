---
name: compactr
description: Repository context index for semantic file discovery. Use this before broad grep, glob, find, or code searches when deciding which files to read. Query the Compactr map first, then read only the files it returns unless the results are empty or insufficient.
---

# Compactr

Compactr maintains `.compactr/project-map.json`, a local repository map containing paths, languages, imports, exports, summaries, mtimes, and hashes. Use it as a low-token relevance oracle before broad file searches.

## When to use

Use Compactr before semantic repository discovery:

- "Where is auth handled?"
- "Find the files for billing"
- "What should I read to fix this route?"
- Any task where you would otherwise start with `grep`, `rg`, `glob`, `find`, or a repo-wide scan.

If you already know the exact path, filename, or symbol, use the normal search/read tool directly. Compactr is optimized for reducing follow-up file reads, not for replacing a raw path list.

Do not treat Compactr as ground truth. It returns hints. If the returned files do not explain the behavior, continue with normal search tools.

## Commands

Run the script from this skill directory:

```powershell
node .\skills\compactr\compactr.mjs query "auth middleware"
node .\skills\compactr\compactr.mjs query "auth middleware" --verbose
node .\skills\compactr\compactr.mjs build
node .\skills\compactr\compactr.mjs build --force
node .\skills\compactr\compactr.mjs status
node .\skills\compactr\compactr.mjs install-instructions
```

On macOS/Linux, use `/` path separators.

## Workflow

1. Run `query "<task terms>"` before broad search.
2. If `read` contains files, read those files first.
3. Prefer results with strong reasons like `symbol`, `import`, or `path` matches.
4. If `read` is empty, the output has a low-confidence note, or the returned files do not explain the task, immediately continue with normal search tools.
5. If the map is missing or stale, `query` refreshes it opportunistically. Use `build --force` only when the map looks wrong.
6. Use `status` to inspect map age, indexed files, skipped files, last build duration, and lock state.

## Output

`query` returns a compact ranked reading plan by default:

```json
{"read":[{"path":"src/auth/session.ts","why":"symbol:createSession; import:jwt","summary":"Session helpers for auth tokens."}]}
```

When Compactr has no useful match, it returns an explicit fallback note:

```json
{"read":[],"note":"No Compactr matches; use grep or normal search."}
```

Use `--verbose` when you need scores, full imports/exports, hashes, mtimes, or map metadata.

## Optional repo instruction

If the agent does not reliably use Compactr first, run:

```powershell
node .\skills\compactr\compactr.mjs install-instructions
```

This appends a short `.github/copilot-instructions.md` note telling Copilot to query Compactr before broad repository search.
