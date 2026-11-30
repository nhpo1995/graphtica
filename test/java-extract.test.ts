import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initJavaParser, parseJava } from '../src/lang/java/parser.js';
import { extractJavaSymbols } from '../src/lang/java/extract.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'java-basic');
const APP = 'app/src/main/java/com/acme/app';
const src = (rel: string) => fs.readFileSync(path.join(FIX, rel), 'utf8');
const ex = (rel: string, text = src(rel)) => extractJavaSymbols(rel, text, parseJava(text));

beforeAll(async () => {
  await initJavaParser();
});

describe('java symbol extraction', () => {
  it('extracts interface and overloaded methods with fqn, typeRef and paramTypes', () => {
    const x = ex(`${APP}/UserService.java`);
    const iface = x.symbols.find((s) => s.fqn === 'com.acme.app.UserService')!;
    expect(iface.kind).toBe('interface');
    const byLong = x.symbols.find((s) => s.fqn === 'com.acme.app.UserService#find(Long)')!;
    const byStr = x.symbols.find((s) => s.fqn === 'com.acme.app.UserService#find(String)')!;
    expect(byLong.typeRef).toBe('User');
    expect(byLong.paramTypes).toEqual(['Long']);
    expect(byStr.paramTypes).toEqual(['String']);
    expect(byLong.parentLocalId).toBe(iface.localId);
  });

  it('extracts nested classes, constructors and fields', () => {
    const x = ex(`${APP}/UserController.java`);
    const fqns = x.symbols.map((s) => s.fqn);
    expect(fqns).toContain('com.acme.app.UserController.Inner');
    expect(fqns).toContain('com.acme.app.UserController.Inner#ping()');
    const ctor = x.symbols.find((s) => s.fqn === 'com.acme.app.UserController#UserController(UserService)')!;
    expect(ctor.kind).toBe('constructor');
    const field = x.symbols.find((s) => s.kind === 'field' && s.name === 'userService')!;
    expect(field.typeRef).toBe('UserService');
    expect(field.modifiers).toEqual(expect.arrayContaining(['private', 'final']));
  });

  it('extracts annotations with arguments', () => {
    const x = ex(`${APP}/UserController.java`);
    const cls = x.symbols.find((s) => s.fqn === 'com.acme.app.UserController')!;
    const get = x.symbols.find((s) => s.name === 'get' && s.kind === 'method')!;
    const rm = x.annotations.find((a) => a.symbolLocalId === cls.localId && a.name === 'RequestMapping')!;
    expect(rm.args.value).toEqual({ kind: 'string', value: '/users' });
    expect(x.annotations.find((a) => a.symbolLocalId === cls.localId && a.name === 'RestController')).toBeDefined();
    const gm = x.annotations.find((a) => a.symbolLocalId === get.localId && a.name === 'GetMapping')!;
    expect(gm.args.value).toEqual({ kind: 'string', value: '/{id}' });
  });

  it('takes the first javadoc sentence as doc', () => {
    const x = ex(`${APP}/User.java`);
    expect(x.symbols.find((s) => s.name === 'getName')!.doc).toBe('Display name.');
  });

  it('extracts package and imports into the file context', () => {
    const x = ex(`${APP}/UserServiceImpl.java`);
    expect(x.context.packageName).toBe('com.acme.app');
    expect(x.context.singleImports.Service).toBe('org.springframework.stereotype.Service');
    expect(x.context.singleImports.RequiredArgsConstructor).toBe('lombok.RequiredArgsConstructor');
  });

  it('folds literal constants', () => {
    const x = ex('common/src/main/java/com/acme/common/Constants.java');
    const byName = (n: string) => x.constants.find((c) => x.symbols.find((s) => s.localId === c.symbolLocalId)!.name === n)!;
    expect(byName('USERS_TOPIC').value).toBe('users');
    expect(byName('PREFIX').value).toBe('/api/v1');
  });

  it('records @Value placeholders as valueExpr', () => {
    const text = 'package p;\nclass C {\n  @Value("${user.service.url}")\n  private String url;\n}\n';
    const x = ex('C.java', text);
    expect(x.constants).toEqual([{ symbolLocalId: x.symbols.find((s) => s.name === 'url')!.localId, value: null, valueExpr: '${user.service.url}' }]);
  });

  it('gives identical line numbers for CRLF sources', () => {
    const lf = src(`${APP}/User.java`);
    const a = ex(`${APP}/User.java`, lf).symbols.map((s) => [s.fqn, s.lineStart, s.lineEnd]);
    const b = ex(`${APP}/User.java`, lf.replace(/\n/g, '\r\n')).symbols.map((s) => [s.fqn, s.lineStart, s.lineEnd]);
    expect(b).toEqual(a);
  });

  it('parses all fixture files cleanly', () => {
    for (const f of ['UserService', 'UserServiceImpl', 'UserController', 'User', 'UserRepository']) {
      expect(ex(`${APP}/${f}.java`).parseOk).toBe(true);
    }
  });
});
