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
  init(): Promise<void>;
  extract(relPath: string, source: string): Extracted;
  createResolver(index: SymbolIndex): Resolver;
}
