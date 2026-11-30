import { createRequire } from 'node:module';
import { Parser, Language, type Tree } from 'web-tree-sitter';

let parser: Parser | null = null;
let language: Language | null = null;

/** Idempotent: loads web-tree-sitter and the Java grammar (WASM). */
export async function initJavaParser(): Promise<void> {
  if (parser) return;
  await Parser.init();
  const require = createRequire(import.meta.url);
  language = await Language.load(require.resolve('tree-sitter-java/tree-sitter-java.wasm'));
  parser = new Parser();
  parser.setLanguage(language);
}

export function parseJava(source: string): Tree {
  if (!parser) throw new Error('Java parser not initialized: call initJavaParser() first');
  const tree = parser.parse(source);
  if (!tree) throw new Error('tree-sitter returned no tree');
  return tree;
}

export type { Tree };
