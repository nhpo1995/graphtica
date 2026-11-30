import type { ArgValue, FrameworkPlugin } from '../core/types.js';
import { resolveArg } from './values.js';

const KAFKA_TEMPLATE = 'org.springframework.kafka.core.KafkaTemplate';

/** `kafkaTemplate.send("topic", …)` → produce channel; topic via literal / constant / @Value / config (spec §7.3). */
export const springKafkaProducer: FrameworkPlugin = {
  id: 'spring-kafka-producer',
  language: 'java',
  detect: { dependency: ['spring-kafka'], import: ['org.springframework.kafka'] },
  enrich(ctx) {
    const rows = ctx.db.prepare(`SELECT r.src_id, r.line, r.args_json FROM refs r JOIN symbols s ON s.id = r.src_id JOIN files f ON f.id = s.file_id
      WHERE f.module_id = ? AND r.kind = 'call' AND r.id = r.site_id AND r.target_name = 'send' AND r.receiver_type LIKE ?`)
      .all(ctx.module.id, `${KAFKA_TEMPLATE}%`) as { src_id: number; line: number; args_json: string | null }[];
    for (const r of rows) {
      const a = (r.args_json ? JSON.parse(r.args_json) : []) as ArgValue[];
      const topics = resolveArg(ctx.db, ctx.config, r.src_id, a[0] ?? { kind: 'unknown' });
      for (const name of topics) {
        ctx.emit.channel({ symbolId: r.src_id, moduleId: ctx.module.id, broker: 'kafka', direction: 'produce', name, line: r.line });
      }
    }
  },
};
