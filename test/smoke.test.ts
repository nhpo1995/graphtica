import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { copyFixture, tmpDir, writeTree } from './helpers.js';

describe('test helpers', () => {
  it('copyFixture throws for a missing fixture', () => {
    expect(() => copyFixture('does-not-exist')).toThrow();
  });
  it('writeTree creates nested files', () => {
    const d = tmpDir();
    writeTree(d, { 'a/b/c.txt': 'hi', 'x.txt': 'y' });
    expect(fs.readFileSync(path.join(d, 'a/b/c.txt'), 'utf8')).toBe('hi');
    expect(fs.existsSync(path.join(d, 'x.txt'))).toBe(true);
  });
});
