import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../../db/connection';
import { adminAuth } from '../../middleware/admin-auth';
import { ModelAlreadyServedError, ModelIdTakenError, addModelForProvider, modelCreateSchema } from '../../services/model-catalog';

const modelPutSchema = z.object({
  display_name: z.string().optional(),
  provider_id: z.string().min(1).optional(),
  provider_model_id: z.string().min(1).optional(),
  input_price_per_1k: z.number().min(0).optional(),
  output_price_per_1k: z.number().min(0).optional(),
  max_tokens: z.number().int().positive().nullable().optional(),
  is_active: z.boolean().optional(),
  supports_tools: z.boolean().optional(),
  supports_vision: z.boolean().optional(),
  supports_json_mode: z.boolean().optional(),
  tier: z.enum(['heavy', 'light']).nullable().optional(),
  // position among the models of the same tier when "auto" picks one (lower first)
  tier_rank: z.number().int().min(0).max(99999).optional(),
  // context window in tokens; null = use what the provider's model list reported
  context_window: z.number().int().positive().nullable().optional(),
});

const router = Router();
router.use(adminAuth);

// GET /admin/models
router.get('/', (_req: Request, res: Response) => {
  const db = getDb();
  const models = db.prepare(
    'SELECT m.*, p.name as provider_name, p.type as provider_type FROM models m JOIN providers p ON m.provider_id = p.id ORDER BY m.model_id'
  ).all() as any[];
  res.json({ models });
});

// POST /admin/models
router.post('/', (req: Request, res: Response) => {
  const parsed = modelCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(i => i.message).join(', ') } });
    return;
  }
  const db = getDb();
  try {
    // A free id becomes a new model; an id that already exists gets this
    // provider as its next fallback.
    const added = db.transaction(() => addModelForProvider(db, parsed.data))();
    res.json({ success: true, id: added.id, model_id: added.model_id, attached: !!added.attached, priority: added.attached?.priority });
  } catch (err) {
    if (err instanceof ModelIdTakenError || err instanceof ModelAlreadyServedError) {
      res.status(409).json({ error: { message: err.message } });
      return;
    }
    throw err;
  }
});

// PUT /admin/models/:id
router.put('/:id', (req: Request, res: Response) => {
  const parsed = modelPutSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(i => i.message).join(', ') } });
    return;
  }
  const db = getDb();
  const { display_name, provider_id, provider_model_id, input_price_per_1k, output_price_per_1k, max_tokens, is_active, supports_tools, supports_vision, supports_json_mode } = parsed.data;
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

  db.prepare(
    `UPDATE models SET
      display_name = COALESCE(?, display_name), provider_id = COALESCE(?, provider_id),
      provider_model_id = COALESCE(?, provider_model_id),
      input_price_per_1k = COALESCE(?, input_price_per_1k), output_price_per_1k = COALESCE(?, output_price_per_1k),
      max_tokens = ?, supports_tools = COALESCE(?, supports_tools),
      supports_vision = COALESCE(?, supports_vision), supports_json_mode = COALESCE(?, supports_json_mode),
      is_active = COALESCE(?, is_active), updated_at = ?
    WHERE id = ?`
  ).run(
    display_name || null, provider_id || null, provider_model_id || null,
    input_price_per_1k ?? null, output_price_per_1k ?? null,
    max_tokens !== undefined ? max_tokens : null,
    supports_tools !== undefined ? (supports_tools ? 1 : 0) : null,
    supports_vision !== undefined ? (supports_vision ? 1 : 0) : null,
    supports_json_mode !== undefined ? (supports_json_mode ? 1 : 0) : null,
    is_active !== undefined ? (is_active ? 1 : 0) : null,
    now, req.params.id
  );

  // tier can be set or cleared (null); the UPDATE above relies on COALESCE,
  // which cannot clear a value, so it is written separately.
  if (parsed.data.tier !== undefined) {
    db.prepare('UPDATE models SET tier = ?, updated_at = ? WHERE id = ?').run(parsed.data.tier, now, req.params.id);
  }
  // Same for the context window (null = back to what the provider reported); the rank is a plain number.
  if (parsed.data.context_window !== undefined) {
    db.prepare('UPDATE models SET context_window = ?, updated_at = ? WHERE id = ?').run(parsed.data.context_window, now, req.params.id);
  }
  if (parsed.data.tier_rank !== undefined) {
    db.prepare('UPDATE models SET tier_rank = ?, updated_at = ? WHERE id = ?').run(parsed.data.tier_rank, now, req.params.id);
  }

  // A route of the same id takes over serving a model once another provider is
  // attached to it. The Active switch on the Models page must still switch the
  // id off, so it applies to that route too.
  if (parsed.data.is_active !== undefined) {
    db.prepare('UPDATE routes SET is_active = ?, updated_at = ? WHERE model_id = (SELECT model_id FROM models WHERE id = ?)')
      .run(parsed.data.is_active ? 1 : 0, now, req.params.id);
  }

  res.json({ success: true });
});

// DELETE /admin/models/:id
router.delete('/:id', (req: Request, res: Response) => {
  const db = getDb();
  db.transaction(() => {
    // The route of the same id (created when another provider was attached)
    // would keep serving the id at price 0, so it goes with the model.
    db.prepare('DELETE FROM routes WHERE model_id IN (SELECT model_id FROM models WHERE id = ?)').run(req.params.id);
    db.prepare('DELETE FROM models WHERE id = ?').run(req.params.id);
  })();
  res.json({ success: true });
});

export default router;
