import fs from 'node:fs';
import { diskPath, toWorkspace, type Workspace } from '../core/workspace.js';
import path from 'node:path';
import { parseAllDocuments } from 'yaml';
import { ANY_SEGMENT } from '../core/paths.js';
import { byCodeUnit } from '../core/format.js';

import type { ModuleConfig } from '../core/types.js';

export type { ModuleConfig };

/** Spring `application*.{yml,yaml,properties}` reader (spec §7.3). No config server, no env vars. */

export interface ConfigOptions { profile?: string }

type Layer = Map<string, string>;

/** Spring config files (basename): application.yml / application-<profile>.properties … */
export const SPRING_CONFIG_FILE = /^application(-[\w.-]+)?\.(ya?ml|properties)$/;

const MAX_DEPTH = 5;
const MAX_VARIANTS = 8;

function flatten(v: unknown, prefix: string, out: Layer): void {
  if (v === null || v === undefined) return;
  if (Array.isArray(v)) {
    v.forEach((item, i) => flatten(item, `${prefix}[${i}]`, out));
  } else if (typeof v === 'object') {
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) flatten(child, prefix === '' ? k : `${prefix}.${k}`, out);
  } else if (prefix !== '') {
    out.set(prefix, String(v));
  }
}

function docProfiles(doc: Record<string, any> | null): string[] {
  const spring = doc?.spring;
  const p = spring?.config?.activate?.['on-profile'] ?? spring?.profiles;
  if (typeof p !== 'string') return [];
  return p.split(',').map((x) => x.trim()).filter((x) => x !== '' && !x.startsWith('!'));
}

/** odd number of trailing backslashes = line continuation */
function endsWithContinuation(line: string): boolean {
  let n = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === '\\'; i--) n++;
  return n % 2 === 1;
}

const unescape = (s: string): string => s.replace(/\\(.)/g, '$1');
const isSpace = (c: string): boolean => c === ' ' || c === '\t' || c === '\f';

/** java.util.Properties key/value split: key ends at the first unescaped '=', ':' or whitespace. Linear scan, no regex backtracking. */
function splitProperty(line: string): [string, string] {
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '=' || c === ':' || isSpace(c)) break;
    i++;
  }
  const key = line.slice(0, Math.min(i, line.length));
  let j = i;
  while (j < line.length && isSpace(line[j])) j++;
  if (j < line.length && (line[j] === '=' || line[j] === ':')) j++;
  while (j < line.length && isSpace(line[j])) j++;
  return [key, line.slice(j)];
}

function parseProperties(text: string): Layer {
  const out: Layer = new Map();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trimStart();
    if (line === '' || line.startsWith('#') || line.startsWith('!')) continue;
    while (endsWithContinuation(line) && i + 1 < lines.length) {
      line = line.slice(0, -1) + lines[++i].trimStart();
    }
    const [key, value] = splitProperty(line);
    out.set(unescape(key), unescape(value));
  }
  return out;
}

/** Split `${key:default}` at the first top-level ':'. */
function splitPlaceholder(body: string): { key: string; def: string | null } {
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === ':' && depth === 0) return { key: body.slice(0, i).trim(), def: body.slice(i + 1) };
  }
  return { key: body.trim(), def: null };
}

export function loadModuleConfig(target: string | Workspace, files: string[], opts: ConfigOptions = {}): ModuleConfig {
  const ws = toWorkspace(target);
  const base: Layer = new Map();
  const profiles = new Map<string, Layer>();
  const layerFor = (p: string | null): Layer => {
    if (p === null) return base;
    let l = profiles.get(p);
    if (!l) profiles.set(p, (l = new Map()));
    return l;
  };

  // base files first so profile files/documents override consistently
  const usable = files
    .filter((f) => !('/' + f).includes('/src/test/') && SPRING_CONFIG_FILE.test(f.slice(f.lastIndexOf('/') + 1)))
    // later files override earlier ones: .yml before .properties, because Spring Boot lets .properties win
    .sort((a, b) => byCodeUnit(a.replace(/.(ya?ml|properties)$/, ''), b.replace(/.(ya?ml|properties)$/, '')) || (a.endsWith('.properties') ? 1 : 0) - (b.endsWith('.properties') ? 1 : 0) || byCodeUnit(a, b));
  for (const rel of usable) {
    let text: string;
    try {
      text = fs.readFileSync(diskPath(ws, rel), 'utf8');
    } catch {
      continue;
    }
    const baseName = rel.slice(rel.lastIndexOf('/') + 1);
    const fileProfile = baseName.match(SPRING_CONFIG_FILE)![1]?.slice(1) ?? null;
    if (baseName.endsWith('.properties')) {
      for (const [k, v] of parseProperties(text)) layerFor(fileProfile).set(k, v);
      continue;
    }
    let docs;
    try {
      docs = parseAllDocuments(text);
    } catch {
      continue;
    }
    for (const d of Array.isArray(docs) ? docs : [docs]) {
      let js: unknown;
      try {
        js = d.toJS();
      } catch {
        continue;
      }
      const flat: Layer = new Map();
      flatten(js, '', flat);
      const dp = fileProfile === null ? docProfiles(js as Record<string, any>) : [];
      const targets = dp.length ? dp : [fileProfile];
      for (const t of targets) for (const [k, v] of flat) layerFor(t).set(k, v);
    }
  }

  const forced = opts.profile && profiles.has(opts.profile) ? opts.profile : null;
  const primary: Layer = forced ? new Map([...base, ...profiles.get(forced)!]) : base;
  // variant layers: primary, then base (when forced), then other profiles merged over base
  const layers: Layer[] = [primary];
  if (forced) layers.push(base);
  for (const p of [...profiles.keys()].sort(byCodeUnit)) {
    if (p === forced) continue;
    layers.push(new Map([...base, ...profiles.get(p)!]));
  }

  const resolveIn = (layer: Layer, text: string, seen: Set<string>, depth: number): string => {
    let out = '';
    let i = 0;
    while (i < text.length) {
      const start = text.indexOf('${', i);
      if (start < 0) {
        out += text.slice(i);
        break;
      }
      out += text.slice(i, start);
      let depthB = 0;
      let end = -1;
      for (let j = start + 1; j < text.length; j++) {
        if (text[j] === '{') depthB++;
        else if (text[j] === '}' && --depthB === 0) {
          end = j;
          break;
        }
      }
      if (end < 0) {
        out += text.slice(start);
        break;
      }
      const { key, def } = splitPlaceholder(text.slice(start + 2, end));
      const raw = layer.get(key) ?? primary.get(key);
      if (raw !== undefined && !seen.has(key) && depth < MAX_DEPTH) {
        out += resolveIn(layer, raw, new Set([...seen, key]), depth + 1);
      } else if (raw === undefined && def !== null && depth < MAX_DEPTH) {
        out += resolveIn(layer, def, seen, depth + 1);
      } else {
        out += ANY_SEGMENT;
      }
      i = end + 1;
    }
    return out;
  };

  const distinct = (xs: string[]): string[] => [...new Set(xs)].slice(0, MAX_VARIANTS);

  return {
    get(key) {
      const raw = primary.get(key);
      return raw === undefined ? null : resolveIn(primary, raw, new Set([key]), 0);
    },
    variants(key) {
      const vals: string[] = [];
      for (const l of layers) {
        const raw = l.get(key);
        if (raw !== undefined) vals.push(resolveIn(l, raw, new Set([key]), 0));
      }
      return distinct(vals);
    },
    resolve(text) {
      return distinct(layers.map((l) => resolveIn(l, text, new Set(), 0)));
    },
    keys(prefix) {
      const ks = new Set<string>();
      for (const l of [base, ...profiles.values()]) {
        for (const k of l.keys()) if (k === prefix || k.startsWith(`${prefix}.`) || k.startsWith(`${prefix}[`)) ks.add(k);
      }
      return [...ks].sort(byCodeUnit);
    },
  };
}
