# Graphtica

Local code map for AI coding agents (Claude Code, Codex). Graphtica statically indexes a Java / Spring Boot workspace — a single repo or a parent folder holding many service repos — into a SQLite graph, writes a compact `CODEMAP.md`, and answers relationship queries (who calls what, where an endpoint is handled, what a change impacts) over MCP. Everything runs on your machine.

**Status: WIP.** See `docs/` for the design.
