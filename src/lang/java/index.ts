import type { Extracted, LanguagePlugin, SymbolIndex, Resolver } from '../../core/types.js';
import { initJavaParser, parseJava } from './parser.js';
import { extractJavaSymbols } from './extract.js';
import { extractJavaRefs } from './refs.js';
import { extractJavaComments } from './comments.js';
import { JavaResolver } from './resolver.js';

export const javaPlugin: LanguagePlugin = {
  id: 'java',
  extensions: ['.java'],
  buildFiles: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
  buildDirs: { target: 'generated-sources', build: 'generated' },
  init: initJavaParser,
  extract(relPath: string, source: string): Extracted {
    const tree = parseJava(source);
    try {
      const s = extractJavaSymbols(relPath, source, tree);
      return {
        context: s.context,
        symbols: s.symbols,
        annotations: s.annotations,
        constants: s.constants,
        parseOk: s.parseOk,
        refs: extractJavaRefs(tree, s.symbols, s.annotations, s.nodes),
        comments: extractJavaComments(tree),
      };
    } finally {
      tree.delete();
    }
  },
  createResolver(index: SymbolIndex): Resolver {
    return new JavaResolver(index);
  },
};
