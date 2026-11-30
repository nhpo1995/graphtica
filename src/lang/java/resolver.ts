import type {
  CallSite, FileContext, IndexedSymbol, Receiver, ResolveInput, ResolveOutput, Resolver, SymbolIndex,
} from '../../core/types.js';
import { TYPE_KINDS } from '../../core/symbol-index.js';

const JAVA_LANG = new Set([
  'Object', 'String', 'StringBuilder', 'StringBuffer', 'CharSequence', 'Integer', 'Long', 'Short', 'Byte', 'Double', 'Float',
  'Boolean', 'Character', 'Number', 'Math', 'System', 'Thread', 'Runnable', 'Iterable', 'Comparable', 'Class', 'Enum', 'Record',
  'Void', 'Exception', 'RuntimeException', 'Error', 'Throwable', 'IllegalArgumentException', 'IllegalStateException',
  'NullPointerException', 'UnsupportedOperationException', 'Override', 'Deprecated', 'FunctionalInterface', 'SuppressWarnings',
  'AutoCloseable', 'Cloneable', 'Process', 'Runtime', 'ThreadLocal', 'InterruptedException', 'ClassCastException',
  'IndexOutOfBoundsException', 'ArithmeticException', 'SafeVarargs',
]);
const BOXING: Record<string, string> = { int: 'Integer', long: 'Long', boolean: 'Boolean', double: 'Double', float: 'Float', char: 'Character', short: 'Short', byte: 'Byte' };

const simple = (t: string): string => t.slice(t.lastIndexOf('.') + 1);
const strip = (t: string): string => t.replace(/(\[\])+$/, '');

interface TypeResult { ids: number[]; fqn: string | null }
const NONE: TypeResult = { ids: [], fqn: null };

/** JDK value types whose identity we can compare reliably (no project subtypes possible). */
const VALUE_TYPES = new Set(['String', ...Object.keys(BOXING), ...Object.values(BOXING)]);
const box = (t: string): string => BOXING[t] ?? t;

/** exact: same type; unknown: can't tell (subtypes, generics, unknown arg); mismatch: definitely incompatible. */
function argMatch(arg: string | null, param: string): 'exact' | 'unknown' | 'mismatch' {
  if (arg === null) return 'unknown';
  const a = box(simple(arg));
  const p = box(simple(param));
  if (a === p) return 'exact';
  if (VALUE_TYPES.has(a) && VALUE_TYPES.has(p)) return 'mismatch';
  if (a === 'String' && p !== 'Object' && p !== 'CharSequence' && p !== 'Comparable' && p !== 'Serializable') return 'mismatch';
  return 'unknown';
}

export class JavaResolver implements Resolver {
  constructor(private readonly index: SymbolIndex) {}

  resolve(input: ResolveInput): ResolveOutput {
    const out: ResolveOutput = { refId: input.refId, targets: [], receiverType: null };
    if (input.kind === 'call') {
      if (!input.call) return out;
      const r = this.resolveCall(input.call, input.src, input.context);
      out.targets = r.targets;
      out.receiverType = r.receiverType;
      return out;
    }
    if (input.kind === 'overrides') return out;
    const t = input.kind === 'import'
      ? this.found(this.index.typesByFqn(input.targetName), input.src, input.targetName)
      : this.resolveType(input.targetName, input.context, input.src);
    out.targets = this.split(t.ids);
    if (t.ids.length === 0) out.receiverType = t.fqn;
    return out;
  }

  // ---- types -------------------------------------------------------------

  private enclosingTypes(sym: IndexedSymbol): IndexedSymbol[] {
    const chain: IndexedSymbol[] = [];
    let cur: IndexedSymbol | undefined = sym;
    while (cur) {
      if (TYPE_KINDS.has(cur.kind)) chain.push(cur);
      cur = cur.parentId === null ? undefined : this.index.byId(cur.parentId);
    }
    return chain;
  }

  private prefer(cands: IndexedSymbol[], from: IndexedSymbol): IndexedSymbol[] {
    if (cands.length <= 1 || from.moduleId === null) return cands;
    const same = cands.filter((c) => c.moduleId === from.moduleId);
    if (same.length) return same;
    const deps = new Set(this.index.moduleDeps(from.moduleId));
    const viaDeps = cands.filter((c) => c.moduleId !== null && deps.has(c.moduleId));
    return viaDeps.length ? viaDeps : cands;
  }

  private found(cands: IndexedSymbol[], from: IndexedSymbol, fqn: string): TypeResult {
    return { ids: this.prefer(cands, from).map((c) => c.id), fqn };
  }

  resolveType(name: string, ctx: FileContext, from: IndexedSymbol): TypeResult {
    const n = strip(name);
    if (n.includes('.')) {
      const head = n.slice(0, n.indexOf('.'));
      const rest = n.slice(n.indexOf('.') + 1);
      const h = /^[A-Z]/.test(head) ? this.resolveType(head, ctx, from) : NONE;
      if (h.fqn !== null) {
        const nested = this.index.typesByFqn(`${h.fqn}.${rest}`);
        return nested.length ? this.found(nested, from, `${h.fqn}.${rest}`) : { ids: [], fqn: `${h.fqn}.${rest}` };
      }
      const direct = this.index.typesByFqn(n);
      return direct.length ? this.found(direct, from, n) : { ids: [], fqn: n };
    }
    for (const t of this.enclosingTypes(from)) {
      if (t.name === n) return this.found(this.index.typesByFqn(t.fqn), from, t.fqn);
      const nested = this.index.typesByFqn(`${t.fqn}.${n}`);
      if (nested.length) return this.found(nested, from, `${t.fqn}.${n}`);
    }
    const imp = ctx.singleImports[n];
    if (imp) {
      const c = this.index.typesByFqn(imp);
      return c.length ? this.found(c, from, imp) : { ids: [], fqn: imp };
    }
    const samePkg = this.index.typesInPackage(ctx.packageName, n);
    if (samePkg.length) return this.found(samePkg, from, ctx.packageName ? `${ctx.packageName}.${n}` : n);
    for (const w of ctx.wildcardImports) {
      const c = this.index.typesByFqn(`${w}.${n}`);
      if (c.length) return this.found(c, from, `${w}.${n}`);
    }
    if (JAVA_LANG.has(n)) return { ids: [], fqn: `java.lang.${n}` };
    return NONE;
  }

  private typeFromSymbolType(sym: IndexedSymbol): TypeResult {
    if (!sym.typeRef) return NONE;
    return this.resolveType(sym.typeRef, this.index.contextOf(sym.fileId), sym);
  }

  /** type itself, then supertypes breadth-first (nearest first) */
  private hierarchy(typeId: number): number[] {
    const out: number[] = [];
    const seen = new Set<number>();
    let level = [typeId];
    while (level.length) {
      const next: number[] = [];
      for (const t of level) {
        if (seen.has(t)) continue;
        seen.add(t);
        out.push(t);
        next.push(...this.index.supertypes(t));
      }
      level = next;
    }
    return out;
  }

  private findField(typeIds: number[], name: string): IndexedSymbol | null {
    for (const t of typeIds) {
      for (const h of this.hierarchy(t)) {
        const f = this.index.members(h, name).find((m) => m.kind === 'field');
        if (f) return f;
      }
    }
    return null;
  }

  // ---- calls -------------------------------------------------------------

  private arity(m: IndexedSymbol, call: CallSite): boolean {
    const p = m.paramTypes ?? [];
    if (p.length === call.argCount) return true;
    const last = p[p.length - 1];
    return last !== undefined && last.endsWith('[]') && call.argCount >= p.length - 1;
  }

  /** Drop candidates a known argument type rules out; keep those with the most exact matches. */
  private byArgs(cands: IndexedSymbol[], call: CallSite): IndexedSymbol[] {
    const scored: { m: IndexedSymbol; exact: number }[] = [];
    for (const m of cands) {
      let exact = 0;
      let ok = true;
      (m.paramTypes ?? []).forEach((p, i) => {
        if (i >= call.argTypes.length) return;
        const r = argMatch(call.argTypes[i], strip(p));
        if (r === 'mismatch') ok = false;
        else if (r === 'exact') exact++;
      });
      if (ok) scored.push({ m, exact });
    }
    const best = Math.max(-1, ...scored.map((s) => s.exact));
    return scored.filter((s) => s.exact === best).map((s) => s.m);
  }

  /** Name+arity matches across each candidate type's whole hierarchy (overriders shadow same-signature ancestors). */
  private findMethod(typeIds: number[], call: CallSite): IndexedSymbol[] {
    const out: IndexedSymbol[] = [];
    for (const t of typeIds) {
      const bySig = new Map<string, IndexedSymbol>();
      for (const h of this.hierarchy(t)) {
        for (const m of this.index.members(h, call.name)) {
          if (m.kind !== 'method' || !this.arity(m, call)) continue;
          const sig = (m.paramTypes ?? []).map((p) => simple(p)).join(',');
          if (!bySig.has(sig)) bySig.set(sig, m);
        }
      }
      out.push(...this.byArgs([...bySig.values()], call));
    }
    return out;
  }

  private split(ids: number[]): { symbolId: number; confidence: number }[] {
    const uniq = [...new Set(ids)];
    return uniq.map((id) => ({ symbolId: id, confidence: 1 / uniq.length }));
  }

  private receiverType(recv: Receiver, src: IndexedSymbol, ctx: FileContext): TypeResult {
    const encl = this.enclosingTypes(src);
    switch (recv.kind) {
      case 'this':
        return encl.length ? { ids: [encl[0].id], fqn: encl[0].fqn } : NONE;
      case 'super': {
        if (!encl.length) return NONE;
        const sup = this.index.supertypes(encl[0].id);
        return sup.length ? { ids: sup, fqn: this.index.byId(sup[0])?.fqn ?? null } : NONE;
      }
      case 'var': {
        if (recv.declaredType) return this.resolveType(recv.declaredType, ctx, src);
        const f = this.findField(encl.map((t) => t.id), recv.name);
        return f ? this.typeFromSymbolType(f) : NONE;
      }
      case 'type':
      case 'new':
        return this.resolveType(recv.typeName, ctx, src);
      case 'call': {
        const inner = this.resolveCall(recv.call, src, ctx);
        if (inner.targets.length !== 1) return NONE;
        const m = this.index.byId(inner.targets[0].symbolId);
        return m ? this.typeFromSymbolType(m) : NONE;
      }
      default:
        return NONE;
    }
  }

  resolveCall(call: CallSite, src: IndexedSymbol, ctx: FileContext): { targets: { symbolId: number; confidence: number }[]; receiverType: string | null } {
    if (call.isNew) {
      const t = this.resolveType(call.name, ctx, src);
      if (!t.ids.length) return { targets: [], receiverType: t.fqn };
      const ctors = t.ids.flatMap((id) => this.index.members(id, simple(call.name)).filter((m) => m.kind === 'constructor'));
      if (!ctors.length) return { targets: this.split(t.ids), receiverType: t.fqn };
      const matching = this.byArgs(ctors.filter((c) => this.arity(c, call)), call);
      return { targets: this.split((matching.length ? matching : ctors).map((c) => c.id)), receiverType: t.fqn };
    }
    if (call.receiver.kind === 'none') {
      for (const t of this.enclosingTypes(src)) {
        const ms = this.findMethod([t.id], call);
        if (ms.length) return { targets: this.split(ms.map((m) => m.id)), receiverType: t.fqn };
      }
      for (const si of ctx.staticImports) {
        const owner = si.endsWith('.*') ? si.slice(0, -2) : si.slice(0, si.lastIndexOf('.'));
        if (!si.endsWith('.*') && simple(si) !== call.name) continue;
        const types = this.index.typesByFqn(owner);
        const ms = this.findMethod(this.prefer(types, src).map((x) => x.id), call);
        if (ms.length) return { targets: this.split(ms.map((m) => m.id)), receiverType: owner };
        if (!types.length && !si.endsWith('.*')) return { targets: [], receiverType: owner };
      }
      return { targets: [], receiverType: null };
    }
    const rt = this.receiverType(call.receiver, src, ctx);
    if (!rt.ids.length) return { targets: [], receiverType: rt.fqn };
    const ms = this.findMethod(rt.ids, call);
    return { targets: this.split(ms.map((m) => m.id)), receiverType: rt.fqn };
  }
}
