import type { FileContext, IndexedSymbol, SymbolIndex, SymbolKind } from './types.js';
import type { Store } from './store/store.js';

export const TYPE_KINDS = new Set<SymbolKind>(['class', 'interface', 'enum', 'record', 'annotation']);

const EMPTY_CTX: FileContext = { packageName: '', singleImports: {}, wildcardImports: [], staticImports: [] };

export class StoreSymbolIndex implements SymbolIndex {
  private readonly symbols = new Map<number, IndexedSymbol>();
  private readonly types = new Map<string, IndexedSymbol[]>();
  private readonly memberMap = new Map<number, Map<string, IndexedSymbol[]>>();
  private superMap = new Map<number, number[]>();
  private readonly contexts = new Map<number, FileContext>();
  private readonly deps = new Map<number, number[]>();

  constructor(private readonly store: Store) {
    const rows = store.db.prepare(`SELECT s.id, s.kind, s.name, s.fqn, s.type_ref, s.param_types, s.parent_id, s.file_id, f.module_id
      FROM symbols s JOIN files f ON f.id = s.file_id`).all() as any[];
    for (const r of rows) {
      const sym: IndexedSymbol = {
        id: r.id, kind: r.kind, name: r.name, fqn: r.fqn, typeRef: r.type_ref,
        paramTypes: r.param_types === null ? null : JSON.parse(r.param_types),
        parentId: r.parent_id, fileId: r.file_id, moduleId: r.module_id,
      };
      this.symbols.set(sym.id, sym);
      if (TYPE_KINDS.has(sym.kind)) {
        const list = this.types.get(sym.fqn) ?? [];
        list.push(sym);
        this.types.set(sym.fqn, list);
      }
      if (sym.parentId !== null) {
        let m = this.memberMap.get(sym.parentId);
        if (!m) this.memberMap.set(sym.parentId, (m = new Map()));
        const list = m.get(sym.name) ?? [];
        list.push(sym);
        m.set(sym.name, list);
      }
    }
    for (const r of store.db.prepare('SELECT file_id, imports_json FROM file_context').all() as any[]) {
      this.contexts.set(r.file_id, JSON.parse(r.imports_json));
    }
    for (const r of store.db.prepare('SELECT module_id, depends_on_id FROM module_deps').all() as any[]) {
      const list = this.deps.get(r.module_id) ?? [];
      list.push(r.depends_on_id);
      this.deps.set(r.module_id, list);
    }
    this.reloadSupertypes();
  }

  /** Re-read resolved extends/implements edges (call after type refs were re-resolved). */
  reloadSupertypes(): void {
    this.superMap = new Map();
    const rows = this.store.db.prepare("SELECT src_id, target_id FROM refs WHERE kind IN ('extends','implements') AND target_id IS NOT NULL ORDER BY id").all() as any[];
    for (const r of rows) {
      const list = this.superMap.get(r.src_id) ?? [];
      if (!list.includes(r.target_id)) list.push(r.target_id);
      this.superMap.set(r.src_id, list);
    }
  }

  byId(id: number): IndexedSymbol | undefined {
    return this.symbols.get(id);
  }
  typesByFqn(fqn: string): IndexedSymbol[] {
    return this.types.get(fqn) ?? [];
  }
  typesInPackage(pkg: string, simpleName: string): IndexedSymbol[] {
    return this.typesByFqn(pkg ? `${pkg}.${simpleName}` : simpleName);
  }
  members(typeId: number, name: string): IndexedSymbol[] {
    return this.memberMap.get(typeId)?.get(name) ?? [];
  }
  supertypes(typeId: number): number[] {
    return this.superMap.get(typeId) ?? [];
  }
  contextOf(fileId: number): FileContext {
    return this.contexts.get(fileId) ?? EMPTY_CTX;
  }
  moduleDeps(moduleId: number): number[] {
    return this.deps.get(moduleId) ?? [];
  }
}

export function createSymbolIndex(store: Store): StoreSymbolIndex {
  return new StoreSymbolIndex(store);
}
