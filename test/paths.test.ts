import { describe, it, expect } from 'vitest';
import { joinPaths, normalizePath, parseUrl } from '../src/core/paths.js';

describe('normalizePath', () => {
  it.each([
    ['/users/{id}', '/users/{*}'],
    ['/users/{id:\\d+}/', '/users/{*}'],
    ['users/:id', '/users/{*}'],
    ['/a/<int:id>', '/a/{*}'],
    ['//a//b/', '/a/b'],
    ['/a?x=1', '/a'],
    ['', '/'],
    ['/files/**', '/files/**'],
    ['/', '/'],
  ])('%s → %s', (input, out) => {
    expect(normalizePath(input)).toBe(out);
  });
});

describe('joinPaths', () => {
  it('joins with single slashes and normalizes', () => {
    expect(joinPaths('/api', 'users/', '/{id}')).toBe('/api/users/{*}');
    expect(joinPaths(null, '', '/x')).toBe('/x');
    expect(joinPaths(undefined, null)).toBe('/');
  });
});

describe('parseUrl', () => {
  it('absolute http url', () => {
    expect(parseUrl('http://user-service/users/1')).toEqual({ scheme: 'http', host: 'user-service', port: null, path: '/users/1' });
  });
  it('host with port', () => {
    expect(parseUrl('http://localhost:8082/api')).toEqual({ scheme: 'http', host: 'localhost', port: 8082, path: '/api' });
  });
  it('lb scheme without path', () => {
    expect(parseUrl('lb://order-service')).toEqual({ scheme: 'lb', host: 'order-service', port: null, path: '/' });
  });
  it('path only', () => {
    expect(parseUrl('/only/path')).toEqual({ scheme: null, host: null, port: null, path: '/only/path' });
  });
  it('unknown base', () => {
    expect(parseUrl('{*}/users')).toEqual({ scheme: null, host: null, port: null, path: '/users' });
  });
  it('unknown host after scheme', () => {
    expect(parseUrl('http://{*}/users')).toEqual({ scheme: 'http', host: null, port: null, path: '/users' });
  });
});
