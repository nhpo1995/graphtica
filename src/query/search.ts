import fs from 'node:fs';
import type { Store } from '../core/store/store.js';
import { diskPath, toWorkspace, type Workspace } from '../core/workspace.js';
import { truncate } from '../core/format.js';
import { DEFAULT_LIMIT } from './common.js';

type Scope = 'code' | 'comment' | 'all';
interface CommentRange { line_start: number; line_end: number; col_start: number; col_end: number; kind: string }

const LABEL: Record<string, string> = { doc: 'doc', commented_code: 'commented_code', todo: 'todo', line: 'comment', block: 'comment' };

export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function labelAt(ranges: CommentRange[], line: number, col: number): string {
  for (const r of ranges) {
    if (line < r.line_start || line > r.line_end) continue;
    if (line === r.line_start && col < r.col_start) continue;
    if (line === r.line_end && col >= r.col_end) continue;
    return LABEL[r.kind] ?? 'comment';
  }
  return 'code';
}

export function search(target: string | Workspace, store: Store, q: { query: string; regex?: boolean; scope?: Scope; glob?: string; limit?: number; offset?: number }): string {
  const scope = q.scope ?? 'code';
  let re: RegExp;
  try {
    re = q.regex ? new RegExp(q.query, 'g') : new RegExp(q.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
  } catch (e) {
    return `Invalid regex: ${(e as Error).message}`;
  }
  const ws = toWorkspace(target);
  const globRe = q.glob ? globToRegExp(q.glob) : null;
  const files = store.db.prepare('SELECT id, path FROM files ORDER BY generated, path').all() as { id: number; path: string }[];
  const commentsOf = store.db.prepare('SELECT line_start, line_end, col_start, col_end, kind FROM comments WHERE file_id = ?');
  const results: string[] = [];
  for (const f of files) {
    const shown = store.view.show(f.path);
    // a glob may be written relative to the worktree or to the root
    if (globRe && !globRe.test(f.path) && !globRe.test(shown)) continue;
    let text: string;
    try {
      text = fs.readFileSync(diskPath(ws, f.path), 'utf8');
    } catch {
      continue;
    }
    re.lastIndex = 0;
    if (!re.test(text)) continue;
    const ranges = commentsOf.all(f.id) as unknown as CommentRange[];
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      let label: string | null = null;
      while ((m = re.exec(lines[i])) !== null) {
        const l = labelAt(ranges, i + 1, m.index + 1);
        const keep = scope === 'all' || (scope === 'code' ? l === 'code' : l !== 'code');
        if (keep) {
          label = l;
          break;
        }
        if (m[0].length === 0) re.lastIndex++;
      }
      if (label !== null) results.push(`${shown}:${i + 1}  [${label}]  ${lines[i].trim().slice(0, 200)}`);
    }
  }
  if (results.length === 0) return 'No matches.';
  return truncate(results, q.limit ?? DEFAULT_LIMIT, q.offset ?? 0).join('\n');
}
