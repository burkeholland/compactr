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
node .\skills\compactr\compactr.mjs status
```

The plugin also contributes hooks:

- `sessionStart`: bounded incremental refresh, with background fallback.
- `postToolUse`: best-effort async refresh after file mutation tools.

## Optional instruction

If Copilot does not reliably use Compactr before broad search, run:

```powershell
node .\skills\compactr\compactr.mjs install-instructions
```

This appends a short `.github/copilot-instructions.md` reminder to query Compactr before broad repository search.
