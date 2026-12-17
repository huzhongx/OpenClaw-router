import { Router, Request, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import { getDb } from '../../db/connection';
import { adminAuth } from '../../middleware/admin-auth';

const routeEntrySchema = z.object({
  provider_id: z.string().min(1),
  provider_model_id: z.string().min(1),
  priority: z.number().int().min(0).optional(),
  weight: z.number().int().min(1).optional(),
  // a switched-off entry stays in the chain but is skipped
  is_active: z.boolean().optional(),
});

const routePostSchema = z.object({
  model_id: z.string().min(1),
  display_name: z.string().optional(),
  strategy: z.enum(['priority', 'cheapest', 'quality', 'balanced', 'fastest']).optional(),
  entries: z.array(routeEntrySchema).min(1),
});

const routePutSchema = z.object({
  display_name: z.string().optional(),
  strategy: z.enum(['priority', 'cheapest', 'quality', 'balanced', 'fastest']).optional(),
  is_active: z.boolean().optional(),
  // a route without entries would resolve to nothing
  entries: z.array(routeEntrySchema).min(1).optional(),
});

const router = Router();
router.use(adminAuth);

// GET /admin/routes
router.get('/', (_req: Request, res: Response) => {
  const db = getDb();
  const routes = db.prepare('SELECT * FROM routes ORDER BY model_id').all() as any[];

  const result = routes.map(r => {
    const entries = db.prepare(
      'SELECT re.*, p.name as provider_name FROM route_entries re JOIN providers p ON re.provider_id = p.id WHERE re.route_id = ? ORDER BY re.priority ASC'
    ).all(r.id) as any[];
    return { ...r, entries };
  });

  res.json({ routes: result });
});

// POST /admin/routes
router.post('/', (req: Request, res: Response) => {
  const parsed = routePostSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(i => i.message).join(', ') } });
    return;
  }
  const db = getDb();
  const { model_id, display_name, strategy, entries } = parsed.data;

  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const id = uuidv4();

  const insertRoute = db.prepare(
    'INSERT INTO routes (id, model_id, display_name, strategy, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)'
  );
  // weight must be a bind parameter: this statement used to have one
  // placeholder fewer than the values passed to run(), so it always threw
  // "Too many parameter values were provided" and no route could be created.
  const insertEntry = db.prepare(
    'INSERT INTO route_entries (id, route_id, provider_id, provider_model_id, priority, weight, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );

  const tx = db.transaction(() => {
    insertRoute.run(id, model_id, display_name || model_id, strategy || 'priority', now, now);
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      insertEntry.run(uuidv4(), id, e.provider_id, e.provider_model_id, e.priority ?? i, e.weight ?? 1, e.is_active === false ? 0 : 1);
    }
  });

  try {
    tx();
  } catch (err: any) {
    if (err.message?.includes('UNIQUE')) {
      res.status(409).json({ error: { message: 'Route for this model_id already exists' } });
      return;
    }
    throw err;
  }

  res.json({ success: true, id });
});

// PUT /admin/routes/:id
router.put('/:id', (req: Request, res: Response) => {
  const parsed = routePutSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(i => i.message).join(', ') } });
    return;
  }
  const db = getDb();
  const { display_name, strategy, is_active, entries } = parsed.data;
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

  const route = db.prepare('SELECT id, model_id FROM routes WHERE id = ?').get(req.params.id) as { id: string; model_id: string } | undefined;
  if (!route) {
    res.status(404).json({ error: { message: 'Route not found' } });
    return;
  }

  db.transaction(() => {
    db.prepare(
      'UPDATE routes SET display_name = COALESCE(?, display_name), strategy = COALESCE(?, strategy), is_active = COALESCE(?, is_active), updated_at = ? WHERE id = ?'
    ).run(display_name || null, strategy || null, is_active !== undefined ? (is_active ? 1 : 0) : null, now, route.id);

    // A route takes over serving the model row of the same id, so the Active
    // switch must switch the whole id off — the Models page does the same in
    // the other direction.
    if (is_active !== undefined) {
      db.prepare('UPDATE models SET is_active = ?, updated_at = ? WHERE model_id = ?').run(is_active ? 1 : 0, now, route.model_id);
    }

    // Replace entries if provided. Delete + re-insert in the same transaction
    // as the fields above, so a failed insert (e.g. an unknown provider_id)
    // changes nothing at all.
    if (entries) {
      const insertEntry = db.prepare(
        'INSERT INTO route_entries (id, route_id, provider_id, provider_model_id, priority, weight, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      db.prepare('DELETE FROM route_entries WHERE route_id = ?').run(route.id);
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        insertEntry.run(uuidv4(), route.id, e.provider_id, e.provider_model_id, e.priority ?? i, e.weight ?? 1, e.is_active === false ? 0 : 1);
      }
    }
  })();

  res.json({ success: true });
});

// DELETE /admin/routes/:id
router.delete('/:id', (req: Request, res: Response) => {
  const db = getDb();
  db.prepare('DELETE FROM routes WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

export default router;
