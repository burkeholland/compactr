---
name: compactr
description: Repository context index for file discovery. Use this BEFORE grep, glob, find, or broad code searches when locating relevant files in a repository. Query the Compactr map first, then read only the files it returns unless the results are insufficient.
---

# Compactr

Compactr maintains `.compactr/project-map.json`, a local repository map containing paths, languages, imports, exports, summaries, mtimes, and hashes. Use it as a low-token relevance oracle before broad file searches.

## When to use

Use Compactr before any broad repository discovery step:

- "Where is auth handled?"
- "Find the files for billing"
- "What should I read to fix this route?"
- Any task where you would otherwise start with `grep`, `rg`, `glob`, `find`, or a repo-wide scan.

Do not treat Compactr as ground truth. It returns hints. If the returned files do not explain the behavior, continue with normal search tools.

## Commands

Run the script from this skill directory:

```powershell
node .\skills\compactr\compactr.mjs query "auth middleware"
node .\skills\compactr\compactr.mjs build
node .\skills\compactr\compactr.mjs build --force
node .\skills\compactr\compactr.mjs status
node .\skills\compactr\compactr.mjs install-instructions
```

On macOS/Linux, use `/` path separators.

## Workflow

1. Run `query "<task terms>"` before broad search.
2. Read the top returned files first.
3. Prefer results with strong reasons like `symbol`, `import`, or `path` matches.
4. If the map is missing or stale, `query` refreshes it opportunistically. Use `build --force` only when the map looks wrong.
5. Use `status` to inspect map age, indexed files, skipped files, last build duration, and lock state.

## Output

`query` returns compact JSON:

```json
{
  "query": "auth middleware",
  "mapPath": ".compactr/project-map.json",
  "results": [
    {
      "path": "src/auth/session.ts",
      "score": 42,
      "reason": "symbol:createSession; import:jwt; path:auth",
      "language": "typescript",
      "exports": ["createSession"],
      "imports": ["jsonwebtoken"],
      "summary": "Session helpers for auth tokens."
    }
  ]
}
```

## Optional repo instruction

If the agent does not reliably use Compactr first, run:

```powershell
node .\skills\compactr\compactr.mjs install-instructions
```

This appends a short `.github/copilot-instructions.md` note telling Copilot to query Compactr before broad repository search.
