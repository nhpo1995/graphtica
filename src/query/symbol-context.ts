import type { Store } from '../core/store/store.js';
import type { ArgValue } from '../core/types.js';
import { compactSignature, loc } from '../core/format.js';
import { oneSymbol, symById } from './common.js';
import { directCallees, directCallers } from './call-graph.js';

const SECTION_LIMIT = 10;

function argText(v: ArgValue): string {
  switch (v.kind) {
    case 'string': return JSON.stringify(v.value);
    case 'number': return String(v.value);
    case 'bool': return String(v.value);
    case 'name': return v.name;
    case 'class': return `${v.typeName}.class`;
    case 'array': return `{${v.items.map(argText).join(', ')}}`;
    case 'concat': return v.parts.map(argText).join(' + ');
    default: return '?';
  }
}

export function symbolContext(store: Store, q: { symbol: string }): string {
  const s = oneSymbol(store, q.symbol);
  if (typeof s === 'string') return s;
  const out: string[] = ['Definition', `  ${s.kind} ${s.fqn}  ${loc(s.path, s.line)}`, `  ${compactSignature(s.signature)}`];
  if (s.doc) out.push('Doc', `  ${s.doc}`);

  const anns = store.db.prepare('SELECT name, args_json FROM annotations WHERE symbol_id = ?').all(s.id) as { name: string; args_json: string }[];
  if (anns.length) {
    out.push('Annotations');
    for (const a of anns) {
      const args = Object.entries(JSON.parse(a.args_json) as Record<string, ArgValue>);
      const text = args.length === 0 ? '' : args.length === 1 && args[0][0] === 'value' ? `(${argText(args[0][1])})` : `(${args.map(([k, v]) => `${k}=${argText(v)}`).join(', ')})`;
      out.push(`  @${a.name}${text}`);
    }
  }

  const list = (title: string, ids: { id: number; confidence?: number; via?: string | null }[]) => {
    if (!ids.length) return;
    out.push(title);
    for (const e of ids.slice(0, SECTION_LIMIT)) {
      const t = symById(store, e.id);
      if (t) out.push(`  ${(e.confidence ?? 1) < 1 ? '~' : ''}${t.fqn}  ${loc(t.path, t.line)}${e.via ? ` (via ${e.via})` : ''}`);
    }
    if (ids.length > SECTION_LIMIT) out.push(`  … ${ids.length - SECTION_LIMIT} more`);
  };

  const isType = ['class', 'interface', 'enum', 'record', 'annotation'].includes(s.kind);
  if (isType) {
    list('Extends / implements', store.db.prepare("SELECT target_id AS id, confidence FROM refs WHERE src_id = ? AND kind IN ('extends','implements') AND target_id IS NOT NULL").all(s.id) as { id: number; confidence: number }[]);
    list('Implemented by', store.db.prepare("SELECT src_id AS id FROM refs WHERE target_id = ? AND kind IN ('extends','implements') ORDER BY src_id").all(s.id) as { id: number }[]);
    list('Injected into', store.db.prepare("SELECT src_id AS id FROM refs WHERE target_id = ? AND kind = 'injects' ORDER BY src_id").all(s.id) as { id: number }[]);
    list('Members', store.db.prepare("SELECT id FROM symbols WHERE parent_id = ? AND kind IN ('method','constructor') ORDER BY rank DESC, line_start").all(s.id) as { id: number }[]);
  } else {
    list('Overrides', store.db.prepare("SELECT target_id AS id FROM refs WHERE src_id = ? AND kind = 'overrides' AND target_id IS NOT NULL").all(s.id) as { id: number }[]);
    list('Implemented by', store.db.prepare("SELECT src_id AS id FROM refs WHERE target_id = ? AND kind = 'overrides' ORDER BY src_id").all(s.id) as { id: number }[]);
    list('Callers', directCallers(store, s.id));
    list('Callees', directCallees(store, s.id));
  }
  return out.join('\n');
}
