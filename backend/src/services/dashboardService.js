import { getDb, generateId } from '../utils/db.js';
import { callAI, buildMorningPrompt, buildPostEventPrompt } from './aiService.js';
import { fetchCalendarEvents, fetchNewsHeadlines } from './sourceService.js';
import { log } from '../utils/logger.js';

// ── Main dashboard run ───────────────────────────────────────────

export async function runMorningDashboard() {
  log('dashboard', 'start', 'Morning dashboard run starting');
  const db = getDb();

  const assets = db.prepare('SELECT * FROM assets WHERE enabled = 1 ORDER BY display_order').all();
  const [calendarData, newsData] = await Promise.allSettled([
    fetchCalendarEvents(24),
    fetchNewsHeadlines(),
  ]);

  const calendarEvents = calendarData.status === 'fulfilled' ? calendarData.value.events : [];
  const headlines = newsData.status === 'fulfilled' ? newsData.value.headlines : [];

  // Store calendar events in DB
  await storeCalendarEvents(calendarEvents);

  const prompt = buildMorningPrompt(assets, headlines, calendarEvents, {});

  let aiResult, providerUsed, isStale = false;
  try {
    const { result, provider_id } = await callAI(prompt);
    aiResult = result;
    providerUsed = provider_id;
  } catch (err) {
    log('dashboard', 'error', `AI call failed: ${err.message}`);
    // Fall back to last snapshot
    const last = db.prepare('SELECT * FROM dashboard_snapshots ORDER BY created_at DESC LIMIT 1').get();
    if (last) {
      log('dashboard', 'warn', 'Using cached dashboard (stale)');
      db.prepare('UPDATE dashboard_snapshots SET is_stale = 1 WHERE id = ?').run(last.id);
      return { snapshot_id: last.id, stale: true };
    }
    throw err;
  }

  const parsed = parseAIResponse(aiResult);
  const snapshotId = await saveSnapshot(parsed, 'morning', 'scheduled', null, providerUsed, isStale);

  log('dashboard', 'success', `Morning dashboard saved (snapshot: ${snapshotId})`);
  return { snapshot_id: snapshotId, stale: false };
}

export async function runPostEventDashboard(eventId, delayLabel = '1min') {
  const db = getDb();
  const event = db.prepare('SELECT * FROM calendar_events WHERE id = ?').get(eventId);
  if (!event) throw new Error(`Event ${eventId} not found`);

  log('dashboard', 'start', `Post-event reassessment: ${event.event_name} (${delayLabel})`);

  const assets = db.prepare('SELECT * FROM assets WHERE enabled = 1 ORDER BY display_order').all();
  const [calendarData, newsData] = await Promise.allSettled([
    fetchCalendarEvents(6),
    fetchNewsHeadlines(),
  ]);

  const calendarEvents = calendarData.status === 'fulfilled' ? calendarData.value.events : [];
  const headlines = newsData.status === 'fulfilled' ? newsData.value.headlines : [];

  // Get last signals for comparison
  const lastSnapshot = db.prepare('SELECT * FROM dashboard_snapshots ORDER BY created_at DESC LIMIT 1').get();
  const previousSignals = lastSnapshot
    ? db.prepare('SELECT * FROM asset_signals WHERE snapshot_id = ?').all(lastSnapshot.id)
    : [];

  const prompt = buildPostEventPrompt(assets, event, headlines, previousSignals);

  let aiResult, providerUsed;
  try {
    const { result, provider_id } = await callAI(prompt);
    aiResult = result;
    providerUsed = provider_id;
  } catch (err) {
    log('dashboard', 'error', `AI call failed post-event: ${err.message}`);
    throw err;
  }

  const parsed = parseAIResponse(aiResult);
  const snapshotId = await saveSnapshot(parsed, 'post_event', `event_${delayLabel}`, eventId, providerUsed, false);

  // Mark event as processed
  const col = delayLabel === '1min' ? 'refresh_1min_done' : 'refresh_30min_done';
  db.prepare(`UPDATE calendar_events SET ${col} = 1 WHERE id = ?`).run(eventId);

  log('dashboard', 'success', `Post-event dashboard saved (${delayLabel}, snapshot: ${snapshotId})`);
  return { snapshot_id: snapshotId };
}

// ── Parsers & storage ────────────────────────────────────────────

function parseAIResponse(raw) {
  let text = raw.trim();
  // Strip markdown code fences if present
  text = text.replace(/^```json\n?/, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(text);
  } catch {
    log('dashboard', 'error', 'Failed to parse AI JSON response');
    return { regime_summary: 'Analysis unavailable (parse error)', assets: [] };
  }
}

async function saveSnapshot(parsed, type, trigger, eventId, providerUsed, isStale) {
  const db = getDb();
  const snapshotId = generateId();

  db.prepare(`
    INSERT INTO dashboard_snapshots
    (id, snapshot_type, trigger, event_id, regime_summary, asset_signals, ai_provider_used, is_stale)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    snapshotId, type, trigger, eventId || null,
    parsed.regime_summary || '',
    JSON.stringify(parsed.assets || []),
    providerUsed || null,
    isStale ? 1 : 0
  );

  // Save individual asset signals
  const insertSignal = db.prepare(`
    INSERT INTO asset_signals
    (id, snapshot_id, symbol, bias, confirmed, drivers, what_changed, what_would_flip, next_event, analyst_note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const asset of (parsed.assets || [])) {
    insertSignal.run(
      generateId(), snapshotId,
      asset.symbol, asset.bias || 'neutral',
      asset.confirmed ? 1 : 0,
      JSON.stringify(asset.drivers || []),
      asset.what_changed || '',
      asset.what_would_flip || '',
      asset.next_event || '',
      asset.analyst_note || ''
    );
  }

  return snapshotId;
}

async function storeCalendarEvents(events) {
  const db = getDb();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO calendar_events
    (id, source_id, event_time, currency, event_name, impact, forecast, previous, actual)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const e of events) {
    insert.run(e.id, e.source_id || null, e.event_time, e.currency, e.event_name, e.impact, e.forecast || null, e.previous || null, e.actual || null);
  }
}

// ── Latest dashboard fetch ───────────────────────────────────────

export function getLatestDashboard() {
  const db = getDb();
  const snapshot = db.prepare(`
    SELECT * FROM dashboard_snapshots ORDER BY created_at DESC LIMIT 1
  `).get();

  if (!snapshot) return null;

  const signals = db.prepare('SELECT * FROM asset_signals WHERE snapshot_id = ?').all(snapshot.id);
  const assets = db.prepare('SELECT * FROM assets WHERE enabled = 1 ORDER BY display_order').all();

  // Merge asset metadata with signals
  const signalMap = {};
  for (const s of signals) {
    signalMap[s.symbol] = {
      ...s,
      drivers: JSON.parse(s.drivers || '[]'),
    };
  }

  return {
    snapshot_id: snapshot.id,
    snapshot_type: snapshot.snapshot_type,
    trigger: snapshot.trigger,
    created_at: snapshot.created_at,
    is_stale: !!snapshot.is_stale,
    regime_summary: snapshot.regime_summary,
    ai_provider_used: snapshot.ai_provider_used,
    assets: assets.map(a => ({
      ...a,
      signal: signalMap[a.symbol] || null,
    })),
  };
}

export function getDashboardHistory(limit = 20) {
  const db = getDb();
  return db.prepare(`
    SELECT id, snapshot_type, trigger, event_id, regime_summary, ai_provider_used, is_stale, created_at
    FROM dashboard_snapshots ORDER BY created_at DESC LIMIT ?
  `).all(limit);
}
