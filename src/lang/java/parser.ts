import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { Parser, Language, type Tree } from 'web-tree-sitter';

/** The published package ships the grammar in dist/grammars; from source (tests, tsx) it comes from the dev dependency. */
function grammarPath(): string {
  const shipped = fileURLToPath(new URL('../../grammars/tree-sitter-java.wasm', import.meta.url));
  if (fs.existsSync(shipped)) return shipped;
  return createRequire(import.meta.url).resolve('tree-sitter-java/tree-sitter-java.wasm');
}

let parser: Parser | null = null;
let language: Language | null = null;

/** Idempotent: loads web-tree-sitter and the Java grammar (WASM). */
export async function initJavaParser(): Promise<void> {
  if (parser) return;
  await Parser.init();
  language = await Language.load(grammarPath());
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
