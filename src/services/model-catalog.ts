import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';

// Body of POST /admin/models, and of the model-discovery confirm endpoint.
export const modelCreateSchema = z.object({
  model_id: z.string().min(1),
  display_name: z.string().optional(),
  provider_id: z.string().min(1),
  provider_model_id: z.string().min(1),
  input_price_per_1k: z.number().min(0).optional(),
  output_price_per_1k: z.number().min(0).optional(),
  max_tokens: z.number().int().positive().optional(),
  supports_tools: z.boolean().optional(),
  supports_vision: z.boolean().optional(),
  supports_json_mode: z.boolean().optional(),
  // model "auto" tier; null / omitted = not in the auto pool
  tier: z.enum(['heavy', 'light']).nullable().optional(),
  // position among the models of the same tier when "auto" picks one (lower first)
  tier_rank: z.number().int().min(0).max(99999).optional(),
  // context window in tokens; null / omitted = use what the provider's model list reported
  context_window: z.number().int().positive().nullable().optional(),
});

export type ModelCreateInput = z.infer<typeof modelCreateSchema>;

export class ModelIdTakenError extends Error {
  constructor() {
    super('Model ID already exists');
    this.name = 'ModelIdTakenError';
  }
}

/** Create an active, routable row in `models`. Throws ModelIdTakenError when model_id is in use. */
export function insertModel(db: Database.Database, input: ModelCreateInput): { id: string; model_id: string } {
  const { model_id, display_name, provider_id, provider_model_id, input_price_per_1k, output_price_per_1k, max_tokens, supports_tools, supports_vision, supports_json_mode } = input;
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const id = uuidv4();
  try {
    db.prepare(
      'INSERT INTO models (id, model_id, display_name, provider_id, provider_model_id, input_price_per_1k, output_price_per_1k, max_tokens, supports_tools, supports_vision, supports_json_mode, tier, tier_rank, context_window, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)'
    ).run(id, model_id, display_name || model_id, provider_id, provider_model_id, input_price_per_1k || 0, output_price_per_1k || 0, max_tokens || null, supports_tools ? 1 : 0, supports_vision ? 1 : 0, supports_json_mode ? 1 : 0, input.tier || null, input.tier_rank ?? 100, input.context_window ?? null, now, now);
  } catch (err: any) {
    if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE' || String(err?.message).includes('UNIQUE')) throw new ModelIdTakenError();
    throw err;
  }
  return { id, model_id };
}

export class ModelAlreadyServedError extends Error {
  constructor(modelId: string) {
    super(`${modelId} is already served by this provider`);
    this.name = 'ModelAlreadyServedError';
  }
}

/** Does a router id exist, as a model row or as a route? */
export function isModelIdTaken(db: Database.Database, modelId: string): boolean {
  return !!db.prepare('SELECT 1 FROM models WHERE model_id = ? UNION ALL SELECT 1 FROM routes WHERE model_id = ? LIMIT 1').get(modelId, modelId);
}

/**
 * The same model id from another provider. A router id keeps a single `models`
 * row — it carries the id's price, tier and capabilities, and requests through
 * the route are billed at that price. Every further provider becomes the next
 * fallback of a route under the same id, created here when the model stood
 * alone. Throws ModelAlreadyServedError when that provider already serves the
 * id, ModelIdTakenError when it is the very model row.
 */
export function attachProviderToModel(
  db: Database.Database,
  modelId: string,
  providerId: string,
  providerModelId: string,
): { priority: number; routeCreated: boolean } {
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const insertEntry = db.prepare(
    'INSERT INTO route_entries (id, route_id, provider_id, provider_model_id, priority, weight, is_active) VALUES (?, ?, ?, ?, ?, 1, 1)'
  );
  let route = db.prepare('SELECT id FROM routes WHERE model_id = ?').get(modelId) as { id: string } | undefined;
  let routeCreated = false;

  if (!route) {
    const model = db.prepare('SELECT provider_id, provider_model_id, display_name, is_active FROM models WHERE model_id = ?').get(modelId) as
      | { provider_id: string; provider_model_id: string; display_name: string; is_active: number }
      | undefined;
    if (!model) throw new Error(`attachProviderToModel: no model or route named "${modelId}"`);
    if (model.provider_id === providerId && model.provider_model_id === providerModelId) throw new ModelIdTakenError();
    const routeId = uuidv4();
    // The route takes over serving the id, so it starts in the model's state.
    db.prepare('INSERT INTO routes (id, model_id, display_name, strategy, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(routeId, modelId, model.display_name || modelId, 'priority', model.is_active ? 1 : 0, now, now);
    insertEntry.run(uuidv4(), routeId, model.provider_id, model.provider_model_id, 0);
    route = { id: routeId };
    routeCreated = true;
  }

  const there = db.prepare('SELECT 1 FROM route_entries WHERE route_id = ? AND provider_id = ? AND provider_model_id = ?')
    .get(route.id, providerId, providerModelId);
  if (there) throw new ModelAlreadyServedError(modelId);

  // After the last entry, leaving room in between (existing chains step by 5 or 10).
  const max = db.prepare('SELECT MAX(priority) AS p FROM route_entries WHERE route_id = ?').get(route.id) as { p: number | null };
  const priority = (max.p === null ? -10 : max.p) + 10;
  insertEntry.run(uuidv4(), route.id, providerId, providerModelId, priority);
  db.prepare('UPDATE routes SET updated_at = ? WHERE id = ?').run(now, route.id);
  return { priority, routeCreated };
}

export interface AddedModel {
  model_id: string;
  /** set when a new model row was created */
  id?: string;
  /** set when the provider was attached to a model that already existed */
  attached?: { priority: number; routeCreated: boolean };
}

/**
 * Make a provider's upstream model available under a router id: a new model
 * when the id is free, otherwise the next fallback of the model that has it.
 * Call inside a transaction — attaching writes several rows.
 */
export function addModelForProvider(db: Database.Database, input: ModelCreateInput): AddedModel {
  if (isModelIdTaken(db, input.model_id)) {
    return { model_id: input.model_id, attached: attachProviderToModel(db, input.model_id, input.provider_id, input.provider_model_id) };
  }
  return insertModel(db, input);
}
