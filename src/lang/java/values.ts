import type { Node } from 'web-tree-sitter';
import type { ArgValue } from '../../core/types.js';

/** Strip generics, annotations and whitespace from a type as written: `List<User>` → `List`, `int...` handled by caller. */
export function typeText(node: Node | null): string | null {
  if (!node) return null;
  let t = node.text;
  let prev;
  do {
    prev = t;
    t = t.replace(/<[^<>]*>/g, '');
  } while (t !== prev);
  t = t.replace(/@[\w.]+(\([^)]*\))?/g, '').replace(/\s+/g, '');
  return t === '' ? null : t;
}

export const lastSegment = (t: string): string => {
  const i = t.lastIndexOf('.');
  return i < 0 ? t : t.slice(i + 1);
};

function stringLiteral(node: Node): string {
  const t = node.text;
  if (t.startsWith('"""')) return t.slice(3, -3);
  return t.slice(1, -1).replace(/\\(.)/g, (_m, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c));
}

/** isLocal: names bound to a local variable or parameter at this point — their runtime value is unknown (never a same-named field). */
export function toArgValue(node: Node | null, isLocal?: (name: string) => boolean): ArgValue {
  const rec = (n: Node | null): ArgValue => toArgValue(n, isLocal);
  if (!node) return { kind: 'unknown' };
  switch (node.type) {
    case 'string_literal':
      return { kind: 'string', value: stringLiteral(node) };
    case 'decimal_integer_literal':
    case 'hex_integer_literal':
    case 'decimal_floating_point_literal': {
      const n = Number(node.text.replace(/[lLfFdD_]/g, ''));
      return Number.isNaN(n) ? { kind: 'unknown' } : { kind: 'number', value: n };
    }
    case 'true':
      return { kind: 'bool', value: true };
    case 'false':
      return { kind: 'bool', value: false };
    case 'identifier':
      if (isLocal?.(node.text)) return { kind: 'unknown' };
      return { kind: 'name', name: node.text };
    case 'field_access':
    case 'scoped_identifier':
      return { kind: 'name', name: node.text.replace(/\s+/g, '') };
    case 'class_literal':
      return { kind: 'class', typeName: typeText(node.namedChild(0)) ?? node.text };
    case 'parenthesized_expression':
      return rec(node.namedChild(0));
    case 'element_value_array_initializer':
    case 'array_initializer':
      return { kind: 'array', items: node.namedChildren.filter((c): c is Node => c !== null && c.type !== 'line_comment' && c.type !== 'block_comment').map(rec) };
    case 'binary_expression': {
      if (node.childForFieldName('operator')?.text !== '+') return { kind: 'unknown' };
      const parts = [rec(node.childForFieldName('left')), rec(node.childForFieldName('right'))]
        .flatMap((p) => (p.kind === 'concat' ? p.parts : [p]));
      if (parts.every((p) => p.kind === 'string' || p.kind === 'number')) {
        return { kind: 'string', value: parts.map((p) => (p.kind === 'string' ? p.value : String((p as { value: number }).value))).join('') };
      }
      return { kind: 'concat', parts };
    }
    default:
      return { kind: 'unknown' };
  }
}

export function argValueToConst(v: ArgValue): string | null {
  if (v.kind === 'string') return v.value;
  if (v.kind === 'number') return String(v.value);
  if (v.kind === 'bool') return String(v.value);
  return null;
}
