import fs from 'node:fs';
import path from 'node:path';
import { byCodeUnit } from '../src/core/format.js';
import { tmpDir, writeTree } from './helpers.js';

/** Shared by the P3b overlay tests: a parent folder with two service repos and a worktree of order-service. */

const POM = (name: string) => `<?xml version="1.0"?>
<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>com.shop</groupId>
  <artifactId>${name}</artifactId>
  <dependencies>
    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
    <dependency><groupId>org.springframework.cloud</groupId><artifactId>spring-cloud-starter-openfeign</artifactId></dependency>
  </dependencies>
</project>
`;
const YML = (name: string, port: number) => `spring:\n  application:\n    name: ${name}\nserver:\n  port: ${port}\n`;

const O = 'src/main/java/com/shop/order';
const U = 'src/main/java/com/shop/user';

/** order-service files of the main checkout */
export const ORDER_MAIN: Record<string, string> = {
  'pom.xml': POM('order-service'),
  'src/main/resources/application.yml': YML('order-service', 8080),
  [`${O}/OrderApplication.java`]: `package com.shop.order;

import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class OrderApplication {}
`,
  [`${O}/OrderController.java`]: `package com.shop.order;

import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/orders")
public class OrderController {
    private final OrderService orderService;

    public OrderController(OrderService orderService) {
        this.orderService = orderService;
    }

    @GetMapping("/{id}")
    public String get(@PathVariable Long id) {
        return orderService.find(id);
    }
}
`,
  [`${O}/OrderService.java`]: `package com.shop.order;

import org.springframework.stereotype.Service;

@Service
public class OrderService {
    private final UserClient users;

    public OrderService(UserClient users) {
        this.users = users;
    }

    public String find(Long id) {
        return users.get(id);
    }
}
`,
  [`${O}/UserClient.java`]: `package com.shop.order;

import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;

@FeignClient(name = "user-service")
public interface UserClient {
    @GetMapping("/users/{id}")
    String get(@PathVariable Long id);
}
`,
  [`${O}/Old.java`]: `package com.shop.order;

public class Old {
    public void legacyOnlyInMain() {}
}
`,
};

/** order-service files of the worktree: OrderService changed, Old deleted, NewOrderController added, port changed */
export const ORDER_WT: Record<string, string> = {
  ...Object.fromEntries(Object.entries(ORDER_MAIN).filter(([p]) => !p.endsWith('Old.java'))),
  '.gitignore': 'gen/\n',
  'gen/G.java': 'package gen;\npublic class G {}\n',
  'src/main/resources/application.yml': YML('order-service', 9090),
  [`${O}/OrderService.java`]: ORDER_MAIN[`${O}/OrderService.java`].replace('return users.get(id);', 'String u = users.get(id);\n        return u + "-onlyInWorktree";'),
  [`${O}/NewOrderController.java`]: `package com.shop.order;

import org.springframework.web.bind.annotation.*;

@RestController
public class NewOrderController {
    @PostMapping("/orders/new")
    public void createNew() {}
}
`,
};

export const USER: Record<string, string> = {
  'pom.xml': POM('user-service'),
  'src/main/resources/application.yml': YML('user-service', 8081),
  [`${U}/UserApplication.java`]: `package com.shop.user;

import org.springframework.boot.autoconfigure.SpringBootApplication;

@SpringBootApplication
public class UserApplication {}
`,
  [`${U}/UserController.java`]: `package com.shop.user;

import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/users")
public class UserController {
    private final OrderClient orders;

    public UserController(OrderClient orders) {
        this.orders = orders;
    }

    @GetMapping("/{id}")
    public String get(@PathVariable Long id) {
        orders.createNew();
        return "u";
    }
}
`,
  [`${U}/OrderClient.java`]: `package com.shop.user;

import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.PostMapping;

@FeignClient(name = "order-service")
public interface OrderClient {
    @PostMapping("/orders/new")
    void createNew();
}
`,
};

const prefix = (dir: string, files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([p, c]) => [`${dir}/${p}`, c]));

export interface OverlayFixture {
  /** main root (parent folder, holds .graphtica/) */
  root: string;
  /** the worktree of order-service */
  wt: string;
}

/**
 * parent/{order-service, user-service} (each a repo), and a worktree of order-service at
 * `parent/order-service-task1` (inside) or `<tmp>/elsewhere/order-service-task1` (outside).
 */
export function overlayFixture(where: 'inside' | 'outside' = 'inside'): OverlayFixture {
  const root = path.join(tmpDir(), 'parent');
  const wt = where === 'inside' ? path.join(root, 'order-service-task1') : path.join(tmpDir(), 'elsewhere', 'order-service-task1');
  const gitdir = path.join(root, 'order-service', '.git', 'worktrees', 'task1');
  writeTree(root, {
    '.graphtica/.keep': '',
    'order-service/.git/HEAD': 'ref: refs/heads/main\n',
    'order-service/.git/worktrees/task1/HEAD': 'ref: refs/heads/task1\n',
    'order-service/.git/worktrees/task1/commondir': '../..\n',
    'user-service/.git/HEAD': 'ref: refs/heads/main\n',
    ...prefix('order-service', ORDER_MAIN),
    ...prefix('user-service', USER),
  });
  writeTree(wt, { '.git': `gitdir: ${gitdir}\n`, ...ORDER_WT });
  return { root, wt };
}

/** The same workspace built physically: the parent with order-service holding the worktree's content. */
export function composedFixture(): string {
  const root = path.join(tmpDir(), 'parent');
  writeTree(root, {
    '.graphtica/.keep': '',
    'order-service/.git/HEAD': 'ref: refs/heads/task1\n',
    'user-service/.git/HEAD': 'ref: refs/heads/main\n',
    ...prefix('order-service', ORDER_WT),
    ...prefix('user-service', USER),
  });
  return root;
}

/** Every file under `dir` (relative, `/`), sorted: to prove nothing was written there. */
export function listTree(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).replace(/\\/g, '/'))
    .sort(byCodeUnit);
}

export const ORDER_PKG = O;
export const USER_PKG = U;
