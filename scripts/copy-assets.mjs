import fs from 'node:fs';
fs.mkdirSync('dist/core/store', { recursive: true });
fs.copyFileSync('src/core/store/schema.sql', 'dist/core/store/schema.sql');
fs.mkdirSync('dist/framework/rules', { recursive: true });
if (fs.existsSync('src/framework/rules')) {
  for (const f of fs.readdirSync('src/framework/rules')) if (f.endsWith('.yaml')) fs.copyFileSync(`src/framework/rules/${f}`, `dist/framework/rules/${f}`);
}
// the Java grammar ships as a file: tree-sitter-java itself is a dev dependency (its install script builds a native binding, A2)
fs.mkdirSync('dist/grammars', { recursive: true });
fs.copyFileSync('node_modules/tree-sitter-java/tree-sitter-java.wasm', 'dist/grammars/tree-sitter-java.wasm');
fs.copyFileSync('node_modules/tree-sitter-java/LICENSE', 'dist/grammars/tree-sitter-java.LICENSE');
