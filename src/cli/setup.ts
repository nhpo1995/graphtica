import { GRAPHTICA_VERSION } from '../core/version.js';
import { agentsBlock } from '../agent/guidance.js';

const START = '<!-- graphtica:start -->';
const END = '<!-- graphtica:end -->';

/**
 * Insert or update the marked block (P3 spec §5.6, spec §15). Text outside the markers is never touched:
 * no markers → the block is appended after one blank line; markers → only what lies between them is replaced.
 * The file's line ending (CRLF or LF) is kept. Markers count only on a line of their own; a lone, duplicated or
 * reversed marker throws instead of guessing which text to replace (team files must never lose text).
 */
export function upsertMarkedBlock(existing: string | null, block: string): string {
  if (existing === null) return block + '\n';
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const b = block.replace(/\r?\n/g, eol);
  const starts: number[] = [];
  const ends: number[] = []; // offset just after the END text
  let offset = 0;
  for (const line of existing.split('\n')) {
    const t = line.replace(/\r$/, '').trim();
    if (t === START) starts.push(offset);
    if (t === END) ends.push(offset + line.indexOf(END) + END.length);
    offset += line.length + 1;
  }
  if (starts.length === 0 && ends.length === 0) {
    const sep = existing === '' ? '' : existing.endsWith(eol) ? eol : eol + eol;
    return existing + sep + b + eol;
  }
  if (starts.length !== 1 || ends.length !== 1 || ends[0] < starts[0]) {
    throw new Error(`the ${START} / ${END} markers are incomplete or duplicated; fix them by hand, then rerun`);
  }
  return existing.slice(0, starts[0]) + b + existing.slice(ends[0]);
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
