/**
 * Source Health Check Cron
 * Runs every 30 minutes. Pings enabled sources and marks health.
 * Schedule: "*/30 * * * *" in render.yaml
 */
import 'dotenv/config';
import { runMigrations } from '../backend/src/migrations/run.js';
import { checkSourceHealth } from '../backend/src/services/sourceService.js';
import { getDb } from '../backend/src/utils/db.js';

async function main() {
  runMigrations();
  const db = getDb();
  const sources = db.prepare('SELECT id, name FROM data_sources WHERE enabled = 1').all();

  console.log(`Checking health of ${sources.length} sources`);

  for (const source of sources) {
    try {
      const result = await checkSourceHealth(source.id);
      console.log(`${source.name}: ${result.status} (${result.duration_ms}ms)`);
    } catch (err) {
      console.error(`${source.name}: ERROR - ${err.message}`);
    }
  }

  process.exit(0);
}

main().catch(err => {
  console.error('Health check cron failed:', err);
  process.exit(1);
});
