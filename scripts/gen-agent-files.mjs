// Generates the committed agent files from src/agent/guidance.ts (built to dist/) so they never drift (P3 spec §5.6).
import fs from 'node:fs';
import { skillMarkdown } from '../dist/agent/guidance.js';

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const description = 'Local code map for Java / Spring workspaces: find symbols, endpoints, callers, cross-service calls and change impact over MCP.';
const json = (v) => JSON.stringify(v, null, 2) + '\n';

fs.mkdirSync('plugin/.claude-plugin', { recursive: true });
fs.mkdirSync('plugin/skills/graphtica', { recursive: true });
fs.mkdirSync('.claude-plugin', { recursive: true });
fs.writeFileSync('plugin/skills/graphtica/SKILL.md', skillMarkdown());
fs.writeFileSync('plugin/.claude-plugin/plugin.json', json({
  name: 'graphtica', version: pkg.version, description, author: { name: 'Graphtica contributors' },
}));
// pinned so plugin and CLI versions match; no hooks (P3 spec §4.2)
fs.writeFileSync('plugin/.mcp.json', json({ mcpServers: { graphtica: { command: 'npx', args: ['-y', `graphtica@${pkg.version}`, 'mcp'] } } }));
fs.writeFileSync('.claude-plugin/marketplace.json', json({
  name: 'graphtica', description: 'Graphtica: local code map for AI coding agents', owner: { name: 'Graphtica contributors' },
  plugins: [{ name: 'graphtica', source: './plugin', description }],
}));
