import type { Node, Tree } from 'web-tree-sitter';
import type { CallSite, ExtractedAnnotation, ExtractedRef, ExtractedSymbol, Receiver } from '../../core/types.js';
import { lastSegment, toArgValue, typeText } from './values.js';

const PRIMITIVES = new Set(['int', 'long', 'short', 'byte', 'char', 'boolean', 'float', 'double', 'void', 'var']);
const SCOPE_NODES = new Set([
  'block', 'lambda_expression', 'for_statement', 'enhanced_for_statement', 'catch_clause',
  'try_with_resources_statement', 'switch_block_statement_group', 'switch_rule',
]);
// class_body = anonymous class: its `this` and unqualified calls refer to the anonymous type, not the enclosing one
const SKIP_IN_BODY = new Set(['class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration', 'class_body', 'line_comment', 'block_comment']);

const baseType = (t: string | null): string | null => (t === null ? null : t.replace(/(\[\])+$/, ''));
const isTypeLike = (t: string): boolean => /^[A-Z]/.test(lastSegment(t));

type Scope = Map<string, string | null>;

interface Ctx {
  scopes: Scope[];
  /** fields visible from the current type chain: name → declared type */
  fields: Map<string, string | null>;
  refs: ExtractedRef[];
  src: number;
}

function lookup(ctx: Ctx, name: string): { found: boolean; type: string | null } {
  for (let i = ctx.scopes.length - 1; i >= 0; i--) {
    const s = ctx.scopes[i];
    if (s.has(name)) return { found: true, type: s.get(name) ?? null };
  }
  if (ctx.fields.has(name)) return { found: true, type: ctx.fields.get(name) ?? null };
  return { found: false, type: null };
}

/** bound to a local variable / parameter in an enclosing scope (fields excluded) */
function isLocal(ctx: Ctx, name: string): boolean {
  return ctx.scopes.some((s) => s.has(name));
}

function receiverOf(obj: Node | null, ctx: Ctx): Receiver {
  if (!obj) return { kind: 'none' };
  switch (obj.type) {
    case 'this':
      return { kind: 'this' };
    case 'super':
      return { kind: 'super' };
    case 'identifier': {
      const l = lookup(ctx, obj.text);
      // a known local/field whose type we could not infer: never fall back to a same-named field
      if (l.found) return l.type === null ? { kind: 'unknown' } : { kind: 'var', name: obj.text, declaredType: baseType(l.type) };
      return isTypeLike(obj.text) ? { kind: 'type', typeName: obj.text } : { kind: 'var', name: obj.text, declaredType: null };
    }
    case 'field_access': {
      const o = obj.childForFieldName('object');
      const f = obj.childForFieldName('field')?.text ?? '';
      if (o?.type === 'this') return { kind: 'var', name: f, declaredType: baseType(ctx.fields.get(f) ?? null) };
      const text = obj.text.replace(/\s+/g, '');
      if (isTypeLike(text) && /^[\w.]+$/.test(text)) return { kind: 'type', typeName: text };
      return { kind: 'unknown' };
    }
    case 'method_invocation':
      return { kind: 'call', call: callSiteOf(obj, ctx) };
    case 'object_creation_expression':
      return { kind: 'new', typeName: typeText(obj.childForFieldName('type')) ?? '?' };
    case 'parenthesized_expression':
      return receiverOf(obj.namedChild(0), ctx);
    case 'cast_expression':
      return { kind: 'var', name: '(cast)', declaredType: baseType(typeText(obj.childForFieldName('type'))) };
    default:
      return { kind: 'unknown' };
  }
}

function argTypeOf(n: Node, ctx: Ctx): string | null {
  switch (n.type) {
    case 'string_literal':
      return 'String';
    case 'decimal_integer_literal':
    case 'hex_integer_literal':
      return /[lL]$/.test(n.text) ? 'long' : 'int';
    case 'decimal_floating_point_literal':
      return /[fF]$/.test(n.text) ? 'float' : 'double';
    case 'true':
    case 'false':
      return 'boolean';
    case 'character_literal':
      return 'char';
    case 'identifier':
      return baseType(lookup(ctx, n.text).type);
    case 'object_creation_expression':
      return typeText(n.childForFieldName('type'));
    default:
      return null;
  }
}

function argsOf(n: Node): Node[] {
  const list = n.childForFieldName('arguments');
  return list ? list.namedChildren.filter((c): c is Node => c !== null && c.type !== 'line_comment' && c.type !== 'block_comment') : [];
}

function callSiteOf(n: Node, ctx: Ctx): CallSite {
  const args = argsOf(n);
  return {
    name: n.childForFieldName('name')?.text ?? '?',
    argCount: args.length,
    argTypes: args.map((a) => argTypeOf(a, ctx)),
    receiver: receiverOf(n.childForFieldName('object'), ctx),
  };
}

function declareParams(params: Node | null, scope: Scope): void {
  if (!params) return;
  if (params.type === 'identifier') {
    scope.set(params.text, null);
    return;
  }
  for (const p of params.namedChildren) {
    if (!p) continue;
    if (p.type === 'identifier') scope.set(p.text, null);
    else if (p.type === 'formal_parameter' || p.type === 'catch_formal_parameter') {
      const name = p.childForFieldName('name')?.text;
      const t = p.childForFieldName('type') ?? p.namedChildren.find((c): c is Node => c !== null && c.type === 'catch_type') ?? null;
      if (name) scope.set(name, typeText(t));
    } else if (p.type === 'spread_parameter') {
      const d = p.namedChildren.find((c): c is Node => c !== null && c.type === 'variable_declarator');
      const name = d?.childForFieldName('name')?.text;
      if (name) scope.set(name, null);
    }
  }
}

function walkBody(n: Node, ctx: Ctx): void {
  if (SKIP_IN_BODY.has(n.type)) return;
  const opens = SCOPE_NODES.has(n.type);
  if (opens) ctx.scopes.push(new Map());
  const scope = ctx.scopes[ctx.scopes.length - 1];

  switch (n.type) {
    case 'lambda_expression':
      declareParams(n.childForFieldName('parameters'), scope);
      break;
    case 'enhanced_for_statement': {
      const name = n.childForFieldName('name')?.text;
      if (name) scope.set(name, typeText(n.childForFieldName('type')));
      break;
    }
    case 'catch_clause':
      for (const c of n.namedChildren) {
        if (c?.type === 'catch_formal_parameter') {
          const name = c.childForFieldName('name')?.text;
          const ct = c.namedChildren.find((x): x is Node => x !== null && x.type === 'catch_type');
          if (name) scope.set(name, ct ? typeText(ct.namedChild(0)) : null);
        }
      }
      break;
    case 'method_invocation': {
      const call = callSiteOf(n, ctx);
      ctx.refs.push({ srcLocalId: ctx.src, kind: 'call', targetName: call.name, line: n.startPosition.row + 1, call, args: argsOf(n).map((a) => toArgValue(a, (x) => isLocal(ctx, x))) });
      break;
    }
    case 'object_creation_expression': {
      const tn = typeText(n.childForFieldName('type')) ?? '?';
      const args = argsOf(n);
      const call: CallSite = { name: lastSegment(tn), argCount: args.length, argTypes: args.map((a) => argTypeOf(a, ctx)), receiver: { kind: 'none' }, isNew: true };
      ctx.refs.push({ srcLocalId: ctx.src, kind: 'call', targetName: call.name, line: n.startPosition.row + 1, call, args: args.map((a) => toArgValue(a, (x) => isLocal(ctx, x))) });
      break;
    }
    default:
      break;
  }

  for (const c of n.namedChildren) if (c) walkBody(c, ctx);

  // declarations become visible after their initializer has been walked
  if (n.type === 'local_variable_declaration' || n.type === 'resource') {
    const declared = typeText(n.childForFieldName('type'));
    const decls = n.type === 'resource' ? [n] : n.childrenForFieldName('declarator').filter((d): d is Node => d !== null);
    for (const d of decls) {
      const name = d.childForFieldName('name')?.text;
      if (!name) continue;
      let t = declared;
      if (t === 'var') {
        const v = d.childForFieldName('value');
        t = v?.type === 'object_creation_expression' ? typeText(v.childForFieldName('type')) : null;
      }
      scope.set(name, t);
    }
  }
  if (opens) ctx.scopes.pop();
}

function fieldsFor(typeLocalId: number, symbols: ExtractedSymbol[]): Map<string, string | null> {
  const byId = new Map(symbols.map((s) => [s.localId, s]));
  const fields = new Map<string, string | null>();
  let cur: ExtractedSymbol | undefined = byId.get(typeLocalId);
  while (cur) {
    for (const s of symbols) if (s.parentLocalId === cur.localId && s.kind === 'field' && !fields.has(s.name)) fields.set(s.name, s.typeRef);
    cur = cur.parentLocalId === null ? undefined : byId.get(cur.parentLocalId);
  }
  return fields;
}

export function extractJavaRefs(tree: Tree, symbols: ExtractedSymbol[], annotations: ExtractedAnnotation[], nodes: Map<number, Node>): ExtractedRef[] {
  const refs: ExtractedRef[] = [];
  const typeKinds = new Set(['class', 'interface', 'enum', 'record', 'annotation']);
  const annOf = (id: number) => new Set(annotations.filter((a) => a.symbolLocalId === id).map((a) => a.name));
  const top = symbols.find((s) => s.parentLocalId === null && typeKinds.has(s.kind));

  // imports
  if (top) {
    for (const c of tree.rootNode.namedChildren) {
      if (c?.type !== 'import_declaration') continue;
      if (c.children.some((x) => x?.type === 'static' || x?.type === 'asterisk')) continue;
      const id = c.namedChildren.find((x): x is Node => x !== null && (x.type === 'scoped_identifier' || x.type === 'identifier'));
      if (id) refs.push({ srcLocalId: top.localId, kind: 'import', targetName: id.text.replace(/\s+/g, ''), line: c.startPosition.row + 1 });
    }
  }

  const pushType = (src: number, kind: ExtractedRef['kind'], t: string | null, line: number) => {
    const b = baseType(t);
    if (b === null || PRIMITIVES.has(b)) return;
    refs.push({ srcLocalId: src, kind, targetName: b, line });
  };

  for (const s of symbols) {
    const node = nodes.get(s.localId);
    if (!node) continue;
    const line = node.startPosition.row + 1;

    if (typeKinds.has(s.kind)) {
      const sup = node.childForFieldName('superclass');
      // type arguments of supertypes (e.g. JpaRepository<User, Long>) → uses_type, skipping the type's own type variables
      const typeVars = new Set<string>();
      for (const tp of node.childForFieldName('type_parameters')?.namedChildren ?? []) {
        const n = tp?.namedChildren.find((c): c is Node => c !== null && c.type === 'type_identifier');
        if (n) typeVars.add(n.text);
      }
      const pushTypeArgs = (t: Node) => {
        const args = t.namedChildren.find((c): c is Node => c !== null && c.type === 'type_arguments');
        for (const a of args?.namedChildren ?? []) {
          if (!a || a.type === 'wildcard') continue;
          const name = typeText(a);
          if (name !== null && !typeVars.has(baseType(name)!)) pushType(s.localId, 'uses_type', name, a.startPosition.row + 1);
          pushTypeArgs(a);
        }
      };
      const supType = sup?.namedChild(0) ?? null;
      if (sup) pushType(s.localId, 'extends', typeText(supType), sup.startPosition.row + 1);
      if (supType) pushTypeArgs(supType);
      const ifaces = node.childForFieldName('interfaces')
        ?? node.namedChildren.find((c): c is Node => c !== null && c.type === 'extends_interfaces') ?? null;
      if (ifaces) {
        const list = ifaces.namedChildren.find((c): c is Node => c !== null && c.type === 'type_list');
        const kind = s.kind === 'interface' ? 'extends' : 'implements';
        for (const t of list?.namedChildren ?? []) {
          if (!t) continue;
          pushType(s.localId, kind, typeText(t), t.startPosition.row + 1);
          pushTypeArgs(t);
        }
      }
      // injection
      const anns = annOf(s.localId);
      const members = symbols.filter((m) => m.parentLocalId === s.localId);
      const fields = members.filter((m) => m.kind === 'field' && !m.modifiers.includes('static'));
      const injected = new Set<string>();
      for (const f of fields) {
        const fa = annOf(f.localId);
        if ((anns.has('RequiredArgsConstructor') && f.modifiers.includes('final')) || anns.has('AllArgsConstructor') || fa.has('Autowired') || fa.has('Inject')) {
          if (f.typeRef && !injected.has(f.typeRef)) {
            injected.add(f.typeRef);
            pushType(s.localId, 'injects', f.typeRef, f.lineStart);
          }
        }
      }
      const ctors = members.filter((m) => m.kind === 'constructor');
      for (const c of ctors) {
        if (ctors.length === 1 || annOf(c.localId).has('Autowired')) {
          for (const pt of c.paramTypes ?? []) {
            if (!injected.has(pt)) {
              injected.add(pt);
              pushType(s.localId, 'injects', pt, c.lineStart);
            }
          }
        }
      }
      continue;
    }

    const owner = s.parentLocalId;
    const fields = owner === null ? new Map<string, string | null>() : fieldsFor(owner, symbols);

    if (s.kind === 'field') {
      pushType(s.localId, 'uses_type', s.typeRef, s.lineStart);
      for (const d of node.childrenForFieldName('declarator')) {
        if (!d || d.childForFieldName('name')?.text !== s.name) continue;
        const v = d.childForFieldName('value');
        if (v) walkBody(v, { scopes: [new Map()], fields, refs, src: s.localId });
      }
      continue;
    }

    // method / constructor
    pushType(s.localId, 'uses_type', s.typeRef, line);
    for (const pt of s.paramTypes ?? []) pushType(s.localId, 'uses_type', pt, line);
    const params: Scope = new Map();
    declareParams(node.childForFieldName('parameters'), params);
    const body = node.childForFieldName('body');
    if (body) walkBody(body, { scopes: [params], fields, refs, src: s.localId });
  }
  return refs;
}
