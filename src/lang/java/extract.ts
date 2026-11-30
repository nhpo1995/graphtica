import type { Node, Tree } from 'web-tree-sitter';
import type {
  ArgValue, Extracted, ExtractedAnnotation, ExtractedConstant, ExtractedSymbol, FileContext, SymbolKind,
} from '../../core/types.js';
import { argValueToConst, lastSegment, toArgValue, typeText } from './values.js';

const TYPE_DECLS: Record<string, SymbolKind> = {
  class_declaration: 'class',
  interface_declaration: 'interface',
  enum_declaration: 'enum',
  record_declaration: 'record',
  annotation_type_declaration: 'annotation',
};

const isAnnotation = (n: Node): boolean => n.type === 'annotation' || n.type === 'marker_annotation';
const isComment = (n: Node): boolean => n.type === 'line_comment' || n.type === 'block_comment';

export function modifiersNode(decl: Node): Node | null {
  return decl.namedChildren.find((c): c is Node => c !== null && c.type === 'modifiers') ?? null;
}

export function annotationNodes(decl: Node): Node[] {
  const mods = modifiersNode(decl);
  return mods ? mods.namedChildren.filter((c): c is Node => c !== null && isAnnotation(c)) : [];
}

export function annotationName(a: Node): string {
  return lastSegment(a.childForFieldName('name')?.text ?? '');
}

function modifierWords(decl: Node): string[] {
  const mods = modifiersNode(decl);
  if (!mods) return [];
  return mods.children.filter((c): c is Node => c !== null && !isAnnotation(c) && !isComment(c)).map((c) => c.text);
}

function annotationArgs(a: Node): Record<string, ArgValue> {
  const args: Record<string, ArgValue> = {};
  const list = a.childForFieldName('arguments');
  if (!list) return args;
  for (const c of list.namedChildren) {
    if (!c || isComment(c)) continue;
    if (c.type === 'element_value_pair') {
      const key = c.childForFieldName('key')?.text ?? 'value';
      args[key] = toArgValue(c.childForFieldName('value'));
    } else {
      args.value = toArgValue(c);
    }
  }
  return args;
}

function javadoc(decl: Node): string | null {
  const prev = decl.previousNamedSibling;
  if (!prev || prev.type !== 'block_comment' || !prev.text.startsWith('/**')) return null;
  const body = prev.text
    .replace(/^\/\*\*/, '')
    .replace(/\*\/$/, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\*\s?/, '').trim())
    .filter((l) => l !== '' && !l.startsWith('@'))
    .join(' ')
    .trim();
  if (body === '') return null;
  const m = body.match(/^(.*?\.)(\s|$)/);
  return (m ? m[1] : body).trim();
}

function signatureOf(decl: Node, body: Node | null): string {
  let t = decl.text;
  if (body && t.endsWith(body.text)) t = t.slice(0, t.length - body.text.length);
  for (const a of annotationNodes(decl)) t = t.replace(a.text, '');
  for (const c of decl.descendantsOfType(['line_comment', 'block_comment'])) if (c) t = t.replace(c.text, '');
  return t.replace(/\s+/g, ' ').replace(/[;{]\s*$/, '').trim();
}

function paramTypes(decl: Node): string[] {
  const params = decl.childForFieldName('parameters');
  if (!params) return [];
  const out: string[] = [];
  for (const p of params.namedChildren) {
    if (!p) continue;
    if (p.type === 'formal_parameter') out.push(typeText(p.childForFieldName('type')) ?? '?');
    else if (p.type === 'spread_parameter') {
      const t = p.namedChildren.find((c): c is Node => c !== null && !isAnnotation(c) && c.type !== 'modifiers' && c.type !== 'variable_declarator');
      out.push(`${typeText(t ?? null) ?? '?'}[]`);
    }
  }
  return out;
}

export function extractContext(root: Node): FileContext {
  const ctx: FileContext = { packageName: '', singleImports: {}, wildcardImports: [], staticImports: [] };
  for (const c of root.namedChildren) {
    if (!c) continue;
    if (c.type === 'package_declaration') {
      const id = c.namedChildren.find((n): n is Node => n !== null && (n.type === 'scoped_identifier' || n.type === 'identifier'));
      ctx.packageName = id?.text.replace(/\s+/g, '') ?? '';
    } else if (c.type === 'import_declaration') {
      const isStatic = c.children.some((n) => n?.type === 'static');
      const isWildcard = c.children.some((n) => n?.type === 'asterisk');
      const id = c.namedChildren.find((n): n is Node => n !== null && (n.type === 'scoped_identifier' || n.type === 'identifier'));
      if (!id) continue;
      const name = id.text.replace(/\s+/g, '');
      if (isStatic) ctx.staticImports.push(isWildcard ? `${name}.*` : name);
      else if (isWildcard) ctx.wildcardImports.push(name);
      else ctx.singleImports[lastSegment(name)] = name;
    }
  }
  return ctx;
}

export interface SymbolExtraction extends Omit<Extracted, 'refs' | 'comments'> {
  /** localId → declaration node (for refs extraction) */
  nodes: Map<number, Node>;
}

export function extractJavaSymbols(_relPath: string, _source: string, tree: Tree): SymbolExtraction {
  const root = tree.rootNode;
  const context = extractContext(root);
  const symbols: ExtractedSymbol[] = [];
  const annotations: ExtractedAnnotation[] = [];
  const constants: ExtractedConstant[] = [];
  const nodes = new Map<number, Node>();
  let next = 1;

  const add = (decl: Node, s: Omit<ExtractedSymbol, 'localId' | 'modifiers' | 'lineStart' | 'lineEnd' | 'doc'>): ExtractedSymbol => {
    const sym: ExtractedSymbol = {
      ...s,
      localId: next++,
      modifiers: modifierWords(decl),
      lineStart: decl.startPosition.row + 1,
      lineEnd: decl.endPosition.row + 1,
      doc: javadoc(decl),
    };
    symbols.push(sym);
    nodes.set(sym.localId, decl);
    for (const a of annotationNodes(decl)) annotations.push({ symbolLocalId: sym.localId, name: annotationName(a), args: annotationArgs(a) });
    return sym;
  };

  const visitType = (decl: Node, kind: SymbolKind, outerFqn: string | null, parent: number | null): void => {
    const name = decl.childForFieldName('name')?.text ?? '?';
    const fqn = outerFqn ? `${outerFqn}.${name}` : context.packageName ? `${context.packageName}.${name}` : name;
    const body = decl.childForFieldName('body');
    const type = add(decl, { parentLocalId: parent, kind, name, fqn, signature: signatureOf(decl, body), typeRef: null, paramTypes: null });
    if (!body) return;
    const members: Node[] = [];
    for (const c of body.namedChildren) {
      if (!c) continue;
      if (c.type === 'enum_body_declarations') members.push(...c.namedChildren.filter((m): m is Node => m !== null));
      else members.push(c);
    }
    for (const m of members) {
      const tk = TYPE_DECLS[m.type];
      if (tk) {
        visitType(m, tk, fqn, type.localId);
      } else if (m.type === 'method_declaration' || m.type === 'constructor_declaration' || m.type === 'compact_constructor_declaration') {
        const isCtor = m.type !== 'method_declaration';
        const mname = isCtor ? name : m.childForFieldName('name')?.text ?? '?';
        const pts = m.type === 'compact_constructor_declaration' ? [] : paramTypes(m);
        const rt = isCtor ? null : typeText(m.childForFieldName('type'));
        add(m, {
          parentLocalId: type.localId,
          kind: isCtor ? 'constructor' : 'method',
          name: mname,
          fqn: `${fqn}#${mname}(${pts.map(lastSegment).join(',')})`,
          signature: signatureOf(m, m.childForFieldName('body')),
          typeRef: rt === 'void' ? null : rt,
          paramTypes: pts,
        });
      } else if (m.type === 'field_declaration' || m.type === 'constant_declaration') {
        const ft = typeText(m.childForFieldName('type'));
        const words = modifierWords(m);
        const valueAnn = annotationNodes(m).find((a) => annotationName(a) === 'Value');
        for (const d of m.childrenForFieldName('declarator')) {
          if (!d) continue;
          const fname = d.childForFieldName('name')?.text ?? '?';
          const sym = add(m, { parentLocalId: type.localId, kind: 'field', name: fname, fqn: `${fqn}#${fname}`, signature: signatureOf(m, null), typeRef: ft, paramTypes: null });
          sym.lineStart = d.startPosition.row + 1;
          const valueNode = d.childForFieldName('value');
          const isConst = (words.includes('static') && words.includes('final')) || kind === 'interface';
          if (valueAnn) {
            const v = annotationArgs(valueAnn).value;
            constants.push({ symbolLocalId: sym.localId, value: null, valueExpr: v?.kind === 'string' ? v.value : valueAnn.text });
          } else if (isConst && valueNode) {
            const v = argValueToConst(toArgValue(valueNode));
            constants.push({ symbolLocalId: sym.localId, value: v, valueExpr: v === null ? valueNode.text : null });
          }
        }
      }
    }
  };

  for (const c of root.namedChildren) {
    if (!c) continue;
    const tk = TYPE_DECLS[c.type];
    if (tk) visitType(c, tk, null, null);
  }

  return { context, symbols, annotations, constants, parseOk: !root.hasError, nodes };
}
