import { v4 as uuidv4 } from 'uuid';
import pino from 'pino';
import type { DiscoveredModel, ProviderRow, ProviderSyncState, RemoteModel } from '../types';
import { config } from '../config';
import { getDb } from '../db/connection';
import { createProvider } from '../providers/registry';
import { rowToProviderConfig } from '../providers/router';

const logger = pino({ level: config.logLevel });
const nowStamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

export interface SyncResult {
  providerId: string;
  name: string;
  ok: boolean;
  count?: number;
  error?: string;
}

const inFlight = new Map<string, Promise<SyncResult>>();

/** List the models of one provider and record the outcome. Never rejects; concurrent calls share one request. */
export function syncProviderModels(providerId: string): Promise<SyncResult> {
  const running = inFlight.get(providerId);
  if (running) return running;
  const task = syncOne(providerId).finally(() => inFlight.delete(providerId));
  inFlight.set(providerId, task);
  return task;
}

/**
 * List the models of every active provider, in parallel. One provider failing
 * never affects the others. `minAgeMs` (used by the scheduled run) skips
 * providers that were listed that recently.
 */
export async function syncActiveProviderModels(minAgeMs = 0): Promise<SyncResult[]> {
  const db = getDb();
  const rows = db.prepare('SELECT id FROM providers WHERE is_active = 1 ORDER BY priority, name').all() as { id: string }[];
  const lastAttempted = db.prepare('SELECT attempted_at FROM model_sync_state WHERE provider_id = ?');
  const due = rows.filter(({ id }) => {
    if (!minAgeMs) return true;
    const state = lastAttempted.get(id) as { attempted_at: string } | undefined;
    if (!state) return true;
    const last = Date.parse(state.attempted_at.replace(' ', 'T') + 'Z');
    return !Number.isFinite(last) || Date.now() - last >= minAgeMs;
  });
  return Promise.all(due.map(({ id }) => syncProviderModels(id)));
}

async function syncOne(providerId: string): Promise<SyncResult> {
  try {
    return await listAndRecord(providerId);
  } catch (err: any) {
    // Unexpected failure (e.g. the provider was deleted mid-sync)
    logger.warn({ providerId, err }, 'Model discovery: sync crashed');
    return { providerId, name: '', ok: false, error: `sync failed: ${String(err?.message || err).slice(0, 200)}` };
  }
}

async function listAndRecord(providerId: string): Promise<SyncResult> {
  const db = getDb();
  const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(providerId) as ProviderRow | undefined;
  if (!provider) return { providerId, name: '', ok: false, error: 'Provider not found' };

  // Same key and base URL resolution as chat requests, env overrides included.
  let models: RemoteModel[];
  try {
    models = await createProvider(rowToProviderConfig(provider)).listModels();
  } catch (err: any) {
    const error = String(err?.message || err).slice(0, 300);
    db.prepare(`INSERT INTO model_sync_state (provider_id, attempted_at, error) VALUES (?, ?, ?)
      ON CONFLICT(provider_id) DO UPDATE SET attempted_at = excluded.attempted_at, error = excluded.error`)
      .run(providerId, nowStamp(), error);
    logger.warn({ providerId, provider: provider.name, error }, 'Model discovery: listing failed');
    return { providerId, name: provider.name, ok: false, error };
  }

  const stamp = nowStamp();
  db.transaction(() => {
    // Everything not re-listed below is gone from the provider's offering.
    db.prepare('UPDATE discovered_models SET listed = 0 WHERE provider_id = ?').run(providerId);
    const upsert = db.prepare(`
      INSERT INTO discovered_models (id, provider_id, model_id, display_name, meta_json, status, listed, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 1, ?, ?)
      ON CONFLICT(provider_id, model_id) DO UPDATE SET
        display_name = COALESCE(excluded.display_name, discovered_models.display_name),
        meta_json = excluded.meta_json,
        listed = 1,
        last_seen_at = excluded.last_seen_at`);
    for (const m of models) {
      upsert.run(uuidv4(), providerId, m.id, m.displayName || null, metaJson(m), stamp, stamp);
    }
  })();
  db.prepare(`INSERT INTO model_sync_state (provider_id, synced_at, attempted_at, model_count, error) VALUES (?, ?, ?, ?, NULL)
    ON CONFLICT(provider_id) DO UPDATE SET synced_at = excluded.synced_at, attempted_at = excluded.attempted_at, model_count = excluded.model_count, error = NULL`)
    .run(providerId, stamp, stamp, models.length);
  return { providerId, name: provider.name, ok: true, count: models.length };
}

const META_KEYS = ['ownedBy', 'createdAt', 'contextWindow', 'maxOutputTokens', 'inputPricePerToken', 'outputPricePerToken'] as const;

/** The facts worth showing next to a discovered model, minus the ones that have their own columns. */
function metaJson(m: RemoteModel): string | null {
  const meta: Record<string, unknown> = {};
  for (const key of META_KEYS) {
    if (m[key] !== undefined) meta[key] = m[key];
  }
  return Object.keys(meta).length ? JSON.stringify(meta) : null;
}

function parseMeta(json: string | null): DiscoveredModel['meta'] {
  if (!json) return null;
  try { return JSON.parse(json); } catch { return null; }
}

export interface DiscoveryState {
  auto_sync_hours: number;
  providers: ProviderSyncState[];
  models: DiscoveredModel[];
  unlisted: Array<{ model_id: string; provider_model_id: string; provider_name: string }>;
  // Every routable id with the providers that serve it, in fallback order.
  router_models: Array<{ model_id: string; providers: string[] }>;
}

/** Everything the discovery panel shows. Read-only; call after a sync to see its outcome. */
export function getDiscoveryState(): DiscoveryState {
  const db = getDb();
  const providers = db.prepare(`
    SELECT p.id, p.name, p.type, p.is_active, s.synced_at, s.attempted_at, s.model_count, s.error
    FROM providers p LEFT JOIN model_sync_state s ON s.provider_id = p.id
    ORDER BY p.priority, p.name`).all() as ProviderSyncState[];
  // A discovered model is "added" when its provider serves it under a router
  // id — as the model row itself, or as an entry of that model's route.
  const rows = db.prepare(`
    SELECT d.*, p.name AS provider_name, p.type AS provider_type,
      COALESCE(
        (SELECT m.model_id FROM models m WHERE m.provider_id = d.provider_id AND m.provider_model_id = d.model_id LIMIT 1),
        (SELECT r.model_id FROM route_entries re JOIN routes r ON r.id = re.route_id
          WHERE re.provider_id = d.provider_id AND re.provider_model_id = d.model_id LIMIT 1)
      ) AS router_model_id
    FROM discovered_models d JOIN providers p ON p.id = d.provider_id
    ORDER BY p.name, d.model_id`).all() as any[];
  // Routable models whose provider no longer lists them — only meaningful for
  // providers whose latest listing succeeded. A model row and a route entry of
  // the same provider and upstream id are one configured model (UNION dedupes).
  const unlisted = db.prepare(`
    SELECT x.model_id, x.provider_model_id, x.provider_name FROM (
      SELECT m.model_id, m.provider_model_id, m.provider_id, p.name AS provider_name
      FROM models m JOIN providers p ON p.id = m.provider_id
      UNION
      SELECT r.model_id, re.provider_model_id, re.provider_id, p.name AS provider_name
      FROM route_entries re JOIN routes r ON r.id = re.route_id JOIN providers p ON p.id = re.provider_id
    ) x
    JOIN model_sync_state s ON s.provider_id = x.provider_id AND s.error IS NULL
    WHERE NOT EXISTS (
      SELECT 1 FROM discovered_models d
      WHERE d.provider_id = x.provider_id AND d.model_id = x.provider_model_id AND d.listed = 1)
    ORDER BY x.provider_name, x.model_id`).all() as DiscoveryState['unlisted'];
  // The model row comes first for an id, then the route's entries by priority.
  const served = db.prepare(`
    SELECT m.model_id, p.name AS provider_name, 0 AS via_route, -1 AS ord
    FROM models m JOIN providers p ON p.id = m.provider_id
    UNION
    SELECT r.model_id, p.name AS provider_name, 1 AS via_route, re.priority AS ord
    FROM routes r JOIN route_entries re ON re.route_id = r.id JOIN providers p ON p.id = re.provider_id
    ORDER BY 1, 3, 4`).all() as Array<{ model_id: string; provider_name: string }>;
  const routerModels: DiscoveryState['router_models'] = [];
  for (const row of served) {
    let entry = routerModels[routerModels.length - 1];
    if (!entry || entry.model_id !== row.model_id) {
      entry = { model_id: row.model_id, providers: [] };
      routerModels.push(entry);
    }
    if (!entry.providers.includes(row.provider_name)) entry.providers.push(row.provider_name);
  }
  const models: DiscoveredModel[] = rows.map(row => ({
    id: row.id,
    provider_id: row.provider_id,
    provider_name: row.provider_name,
    provider_type: row.provider_type,
    model_id: row.model_id,
    display_name: row.display_name,
    meta: parseMeta(row.meta_json),
    status: row.status === 'ignored' ? 'ignored' : 'pending',
    listed: row.listed,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    router_model_id: row.router_model_id || null,
  }));
  return { auto_sync_hours: getModelDiscoveryIntervalMs() / 3_600_000, providers, models, unlisted, router_models: routerModels };
}

// ---- automatic sync ----

const DEFAULT_INTERVAL_HOURS = 24;
const INITIAL_DELAY_MS = 120_000;
// A scheduled run leaves providers alone that were listed this recently, so
// several cluster instances (or a restart loop) do not repeat the same request.
const SCHEDULED_MIN_AGE_MS = 10 * 60_000;

/** Milliseconds between automatic syncs: MODEL_DISCOVERY_INTERVAL_HOURS, default 24; 0 turns them off. */
export function getModelDiscoveryIntervalMs(raw: string | undefined = process.env.MODEL_DISCOVERY_INTERVAL_HOURS): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_INTERVAL_HOURS * 3_600_000;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours < 0) return DEFAULT_INTERVAL_HOURS * 3_600_000;
  return hours * 3_600_000;
}

/**
 * One scheduled pass. Returns null when every provider was listed too recently
 * to bother. The run touches third-party APIs from the background, so it leaves
 * a trace in the log even when everything goes well.
 */
export async function runScheduledModelDiscovery(): Promise<{ providers: number; models: number; failed: Array<{ provider: string; error?: string }> } | null> {
  const results = await syncActiveProviderModels(SCHEDULED_MIN_AGE_MS);
  if (results.length === 0) return null;
  const summary = {
    providers: results.length,
    models: results.reduce((sum, r) => sum + (r.count || 0), 0),
    failed: results.filter(r => !r.ok).map(r => ({ provider: r.name, error: r.error })),
  };
  logger.info(summary, 'Model discovery: scheduled sync done');
  return summary;
}

/** First run shortly after startup, then once per interval. Returns the interval timer, or null when disabled. */
export function startModelDiscoverySchedule(): NodeJS.Timeout | null {
  const interval = getModelDiscoveryIntervalMs();
  if (!interval) return null;
  const guarded = () => {
    runScheduledModelDiscovery().catch(err => logger.error({ err }, 'Model discovery: scheduled sync failed'));
  };
  setTimeout(guarded, Math.min(INITIAL_DELAY_MS, interval)).unref();
  const timer = setInterval(guarded, interval);
  timer.unref();
  return timer;
}
