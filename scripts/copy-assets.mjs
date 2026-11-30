import fs from 'node:fs';
fs.mkdirSync('dist/core/store', { recursive: true });
fs.copyFileSync('src/core/store/schema.sql', 'dist/core/store/schema.sql');
