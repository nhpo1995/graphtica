import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUIDANCE_BODY, skillMarkdown, agentsBlock, serverInstructions } from '../src/agent/guidance.js';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));

describe('agent guidance (single source)', () => {
  it('the committed SKILL.md is generated from guidance.ts', () => {
    expect(fs.readFileSync(path.join(repo, 'plugin', 'skills', 'graphtica', 'SKILL.md'), 'utf8')).toBe(skillMarkdown());
  });

  it('the plugin pins the package version and has no hooks', () => {
    const mcp = fs.readFileSync(path.join(repo, 'plugin', '.mcp.json'), 'utf8');
    expect(mcp).toContain(`graphtica@${pkg.version}`);
    expect(fs.existsSync(path.join(repo, 'plugin', 'hooks'))).toBe(false);
    const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'plugin', '.claude-plugin', 'plugin.json'), 'utf8'));
    expect(manifest.name).toBe('graphtica');
    expect(manifest.version).toBe(pkg.version);
  });

  it('covers what the agent must know', () => {
    for (const s of ['status', 'CODEMAP.md', 'search', 'scope=code', 'impact', 'graphtica index', 'cwd', 'subagent', 'only reads']) {
      expect(GUIDANCE_BODY, s).toContain(s);
    }
  });

  it('says status before CODEMAP.md and never imports CODEMAP', () => {
    for (const text of [GUIDANCE_BODY, serverInstructions(), agentsBlock()]) {
      expect(text.indexOf('status')).toBeGreaterThanOrEqual(0);
      expect(text.indexOf('status')).toBeLessThan(text.indexOf('CODEMAP.md'));
      expect(text).not.toContain('@CODEMAP');
    }
  });

  it('keeps the MCP instructions short (A3)', () => {
    expect(serverInstructions().length).toBeLessThanOrEqual(600);
    expect(serverInstructions()).toContain('cwd');
  });

  it('wraps the AGENTS.md / CLAUDE.md block in markers', () => {
    const b = agentsBlock();
    expect(b.startsWith('<!-- graphtica:start -->\n')).toBe(true);
    expect(b.endsWith('\n<!-- graphtica:end -->')).toBe(true);
  });
});
