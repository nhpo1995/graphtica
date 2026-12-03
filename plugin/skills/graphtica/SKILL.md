---
name: graphtica
description: Use when working in a Java / Spring Boot workspace indexed by Graphtica (a .graphtica/ folder or graphtica MCP tools are present) — to find symbols, endpoints, callers, cross-service calls and the impact of a change before reading or grepping code.
---

# Graphtica: code map for this workspace

Graphtica indexes this Java / Spring workspace and answers relationship questions over MCP. It only reads code; it never edits it. Indexing runs inside the MCP server and costs no tokens.

## Start of a session
1. Call `status` once. It refreshes the map and shows repos, branches and whether anything is pending.
2. Then read the `CODEMAP.md` that `status` names (`codemap:` line, or the workspace root): services, endpoints and the most-referenced classes.

## Before reading or grepping code
- `find_symbol` to locate a class or method; `symbol_context` for its definition, callers and callees.
- `endpoint` for "where is `POST /orders` handled" and its call chain across services.
- `callers` / `callees` for who calls what; `service_map` / `module_overview` for the big picture.
- `search` with `scope=code` instead of grep when looking inside code (skips comments and commented-out code).
- Plain grep is still right for text, config and non-Java files.

## After editing
- Run `impact` on the file or symbol you changed: it lists the endpoints, listeners and services that depend on it.

## Freshness
- Default (`auto`): every tool answer already reflects the files on disk, including your own edits. Nothing to do.
- A first line `⚠ N files changed since last index … run graphtica index` (manual mode): run `graphtica index` (or `npx graphtica@0.3.0 index`) before trusting the answer.
- A first line `⚠ index is updating`: retry shortly.

## Git worktrees and subagents
- Working inside a git worktree (for example a subagent with `isolation: worktree`): pass `cwd` = your working folder on every Graphtica tool call. Answers then come from the worktree's own map (paths relative to the worktree), and `status` names its CODEMAP.
- After switching into a worktree, call `status` again.
- When you hand code work to a subagent, put this rule in its prompt: "use the graphtica tools before grep or reading files; pass cwd if you work in a worktree".
- Broad exploration that needs many tool calls can be delegated to a subagent to keep your context small.
