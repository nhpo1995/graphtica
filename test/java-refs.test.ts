import { byCodeUnit } from '../src/core/format.js';
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initJavaParser, parseJava } from '../src/lang/java/parser.js';
import { extractJavaSymbols } from '../src/lang/java/extract.js';
import { extractJavaRefs } from '../src/lang/java/refs.js';
import type { ExtractedRef, ExtractedSymbol } from '../src/core/types.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'java-basic');
const APP = 'app/src/main/java/com/acme/app';

function run(rel: string, text?: string): { refs: ExtractedRef[]; symbols: ExtractedSymbol[] } {
  const source = text ?? fs.readFileSync(path.join(FIX, rel), 'utf8');
  const tree = parseJava(source);
  const s = extractJavaSymbols(rel, source, tree);
  return { refs: extractJavaRefs(tree, s.symbols, s.annotations, s.nodes), symbols: s.symbols };
}
const symId = (symbols: ExtractedSymbol[], fqnSuffix: string) => symbols.find((s) => s.fqn.endsWith(fqnSuffix))!.localId;

beforeAll(async () => {
  await initJavaParser();
});

describe('java refs', () => {
  it('records call sites with receiver and arg types', () => {
    const { refs, symbols } = run(`${APP}/UserController.java`);
    const get = symId(symbols, '#get(Long)');
    const calls = refs.filter((r) => r.kind === 'call' && r.srcLocalId === get);
    const find = calls.find((r) => r.targetName === 'find' && r.call!.receiver.kind === 'var')!;
    expect(find.call!.receiver).toEqual({ kind: 'var', name: 'userService', declaredType: 'UserService' });
    expect(find.call!.argTypes).toEqual(['Long']);
    expect(find.call!.argCount).toBe(1);
    const getName = calls.find((r) => r.targetName === 'getName')!;
    expect(getName.call!.receiver.kind).toBe('call');
    expect((getName.call!.receiver as { call: { name: string } }).call.name).toBe('find');
    const getId = calls.find((r) => r.targetName === 'getId')!;
    expect(getId.call!.receiver).toEqual({ kind: 'var', name: 'u', declaredType: 'User' });
  });

  it('records Lombok injection, implements, and ignores commented-out code', () => {
    const { refs, symbols } = run(`${APP}/UserServiceImpl.java`);
    const cls = symId(symbols, 'app.UserServiceImpl');
    expect(refs).toContainEqual(expect.objectContaining({ srcLocalId: cls, kind: 'injects', targetName: 'UserRepository' }));
    expect(refs).toContainEqual(expect.objectContaining({ srcLocalId: cls, kind: 'implements', targetName: 'UserService' }));
    expect(refs.some((r) => r.targetName === 'deleteAll')).toBe(false);
    expect(refs).toContainEqual(expect.objectContaining({ kind: 'import', targetName: 'org.springframework.stereotype.Service' }));
  });

  it('records constructor injection for a single constructor', () => {
    const { refs, symbols } = run(`${APP}/UserController.java`);
    const cls = symId(symbols, 'app.UserController');
    expect(refs).toContainEqual(expect.objectContaining({ srcLocalId: cls, kind: 'injects', targetName: 'UserService' }));
  });

  it('records extends and uses_type', () => {
    const { refs, symbols } = run(`${APP}/User.java`);
    const cls = symId(symbols, 'app.User');
    expect(refs).toContainEqual(expect.objectContaining({ srcLocalId: cls, kind: 'extends', targetName: 'BaseEntity' }));
    expect(refs.some((r) => r.kind === 'uses_type' && r.targetName === 'String')).toBe(true);
  });

  it('captures argument values for framework plugins', () => {
    const src = 'package p;\nclass K {\n  private KafkaTemplate kafkaTemplate;\n  void m(Long id) {\n    kafkaTemplate.send(Constants.USERS_TOPIC, "x" + id);\n  }\n}\n';
    const { refs } = run('K.java', src);
    const send = refs.find((r) => r.targetName === 'send')!;
    expect(send.args![0]).toEqual({ kind: 'name', name: 'Constants.USERS_TOPIC' });
    expect(send.args![1].kind).toBe('concat');
    expect(send.call!.receiver).toEqual({ kind: 'var', name: 'kafkaTemplate', declaredType: 'KafkaTemplate' });
  });

  it('classifies static calls, lambda params, var with new, and constructor calls', () => {
    const src = [
      'package p;',
      'class L {',
      '  void m(java.util.List<Item> list) {',
      '    Foo.bar();',
      '    list.stream().map(x -> x.go());',
      '    var b = new Box();',
      '    b.open("k");',
      '    this.m(list);',
      '    helper(1, true);',
      '  }',
      '  void helper(int a, boolean b) {}',
      '}',
    ].join('\n');
    const { refs } = run('L.java', src);
    const by = (n: string) => refs.find((r) => r.kind === 'call' && r.targetName === n)!;
    expect(by('bar').call!.receiver).toEqual({ kind: 'type', typeName: 'Foo' });
    expect(by('go').call!.receiver).toEqual({ kind: 'unknown' });
    expect(by('open').call!.receiver).toEqual({ kind: 'var', name: 'b', declaredType: 'Box' });
    expect(by('open').call!.argTypes).toEqual(['String']);
    expect(by('Box').call!.receiver).toEqual({ kind: 'none' });
    expect(by('m').call!.receiver).toEqual({ kind: 'this' });
    expect(by('helper').call!.receiver).toEqual({ kind: 'none' });
    expect(by('helper').call!.argTypes).toEqual(['int', 'boolean']);
    expect(by('stream').call!.receiver).toEqual({ kind: 'var', name: 'list', declaredType: 'java.util.List' });
  });
});

describe('supertype type arguments (P2)', () => {
  it('supertype type arguments emit uses_type', () => {
    const { refs, symbols } = run('p/UserRepository.java', 'package p;\ninterface UserRepository extends JpaRepository<User, Long> {}\n');
    const id = symId(symbols, 'p.UserRepository');
    const own = refs.filter((r) => r.srcLocalId === id).map((r) => `${r.kind} ${r.targetName}`).sort(byCodeUnit);
    expect(own).toEqual(['extends JpaRepository', 'uses_type Long', 'uses_type User']);
  });
  it('nested type arguments are included', () => {
    const { refs, symbols } = run('p/R.java', 'package p;\nclass R implements Function<Map<String, List<User>>, Long> {}\n');
    const id = symId(symbols, 'p.R');
    expect(refs.filter((r) => r.srcLocalId === id && r.kind === 'uses_type').map((r) => r.targetName).sort(byCodeUnit)).toEqual(['List', 'Long', 'Map', 'String', 'User']);
  });
  it('type variables of the declaring type are skipped', () => {
    const { refs, symbols } = run('p/Box.java', 'package p;\nclass Box<T> implements Supplier<T> {}\n');
    const id = symId(symbols, 'p.Box');
    expect(refs.filter((r) => r.srcLocalId === id && r.kind === 'uses_type')).toEqual([]);
  });
});

describe('call args vs locals (P2 review)', () => {
  it('a local or parameter shadowing a field is unknown, a field stays a name', () => {
    const { refs } = run('p/S.java', 'package p;\nclass S {\n  String topic;\n  void a(String topic) { k.send(topic, "x" + topic); }\n  void b() { k.send(topic); }\n  void c() { String url = "u"; k.get(url); }\n}\n');
    const sends = refs.filter((r) => r.kind === 'call' && (r.targetName === 'send' || r.targetName === 'get')).map((r) => r.args);
    expect(sends).toEqual([
      [{ kind: 'unknown' }, { kind: 'concat', parts: [{ kind: 'string', value: 'x' }, { kind: 'unknown' }] }],
      [{ kind: 'name', name: 'topic' }],
      [{ kind: 'unknown' }],
    ]);
  });
});
