import fs from 'node:fs';
import path from 'node:path';

/**
 * Deterministic synthetic Spring workspace (P3 spec §5.2): `services` services of `filesPerService` Java files each.
 * Per service: application class, controllers, @Service classes, JPA entities + repositories, a Feign client to the
 * next service, a Kafka producer/listener pair, and plain DTO / util classes for the rest.
 */
export function generateWorkspace(dir: string, o: { services: number; filesPerService: number }): void {
  const write = (rel: string, text: string) => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  };
  write('pom.xml', `<project><modelVersion>4.0.0</modelVersion><groupId>bench</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging><modules>${
    Array.from({ length: o.services }, (_, i) => `<module>svc${i}</module>`).join('')}</modules></project>\n`);
  for (let s = 0; s < o.services; s++) {
    const svc = `svc${s}`;
    const pkg = `bench.${svc}`;
    const src = `${svc}/src/main/java/bench/${svc}`;
    const next = `svc${(s + 1) % o.services}`;
    write(`${svc}/pom.xml`, `<project><modelVersion>4.0.0</modelVersion><parent><groupId>bench</groupId><artifactId>parent</artifactId><version>1</version></parent><artifactId>${svc}</artifactId><dependencies>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
  <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-data-jpa</artifactId></dependency>
  <dependency><groupId>org.springframework.cloud</groupId><artifactId>spring-cloud-starter-openfeign</artifactId></dependency>
  <dependency><groupId>org.springframework.kafka</groupId><artifactId>spring-kafka</artifactId></dependency>
</dependencies></project>\n`);
    write(`${svc}/src/main/resources/application.yml`, `spring:\n  application:\n    name: ${svc}\nserver:\n  port: ${8000 + s}\n`);
    write(`${src}/App.java`, `package ${pkg};\nimport org.springframework.boot.autoconfigure.SpringBootApplication;\n@SpringBootApplication\npublic class App { public static void main(String[] a) {} }\n`);
    write(`${src}/client/NextClient.java`, `package ${pkg}.client;\nimport org.springframework.cloud.openfeign.FeignClient;\nimport org.springframework.web.bind.annotation.*;\n@FeignClient(name = "${next}")\npublic interface NextClient {\n    @GetMapping("/${next}/res0/{id}")\n    String get(@PathVariable("id") Long id);\n}\n`);
    write(`${src}/messaging/Producer.java`, `package ${pkg}.messaging;\nimport org.springframework.kafka.core.KafkaTemplate;\nimport org.springframework.stereotype.Component;\n@Component\npublic class Producer {\n    private final KafkaTemplate<String, String> kafka;\n    public Producer(KafkaTemplate<String, String> kafka) { this.kafka = kafka; }\n    public void publish(String v) { kafka.send("${svc}-events", v); }\n}\n`);
    write(`${src}/messaging/Listener.java`, `package ${pkg}.messaging;\nimport org.springframework.kafka.annotation.KafkaListener;\nimport org.springframework.stereotype.Component;\n@Component\npublic class Listener {\n    @KafkaListener(topics = "${next}-events")\n    public void on(String v) { }\n}\n`);
    let n = 5; // pom, yml not counted; App, NextClient, Producer, Listener + this counter start
    const resources = Math.max(1, Math.floor(o.filesPerService / 25));
    for (let r = 0; r < resources && n < o.filesPerService; r++, n += 5) {
      const R = `Res${r}`;
      write(`${src}/model/${R}.java`, `package ${pkg}.model;\nimport jakarta.persistence.*;\n@Entity\n@Table(name = "${svc}_res${r}")\npublic class ${R} {\n    @Id private Long id;\n    private String name;\n    public Long getId() { return id; }\n    public String getName() { return name; }\n}\n`);
      write(`${src}/repo/${R}Repository.java`, `package ${pkg}.repo;\nimport ${pkg}.model.${R};\nimport org.springframework.data.jpa.repository.JpaRepository;\npublic interface ${R}Repository extends JpaRepository<${R}, Long> { }\n`);
      write(`${src}/service/${R}Service.java`, `package ${pkg}.service;\nimport ${pkg}.model.${R};\nimport ${pkg}.repo.${R}Repository;\nimport ${pkg}.client.NextClient;\nimport ${pkg}.util.Util0;\nimport org.springframework.stereotype.Service;\n@Service\npublic class ${R}Service {\n    private final ${R}Repository repo;\n    private final NextClient next;\n    public ${R}Service(${R}Repository repo, NextClient next) { this.repo = repo; this.next = next; }\n    public ${R} find(Long id) {\n        String remote = next.get(id);\n        return repo.findById(id).orElse(null);\n    }\n    public String label(Long id) {\n        return Util0.trim(String.valueOf(id));\n    }\n}\n`);
      write(`${src}/web/${R}Controller.java`, `package ${pkg}.web;\nimport ${pkg}.model.${R};\nimport ${pkg}.service.${R}Service;\nimport org.springframework.web.bind.annotation.*;\n@RestController\n@RequestMapping("/${svc}/res${r}")\npublic class ${R}Controller {\n    private final ${R}Service service;\n    public ${R}Controller(${R}Service service) { this.service = service; }\n    @GetMapping("/{id}")\n    public ${R} get(@PathVariable Long id) {\n        return service.find(id);\n    }\n    @GetMapping("/{id}/label")\n    public String label(@PathVariable Long id) {\n        return service.label(id);\n    }\n}\n`);
      write(`${src}/dto/${R}Dto.java`, `package ${pkg}.dto;\npublic class ${R}Dto {\n    private Long id;\n    private String name;\n    public Long getId() { return id; }\n    public String getName() { return name; }\n}\n`);
    }
    for (let u = 0; n < o.filesPerService; u++, n++) {
      write(`${src}/util/Util${u}.java`, `package ${pkg}.util;\npublic class Util${u} {\n    public static String trim(String s) {\n        return s == null ? "" : s.trim();\n    }\n    public static int size(String s) {\n        return trim(s).length();\n    }\n}\n`);
    }
  }
}
