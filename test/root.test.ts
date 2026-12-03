import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { findRoot, resolveWorkspace, initRoot, dbPath, NoRootError } from '../src/core/root.js';
import { tmpDir } from './helpers.js';

describe('root discovery', () => {
  it('finds the nearest ancestor containing .graphtica', () => {
    const t = tmpDir();
    const ws = path.join(t, 'ws');
    const deep = path.join(ws, 'order-service', 'src');
    fs.mkdirSync(deep, { recursive: true });
    fs.mkdirSync(path.join(ws, '.graphtica'));
    expect(findRoot(deep)).toBe(ws);
    expect(findRoot(ws)).toBe(ws);
  });

  it('returns null when no .graphtica exists', () => {
    const t = tmpDir();
    expect(findRoot(t)).toBeNull();
  });

  it('resolveWorkspace error mentions graphtica init', () => {
    const t = tmpDir();
    expect(() => resolveWorkspace(t)).toThrow(NoRootError);
    expect(() => resolveWorkspace(t)).toThrow(/graphtica init/);
  });

  it('initRoot creates .graphtica once', () => {
    const t = tmpDir();
    expect(initRoot(t)).toEqual({ root: t, created: true });
    expect(initRoot(t)).toEqual({ root: t, created: false });
    expect(dbPath(t)).toBe(path.join(t, '.graphtica', 'index.db'));
  });
});
