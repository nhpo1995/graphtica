import type { Tree } from 'web-tree-sitter';
import type { CommentKind, ExtractedComment } from '../../core/types.js';
import { parseJava } from './parser.js';

const TODO = /\b(TODO|FIXME|HACK|XXX)\b/;

function stripMarkers(text: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\/\/+/, '').replace(/^\s*\/\*+/, '').replace(/\*+\/\s*$/, '').replace(/^\s*\*(?!\/)/, ''))
    .join('\n')
    .trim();
}

function parsesAsCode(body: string): boolean {
  for (const wrapped of [`class __G { void __m() { ${body}\n} }`, `class __G { ${body}\n}`]) {
    const t = parseJava(wrapped);
    const bad = t.rootNode.hasError || t.rootNode.descendantsOfType(['ERROR', 'MISSING']).length > 0;
    t.delete();
    if (!bad) return true;
  }
  return false;
}

export function classifyComment(text: string): CommentKind {
  const isBlock = text.startsWith('/*');
  if (text.startsWith('/**')) return 'doc';
  if (TODO.test(text)) return 'todo';
  const body = stripMarkers(text);
  if (body.length >= 8 && /[;{]/.test(body) && parsesAsCode(body)) return 'commented_code';
  return isBlock ? 'block' : 'line';
}

export function extractJavaComments(tree: Tree): ExtractedComment[] {
  const out: ExtractedComment[] = [];
  for (const n of tree.rootNode.descendantsOfType(['line_comment', 'block_comment'])) {
    if (!n) continue;
    out.push({
      lineStart: n.startPosition.row + 1,
      colStart: n.startPosition.column + 1,
      lineEnd: n.endPosition.row + 1,
      colEnd: n.endPosition.column + 1,
      kind: classifyComment(n.text),
    });
  }
  return out;
}
