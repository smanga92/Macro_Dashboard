/**
 * Post-Event Refresh Cron Worker
 * Runs every minute. Checks for events that need 1-min or 30-min reassessment.
 * Schedule: "* * * * *" in render.yaml
 */
import 'dotenv/config';
import { runMigrations } from '../backend/src/migrations/run.js';
import { runPostEventDashboard } from '../backend/src/services/dashboardService.js';
import { getDb } from '../backend/src/utils/db.js';
import { log } from '../backend/src/utils/logger.js';

async function main() {
  runMigrations();
  const db = getDb();
  const now = new Date();

  // Find events needing 1-minute refresh (occurred 0-3 minutes ago, not yet done)
  const need1min = db.prepare(`
    SELECT * FROM calendar_events
    WHERE refresh_1min_done = 0
      AND event_time <= datetime('now')
      AND event_time >= datetime('now', '-3 minutes')
      AND impact IN ('high', 'medium')
  `).all();

  // Find events needing 30-minute refresh (occurred 29-33 minutes ago, not yet done)
  const need30min = db.prepare(`
    SELECT * FROM calendar_events
    WHERE refresh_30min_done = 0
      AND event_time <= datetime('now', '-29 minutes')
      AND event_time >= datetime('now', '-33 minutes')
      AND impact IN ('high', 'medium')
  `).all();

  const jobs = [
    ...need1min.map(e => ({ event: e, delay: '1min' })),
    ...need30min.map(e => ({ event: e, delay: '30min' })),
  ];

  if (jobs.length === 0) {
    console.log(`[${now.toISOString()}] No post-event jobs pending`);
    process.exit(0);
  }

  for (const { event, delay } of jobs) {
    try {
      console.log(`Running ${delay} refresh for: ${event.event_name}`);
      await runPostEventDashboard(event.id, delay);
    } catch (err) {
      log('cron', 'error', `Post-event job failed (${event.event_name}): ${err.message}`);
    }
  }

  process.exit(0);
}

main().catch(err => {
  console.error('Post-event cron failed:', err);
  process.exit(1);
});
