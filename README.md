# Graphtica

Local code map for AI coding agents (Claude Code, Codex). Graphtica statically indexes a Java / Spring Boot workspace — a single repo or a parent folder holding many service repos — into a SQLite graph, writes a compact `CODEMAP.md`, and answers relationship queries (who calls what, where an endpoint is handled, what a change impacts, which service calls which) over MCP. Everything runs on your machine: no cloud, no LLM calls, no tokens spent on indexing.

Graphtica only **reads** your code. It writes nothing but `.graphtica/` and `CODEMAP.md` at the workspace root.

## Install

Requires Node.js ≥ 22.13. No native build, no install scripts.

```bash
npm i -g graphtica      # or run it with npx graphtica@0.3.0 …
```

The first `npx -y graphtica@0.3.0 …` downloads the package and can be slow; if your agent times out starting the MCP server, run `npm i -g graphtica` first.

## Index a workspace

Run these in the workspace root — the parent folder of your service repos, or the repo itself for a monolith:

```bash
graphtica init      # creates .graphtica/ (asks before adding it to .gitignore)
graphtica index     # builds the index and CODEMAP.md
graphtica status    # health, repos and branches, files changed since the last index
```

Every command works from any subfolder: Graphtica walks up to the nearest `.graphtica/`.

## Connect your agent

Claude Code plugin (MCP server + a skill that teaches the agent the tools; no hooks):

```
/plugin install graphtica --marketplace nhpo1995/graphtica
```

or, on older Claude Code: `/plugin marketplace add nhpo1995/graphtica` then `/plugin install graphtica@graphtica`.

Without the plugin, or for Codex:

```bash
graphtica setup claude   # Claude Code: plugin install commands or `claude mcp add …`, and a CLAUDE.md block
graphtica setup codex    # Codex: the ~/.codex/config.toml snippet and an AGENTS.md block
```

`setup` only prints. Add `--write` to insert the guidance block into `CLAUDE.md` / `AGENTS.md`: it asks first, and only ever touches the text between `<!-- graphtica:start -->` and `<!-- graphtica:end -->`.

## Keeping the map fresh

The MCP server keeps the index matching the code on disk — including edits the agent just made, edits in your IDE, and `git checkout` / `pull` — without the agent doing anything:

- **`auto` (default):** watchers only record which files changed. Before answering a tool call, the server re-indexes just those files (a few hundred ms), then answers. Nothing runs while nobody asks. `CODEMAP.md` is rewritten only when the server starts, on the `status` tool, and by `graphtica index` / `map`, so it does not churn in `git status` while you code.
- **`manual`:** the server never re-indexes on its own. When files changed since the last index, every answer starts with `⚠ N files changed since last index (…) — run \`graphtica index\``.

Choose with `graphtica mcp --freshness manual`, or `{"freshness": "manual"}` in `.graphtica/config.json`. `--no-watch` turns the watchers off (for network drives or WSL `/mnt`); the server then checks the whole workspace before each call.

## Git worktrees

The main index describes the main checkout of each repo; linked worktrees (including Claude Code's `.claude/worktrees/*`) are never part of it. A session, CLI command or subagent working inside a worktree gets an **overlay index**: the main map with that repo's files replaced by the worktree's, kept in `.graphtica/worktrees/<key>/` under the main root (nothing is written in the worktree). Paths in answers are relative to the worktree, and `status` names the overlay and its CODEMAP. Overlays of removed worktrees are deleted on the next run at the main root.

The MCP server picks the index per tool call from the `cwd` argument, else the client's MCP roots, else its start folder. Claude Code does not change its MCP roots when a session or a subagent enters a worktree, so pass `cwd` to the tools there (the bundled skill tells agents to).

## Design

See `docs/` — the design spec, plans and backlog.
