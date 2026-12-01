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

describe('upsertMarkedBlock', () => {
  const block = '<!-- graphtica:start -->\nnew text\n<!-- graphtica:end -->';
  it('creates a file holding only the block', async () => {
    const { upsertMarkedBlock } = await import('../src/cli/setup.js');
    expect(upsertMarkedBlock(null, block)).toBe(block + '\n');
  });
  it('appends after a blank line and keeps the team text byte for byte', async () => {
    const { upsertMarkedBlock } = await import('../src/cli/setup.js');
    expect(upsertMarkedBlock('# Team rules\nbe nice\n', block)).toBe('# Team rules\nbe nice\n\n' + block + '\n');
    expect(upsertMarkedBlock('no newline', block)).toBe('no newline\n\n' + block + '\n');
  });
  it('replaces only the text between the markers, keeping CRLF', async () => {
    const { upsertMarkedBlock } = await import('../src/cli/setup.js');
    const before = 'A\r\n<!-- graphtica:start -->\r\nold\r\n<!-- graphtica:end -->\r\nB\r\n';
    expect(upsertMarkedBlock(before, block)).toBe('A\r\n<!-- graphtica:start -->\r\nnew text\r\n<!-- graphtica:end -->\r\nB\r\n');
  });
  it('is idempotent', async () => {
    const { upsertMarkedBlock } = await import('../src/cli/setup.js');
    const once = upsertMarkedBlock('# Team\n', block);
    expect(upsertMarkedBlock(once, block)).toBe(once);
  });
});

describe('setup texts', () => {
  it('claude: plugin install, claude mcp add, and the CLAUDE.md block', async () => {
    const { setupText } = await import('../src/cli/setup.js');
    const t = setupText('claude', '/ws');
    expect(t).toContain('/plugin install graphtica');
    expect(t).toContain(`claude mcp add graphtica -- npx -y graphtica@${pkg.version} mcp`);
    expect(t).toContain(agentsBlock());
    expect(t).toContain('CLAUDE.md');
  });
  it('codex: config.toml snippet and the AGENTS.md block', async () => {
    const { setupText } = await import('../src/cli/setup.js');
    const t = setupText('codex', '/ws');
    expect(t).toContain('[mcp_servers.graphtica]');
    expect(t).toContain(`args = ["-y", "graphtica@${pkg.version}", "mcp"]`);
    expect(t).toContain(agentsBlock());
    expect(t).toContain('AGENTS.md');
  });
});

describe('graphtica setup CLI', () => {
  const run = async (args: string[], cwd: string) => {
    const { spawnSync } = await import('node:child_process');
    const { pathToFileURL } = await import('node:url');
    const tsx = pathToFileURL(path.join(repo, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
    return spawnSync(process.execPath, ['--import', tsx, path.join(repo, 'src', 'cli', 'index.ts'), ...args], { cwd, encoding: 'utf8' });
  };
  it('prints only, unless --write --yes', { timeout: 30000 }, async () => {
    const { tmpDir } = await import('./helpers.js');
    const ws = tmpDir();
    fs.mkdirSync(path.join(ws, '.graphtica'));
    const p = await run(['setup', 'codex'], ws);
    expect(p.status, p.stderr).toBe(0);
    expect(p.stdout).toContain('[mcp_servers.graphtica]');
    expect(fs.existsSync(path.join(ws, 'AGENTS.md'))).toBe(false);
    const noTty = await run(['setup', 'codex', '--write'], ws);
    expect(noTty.status).toBe(0);
    expect(noTty.stdout + noTty.stderr).toContain('--yes');
    expect(fs.existsSync(path.join(ws, 'AGENTS.md'))).toBe(false);
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# Team\n');
    const w = await run(['setup', 'codex', '--write', '--yes'], ws);
    expect(w.status, w.stderr).toBe(0);
    expect(fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8')).toBe('# Team\n\n' + agentsBlock() + '\n');
  });
});

describe('upsertMarkedBlock never deletes team text (review M1)', () => {
  const block = '<!-- graphtica:start -->\nnew\n<!-- graphtica:end -->';
  it('refuses a start marker without an end marker', async () => {
    const { upsertMarkedBlock } = await import('../src/cli/setup.js');
    expect(() => upsertMarkedBlock('a\n<!-- graphtica:start -->\nteam text\n', block)).toThrow(/markers/);
  });
  it('refuses duplicated or reversed markers', async () => {
    const { upsertMarkedBlock } = await import('../src/cli/setup.js');
    expect(() => upsertMarkedBlock('<!-- graphtica:start -->\n<!-- graphtica:end -->\nteam\n<!-- graphtica:start -->\n<!-- graphtica:end -->\n', block)).toThrow(/markers/);
    expect(() => upsertMarkedBlock('<!-- graphtica:end -->\nteam\n<!-- graphtica:start -->\n', block)).toThrow(/markers/);
  });
  it('ignores marker text quoted inside a line', async () => {
    const { upsertMarkedBlock } = await import('../src/cli/setup.js');
    const team = 'Docs mention `<!-- graphtica:start -->` and `<!-- graphtica:end -->` inline.\n';
    expect(upsertMarkedBlock(team, block)).toBe(team + '\n' + block + '\n');
  });
  it('the CLI exits with an error and leaves the file untouched', { timeout: 30000 }, async () => {
    const { spawnSync } = await import('node:child_process');
    const { pathToFileURL } = await import('node:url');
    const { tmpDir } = await import('./helpers.js');
    const ws = tmpDir();
    fs.mkdirSync(path.join(ws, '.graphtica'));
    const before = '# Team\n<!-- graphtica:start -->\nkeep me\n';
    fs.writeFileSync(path.join(ws, 'AGENTS.md'), before);
    const tsx = pathToFileURL(path.join(repo, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
    const r = spawnSync(process.execPath, ['--import', tsx, path.join(repo, 'src', 'cli', 'index.ts'), 'setup', 'codex', '--write', '--yes'], { cwd: ws, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('markers');
    expect(fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8')).toBe(before);
  });
});
