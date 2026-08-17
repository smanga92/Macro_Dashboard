/**
 * Morning Dashboard Cron Worker
 * Runs as a standalone Render cron job.
 * Schedule: set in render.yaml to your morning time (e.g. "0 7 * * 1-5" for 07:00 UTC Mon-Fri)
 */
import 'dotenv/config';
import { runMigrations } from '../backend/src/migrations/run.js';
import { runMorningDashboard } from '../backend/src/services/dashboardService.js';
import { fetchCalendarEvents } from '../backend/src/services/sourceService.js';

async function main() {
  console.log(`[${new Date().toISOString()}] Morning dashboard cron starting`);
  runMigrations();

  // Also pre-fetch calendar events for the next 48h
  try {
    const result = await fetchCalendarEvents(48);
    console.log(`Calendar: fetched ${result.events.length} events`);
  } catch (err) {
    console.error('Calendar prefetch failed:', err.message);
  }

  const result = await runMorningDashboard();
  console.log(`Morning dashboard complete. Snapshot: ${result.snapshot_id} | Stale: ${result.stale}`);
  process.exit(0);
}

main().catch(err => {
  console.error('Morning cron failed:', err);
  process.exit(1);
});
