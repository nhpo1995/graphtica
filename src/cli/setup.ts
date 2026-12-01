import { GRAPHTICA_VERSION } from '../core/version.js';
import { agentsBlock } from '../agent/guidance.js';

const START = '<!-- graphtica:start -->';
const END = '<!-- graphtica:end -->';

/**
 * Insert or update the marked block (P3 spec §5.6, spec §15). Text outside the markers is never touched:
 * no markers → the block is appended after one blank line; markers → only what lies between them is replaced.
 * The file's line ending (CRLF or LF) is kept.
 */
export function upsertMarkedBlock(existing: string | null, block: string): string {
  if (existing === null) return block + '\n';
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const b = block.replace(/\r?\n/g, eol);
  const start = existing.indexOf(START);
  const end = start === -1 ? -1 : existing.indexOf(END, start);
  if (start !== -1 && end !== -1) return existing.slice(0, start) + b + existing.slice(end + END.length);
  const sep = existing === '' ? '' : existing.endsWith(eol) ? eol : eol + eol;
  return existing + sep + b + eol;
}

/** What `graphtica setup claude|codex` prints. */
export function setupText(agent: 'claude' | 'codex', root: string): string {
  const pkg = `graphtica@${GRAPHTICA_VERSION}`;
  if (agent === 'claude') {
    return [
      'Claude Code — install the plugin (MCP server + skill, no hooks):',
      '  /plugin install graphtica --marketplace nhpo1995/graphtica',
      '  (older Claude Code: /plugin marketplace add nhpo1995/graphtica, then /plugin install graphtica@graphtica)',
      '',
      'Or register only the MCP server:',
      `  claude mcp add graphtica -- npx -y ${pkg} mcp`,
      '',
      `Guidance block for ${root}/CLAUDE.md (\`graphtica setup claude --write\` inserts it; text outside the markers is never changed):`,
      '',
      agentsBlock(),
    ].join('\n');
  }
  return [
    'Codex — add to ~/.codex/config.toml:',
    '',
    '[mcp_servers.graphtica]',
    'command = "npx"',
    `args = ["-y", "${pkg}", "mcp"]`,
    '',
    `Guidance block for ${root}/AGENTS.md (\`graphtica setup codex --write\` inserts it; text outside the markers is never changed):`,
    '',
    agentsBlock(),
  ].join('\n');
}
