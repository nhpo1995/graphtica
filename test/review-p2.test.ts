import { describe, it, expect, beforeAll } from 'vitest';
import { indexWorkspace } from '../src/core/indexer.js';
import { initRoot, dbPath } from '../src/core/root.js';
import { openStore } from '../src/core/store/store.js';
import { javaPlugin } from '../src/lang/java/index.js';
import { tmpDir, writeTree } from './helpers.js';

const POM = (a: string, deps: string[] = [], modDeps: string[] = []) => `<project><groupId>com.shop</groupId><artifactId>${a}</artifactId><dependencies>${[
  ...deps.map((d) => `<dependency><groupId>org.springframework.boot</groupId><artifactId>${d}</artifactId></dependency>`),
  ...modDeps.map((d) => `<dependency><groupId>com.shop</groupId><artifactId>${d}</artifactId></dependency>`),
].join('')}</dependencies></project>`;
const APP = (pkg: string) => `package ${pkg};\nimport org.springframework.boot.autoconfigure.SpringBootApplication;\n@SpringBootApplication\npublic class App {\n  public static void main(String[] args) {}\n}\n`;
const java = (lines: string[]): string => lines.join('\n') + '\n';

async function ws(files: Record<string, string>): Promise<string> {
  const r = tmpDir();
  writeTree(r, files);
  initRoot(r);
  await indexWorkspace(r);
  return r;
}
const q = (r: string, sql: string): any[] => {
  const s = openStore(dbPath(r));
  try {
    return s.db.prepare(sql).all() as any[];
  } finally {
    s.close();
  }
};

beforeAll(async () => {
  await javaPlugin.init();
});

describe('P2 review fixes', () => {
  it('unresolvable spring.application.name falls back to the directory name; unknown context-path is ignored', async () => {
    const r = await ws({
      'billing/pom.xml': POM('billing', ['spring-boot-starter-web']),
      'billing/src/main/resources/application.yml': 'spring:\n  application:\n    name: ${APP_NAME}\nserver:\n  servlet:\n    context-path: ${CTX}\n',
      'billing/src/main/java/b/App.java': APP('b'),
    });
    expect(q(r, 'SELECT service_name, context_path FROM modules')).toEqual([{ service_name: 'billing', context_path: null }]);
  });

  it('feign url present only in some profiles keeps the name-based variant', async () => {
    const r = await ws({
      'users/pom.xml': POM('users', ['spring-boot-starter-web']),
      'users/src/main/resources/application.yml': 'spring:\n  application:\n    name: user-service\nserver:\n  port: 8082\n',
      'users/src/main/java/u/App.java': APP('u'),
      'users/src/main/java/u/C.java': 'package u;\n@RestController\npublic class C {\n  @GetMapping("/users/{id}")\n  public String get(Long id) { return ""; }\n}\n',
      'other/pom.xml': POM('other', ['spring-boot-starter-web']),
      'other/src/main/resources/application.yml': 'spring:\n  application:\n    name: other\n',
      'other/src/main/java/o/App.java': APP('o'),
      'other/src/main/java/o/C.java': 'package o;\n@RestController\npublic class C {\n  @GetMapping("/users/{id}")\n  public String get(Long id) { return ""; }\n}\n',
      'orders/pom.xml': `<project><groupId>com.shop</groupId><artifactId>orders</artifactId><dependencies><dependency><groupId>org.springframework.cloud</groupId><artifactId>spring-cloud-starter-openfeign</artifactId></dependency></dependencies></project>`,
      'orders/src/main/resources/application.yml': 'clients:\n  user:\n    url: ""\n',
      'orders/src/main/resources/application-dev.yml': 'clients:\n  user:\n    url: http://localhost:9999\n',
      'orders/src/main/java/x/UserClient.java': 'package x;\n@FeignClient(name = "user-service", url = "${clients.user.url}")\npublic interface UserClient {\n  @GetMapping("/users/{id}")\n  String get(Long id);\n}\n',
    });
    const rc = q(r, `SELECT rc.confidence, s.fqn FROM remote_calls rc JOIN endpoints e ON e.id = rc.endpoint_id JOIN symbols s ON s.id = e.symbol_id`);
    expect(rc).toEqual([{ confidence: 1, fqn: 'u.C#get(Long)' }]);
  });

  it('endpoints in a library module belong to the one service that depends on it', async () => {
    const r = await ws({
      'user-web/pom.xml': POM('user-web', ['spring-boot-starter-web']),
      'user-web/src/main/java/uw/UserController.java': java([
        'package uw;', 'import org.springframework.web.bind.annotation.*;', '@RestController', '@RequestMapping("/users")',
        'public class UserController {', '  @GetMapping("/{id}")', '  public String get(Long id) { return ""; }', '}',
      ]),
      'user-app/pom.xml': POM('user-app', ['spring-boot-starter'], ['user-web']),
      'user-app/src/main/resources/application.yml': 'spring:\n  application:\n    name: user-service\nserver:\n  servlet:\n    context-path: /api\n',
      'user-app/src/main/java/ua/App.java': APP('ua'),
      'orders/pom.xml': POM('orders', ['spring-boot-starter-web']),
      'orders/src/main/java/o/C.java': java([
        'package o;', 'import org.springframework.web.client.RestTemplate;', 'public class C {', '  private RestTemplate rt;',
        '  void m() { rt.getForObject("http://user-service/api/users/{id}", String.class, 1); }', '}',
      ]),
    });
    expect(q(r, 'SELECT e.path_norm, m.service_name FROM endpoints e JOIN modules m ON m.id = e.module_id')).toEqual([{ path_norm: '/api/users/{*}', service_name: 'user-service' }]);
    expect(q(r, 'SELECT s.fqn FROM remote_calls rc JOIN endpoints e ON e.id = rc.endpoint_id JOIN symbols s ON s.id = e.symbol_id')).toEqual([{ fqn: 'uw.UserController#get(Long)' }]);
  });

  it('a library shared by two services is not attributed to either', async () => {
    const r = await ws({
      'lib/pom.xml': POM('lib', ['spring-boot-starter-web']),
      'lib/src/main/java/l/C.java': java([
        'package l;', 'import org.springframework.web.bind.annotation.*;', '@RestController', 'public class C {',
        '  @GetMapping("/x")', '  public String x() { return ""; }', '}',
      ]),
      'a/pom.xml': POM('a', ['spring-boot-starter'], ['lib']),
      'a/src/main/java/a/App.java': APP('a'),
      'b/pom.xml': POM('b', ['spring-boot-starter'], ['lib']),
      'b/src/main/java/b/App.java': APP('b'),
    });
    expect(q(r, 'SELECT e.path_norm, m.path, m.service_name FROM endpoints e JOIN modules m ON m.id = e.module_id')).toEqual([{ path_norm: '/x', path: 'lib', service_name: null }]);
  });
});
