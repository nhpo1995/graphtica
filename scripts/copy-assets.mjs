import fs from 'node:fs';
fs.mkdirSync('dist/core/store', { recursive: true });
fs.copyFileSync('src/core/store/schema.sql', 'dist/core/store/schema.sql');
fs.mkdirSync('dist/framework/rules', { recursive: true });
if (fs.existsSync('src/framework/rules')) {
  for (const f of fs.readdirSync('src/framework/rules')) if (f.endsWith('.yaml')) fs.copyFileSync(`src/framework/rules/${f}`, `dist/framework/rules/${f}`);
}
