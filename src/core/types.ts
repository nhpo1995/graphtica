import type { DatabaseSync } from 'node:sqlite';

export type SymbolKind = 'class' | 'interface' | 'enum' | 'record' | 'annotation' | 'method' | 'constructor' | 'field';
export type RefKind = 'import' | 'extends' | 'implements' | 'overrides' | 'call' | 'uses_type' | 'injects';
export type CommentKind = 'line' | 'block' | 'doc' | 'commented_code' | 'todo';

export type ArgValue =
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'bool'; value: boolean }
  | { kind: 'name'; name: string }
  | { kind: 'concat'; parts: ArgValue[] }
  | { kind: 'array'; items: ArgValue[] }
  | { kind: 'class'; typeName: string }
  | { kind: 'unknown' };

export type Receiver =
  | { kind: 'none' }
  | { kind: 'this' }
  | { kind: 'super' }
  | { kind: 'var'; name: string; declaredType: string | null }
  | { kind: 'type'; typeName: string }
  | { kind: 'call'; call: CallSite }
  | { kind: 'new'; typeName: string }
  | { kind: 'unknown' };

export interface CallSite {
  name: string;
  argCount: number;
  argTypes: (string | null)[];
  receiver: Receiver;
  /** constructor call `new X(...)`; name is the simple type name */
  isNew?: true;
}

export interface ExtractedSymbol {
  localId: number;
  parentLocalId: number | null;
  kind: SymbolKind;
  name: string;
  fqn: string;
  signature: string;
  modifiers: string[];
  lineStart: number;
  lineEnd: number;
  doc: string | null;
  /** field type / method return type, simple name as written, generics stripped */
  typeRef: string | null;
  /** methods/ctors only */
  paramTypes: string[] | null;
}

/** single unnamed arg → key "value" */
export interface ExtractedAnnotation {
  symbolLocalId: number;
  name: string;
  args: Record<string, ArgValue>;
}

export interface ExtractedRef {
  srcLocalId: number;
  kind: RefKind;
  targetName: string;
  line: number;
  call?: CallSite;
  args?: ArgValue[];
}

export interface ExtractedComment {
  lineStart: number;
  colStart: number;
  lineEnd: number;
  colEnd: number;
  kind: CommentKind;
}

export interface ExtractedConstant {
  symbolLocalId: number;
  value: string | null;
  valueExpr: string | null;
}

export interface FileContext {
  packageName: string;
  singleImports: Record<string, string>;
  wildcardImports: string[];
  staticImports: string[];
}

export interface Extracted {
  context: FileContext;
  symbols: ExtractedSymbol[];
  annotations: ExtractedAnnotation[];
  refs: ExtractedRef[];
  comments: ExtractedComment[];
  constants: ExtractedConstant[];
  parseOk: boolean;
}

export interface IndexedSymbol {
  id: number;
  kind: SymbolKind;
  name: string;
  fqn: string;
  typeRef: string | null;
  paramTypes: string[] | null;
  parentId: number | null;
  fileId: number;
  moduleId: number | null;
}

export interface SymbolIndex {
  byId(id: number): IndexedSymbol | undefined;
  typesByFqn(fqn: string): IndexedSymbol[];
  typesInPackage(pkg: string, simpleName: string): IndexedSymbol[];
  /** direct members only */
  members(typeId: number, name: string): IndexedSymbol[];
  /** resolved extends/implements targets */
  supertypes(typeId: number): number[];
  contextOf(fileId: number): FileContext;
  moduleDeps(moduleId: number): number[];
}

export interface ResolveInput {
  refId: number;
  kind: RefKind;
  targetName: string;
  call: CallSite | null;
  src: IndexedSymbol;
  context: FileContext;
}

export interface ResolveOutput {
  refId: number;
  targets: { symbolId: number; confidence: number }[];
  receiverType: string | null;
}

export interface Resolver {
  resolve(input: ResolveInput): ResolveOutput;
}

export interface LanguagePlugin {
  id: string;
  extensions: string[];
  /** build files that define modules (basenames) */
  buildFiles?: string[];
  /** build output dir name → the only child descended into (generated sources) */
  buildDirs?: Record<string, string>;
  init(): Promise<void>;
  extract(relPath: string, source: string): Extracted;
  createResolver(index: SymbolIndex): Resolver;
}

/** Which file names the walker, snapshot, watcher and pending diff care about — assembled from plugins (P3 spec §5.10). */
export interface FileRules {
  /** source extensions, lower-case, with the dot */
  extensions: string[];
  /** build file basenames */
  buildFiles: string[];
  /** build output dir → the only child descended into (its files are marked generated) */
  buildDirs: Record<string, string>;
  /** framework config file basenames */
  configFiles: RegExp[];
}

// ── Framework layer (spec §6.1) ──────────────────────────────────────────────

/** Per-module configuration view (implemented by src/framework/config.ts). */
export interface ModuleConfig {
  /** primary value (base file, or the forced profile), placeholders resolved; null if absent */
  get(key: string): string | null;
  /** distinct values: primary first, then each profile's value */
  variants(key: string): string[];
  /** resolve every ${a.b:default}; one string per variant (primary first, max 8); unresolvable → '{*}' */
  resolve(text: string): string[];
  /** keys under a prefix (primary + profiles, distinct, sorted) */
  keys(prefix: string): string[];
}

export interface FrameworkModule {
  id: number; path: string; name: string; externalDeps: string[];
  serviceName: string | null; contextPath: string | null; port: number | null;
}

/** dependency: artifactId or group:artifact; import: package prefix; config: key prefix. Empty → always enabled. */
export interface FrameworkDetect { dependency?: string[]; import?: string[]; config?: string[] }

export interface RemoteCallVariant { targetService: string | null; path: string | null }

export interface Emit {
  service(e: { moduleId: number; name: string; port: number | null; contextPath: string | null }): void;
  /** httpMethod upper-case or 'ANY'; path is the full path (context path already included) */
  endpoint(e: { symbolId: number; moduleId: number; httpMethod: string; path: string }): void;
  remoteCall(e: { symbolId: number; moduleId: number; client: string; httpMethod: string; line: number; variants: RemoteCallVariant[]; confidence?: number }): void;
  channel(e: { symbolId: number; moduleId: number; broker: string; direction: 'produce' | 'consume'; name: string; line: number }): void;
  entity(e: { symbolId: number; tableName: string }): void;
  tag(e: { symbolId: number; key: string; value: string }): void;
}

export interface EnrichContext {
  /** read-only by convention; write through `emit` */
  db: DatabaseSync;
  module: FrameworkModule;
  config: ModuleConfig;
  emit: Emit;
  /** scratch space shared by all plugins × modules of one framework run (caches of read-only DB data) */
  shared?: Map<string, unknown>;
}

export interface FrameworkPlugin {
  id: string;
  language: string;
  detect: FrameworkDetect;
  enrich(ctx: EnrichContext): void;
}
