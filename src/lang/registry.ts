import path from 'node:path';
import type { LanguagePlugin } from '../core/types.js';
import { javaPlugin } from './java/index.js';

export const allLanguages: LanguagePlugin[] = [javaPlugin];

export function languageFor(p: string): LanguagePlugin | null {
  const ext = path.extname(p).toLowerCase();
  return allLanguages.find((l) => l.extensions.includes(ext)) ?? null;
}

export function allExtensions(): string[] {
  return allLanguages.flatMap((l) => l.extensions);
}
