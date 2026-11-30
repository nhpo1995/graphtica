import { describe, it, expect } from 'vitest';
import { loadModuleConfig } from '../src/framework/config.js';
import { tmpDir, writeTree } from './helpers.js';

const R = 'svc/src/main/resources';

function cfg(files: Record<string, string>, profile?: string) {
  const root = tmpDir();
  writeTree(root, files);
  return loadModuleConfig(root, Object.keys(files), profile ? { profile } : {});
}

describe('spring config reader', () => {
  it('reads yml and properties', () => {
    const c = cfg({
      [`${R}/application.yml`]: 'spring:\n  application:\n    name: user-service\nserver:\n  port: 8081\n',
      [`${R}/application.properties`]: '# comment\nserver.servlet.context-path=/u\n',
    });
    expect(c.get('spring.application.name')).toBe('user-service');
    expect(c.get('server.port')).toBe('8081');
    expect(c.get('server.servlet.context-path')).toBe('/u');
    expect(c.get('missing')).toBeNull();
  });

  it('profile file values are variants', () => {
    const c = cfg({
      [`${R}/application.yml`]: 'inventory:\n  url: http://localhost:8083\n',
      [`${R}/application-prod.yml`]: 'inventory:\n  url: lb://inventory-service\n',
    });
    expect(c.variants('inventory.url')).toEqual(['http://localhost:8083', 'lb://inventory-service']);
    expect(c.get('inventory.url')).toBe('http://localhost:8083');
  });

  it('multi-document on-profile', () => {
    const c = cfg({
      [`${R}/application.yml`]: 'server:\n  port: 8080\n---\nspring:\n  config:\n    activate:\n      on-profile: docker\nserver:\n  port: 9000\n',
    });
    expect(c.get('server.port')).toBe('8080');
    expect(c.variants('server.port')).toEqual(['8080', '9000']);
  });

  it('forced profile becomes primary', () => {
    const c = cfg({
      [`${R}/application.yml`]: 'inventory:\n  url: http://localhost:8083\n',
      [`${R}/application-prod.yml`]: 'inventory:\n  url: lb://inventory-service\n',
    }, 'prod');
    expect(c.get('inventory.url')).toBe('lb://inventory-service');
    expect(c.variants('inventory.url')).toEqual(['lb://inventory-service', 'http://localhost:8083']);
  });

  it('placeholders with defaults and nesting', () => {
    const c = cfg({ [`${R}/application.yml`]: 'a: ${b}/x\nb: ${c:http://h}\n' });
    expect(c.resolve('${a}/y')).toEqual(['http://h/x/y']);
    expect(c.resolve('${missing}/y')).toEqual(['{*}/y']);
    expect(c.get('a')).toBe('http://h/x');
  });

  it('placeholder variants combine with profiles', () => {
    const c = cfg({
      [`${R}/application.yml`]: 'base: http://localhost:8083\n',
      [`${R}/application-prod.yml`]: 'base: lb://inv\n',
    });
    expect(c.resolve('${base}/api')).toEqual(['http://localhost:8083/api', 'lb://inv/api']);
  });

  it('placeholder cycle becomes {*}', () => {
    const c = cfg({ [`${R}/application.yml`]: 'a: ${b}\nb: ${a}\n' });
    expect(c.resolve('${a}')).toEqual(['{*}']);
  });

  it('list keys', () => {
    const c = cfg({
      [`${R}/application.yml`]: 'spring:\n  cloud:\n    gateway:\n      routes:\n        - id: users\n          uri: lb://user-service\n          predicates:\n            - Path=/users/**\n',
    });
    expect(c.keys('spring.cloud.gateway.routes')).toContain('spring.cloud.gateway.routes[0].uri');
    expect(c.get('spring.cloud.gateway.routes[0].uri')).toBe('lb://user-service');
    expect(c.get('spring.cloud.gateway.routes[0].predicates[0]')).toBe('Path=/users/**');
  });

  it('test resources are ignored', () => {
    const c = cfg({ 'svc/src/test/resources/application.yml': 'x: 1\n' });
    expect(c.get('x')).toBeNull();
  });

  it('properties continuation and colon separator', () => {
    const c = cfg({ [`${R}/application.properties`]: 'a: 1\nlong=abc\\\n  def\n! bang comment\n' });
    expect(c.get('a')).toBe('1');
    expect(c.get('long')).toBe('abcdef');
  });
});

describe('review fixes (config)', () => {
  it('root-module test resources are ignored', () => {
    const c = cfg({
      'src/main/resources/application.yml': 'spring:\n  application:\n    name: order-service\n',
      'src/test/resources/application.yml': 'spring:\n  application:\n    name: order-test\n',
    });
    expect(c.get('spring.application.name')).toBe('order-service');
  });
});

describe('properties parser edge cases', () => {
  it('whitespace separator, empty value, escaped separator in key', () => {
    const c = cfg({ [`${R}/application.properties`]: 'server.port 9090\nempty=\na\\:b=c\nspaced   =   v w\n' });
    expect(c.get('server.port')).toBe('9090');
    expect(c.get('empty')).toBe('');
    expect(c.get('a:b')).toBe('c');
    expect(c.get('spaced')).toBe('v w');
  });
});
