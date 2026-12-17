import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { getDb } from '../../db/connection';
import { adminAuth } from '../../middleware/admin-auth';
import { ModelAlreadyServedError, ModelIdTakenError, addModelForProvider, modelCreateSchema } from '../../services/model-catalog';
import { getDiscoveryState, syncActiveProviderModels, syncProviderModels } from '../../services/model-discovery';

const router = Router();
router.use(adminAuth);

const errorBody = (message: string) => ({ error: { message } });

const syncSchema = z.object({ provider_id: z.string().min(1).optional() });

// Same fields as POST /admin/models. The provider and upstream id come from the
// discovered row, never from the client; model_id falls back to the upstream id.
const confirmSchema = modelCreateSchema
  .omit({ provider_id: true, provider_model_id: true })
  .extend({ model_id: z.string().optional() });

// GET /admin/model-discovery
router.get('/', (_req: Request, res: Response) => {
  res.json(getDiscoveryState());
});

// POST /admin/model-discovery/sync  { provider_id? } — one provider, or all active ones
router.post('/sync', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = syncSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json(errorBody(parsed.error.issues.map(i => i.message).join(', ')));
      return;
    }
    let results;
    if (parsed.data.provider_id) {
      const provider = getDb().prepare('SELECT id FROM providers WHERE id = ?').get(parsed.data.provider_id);
      if (!provider) {
        res.status(404).json(errorBody('Provider not found'));
        return;
      }
      results = [await syncProviderModels(parsed.data.provider_id)];
    } else {
      results = await syncActiveProviderModels();
    }
    res.json({ ...getDiscoveryState(), results });
  } catch (err) {
    next(err);
  }
});

function setIgnored(ignored: boolean) {
  return (req: Request, res: Response) => {
    const info = getDb().prepare('UPDATE discovered_models SET status = ? WHERE id = ?').run(ignored ? 'ignored' : 'pending', req.params.id);
    if (info.changes === 0) {
      res.status(404).json(errorBody('Discovered model not found'));
      return;
    }
    res.json({ success: true });
  };
}

// POST /admin/model-discovery/:id/ignore | /unignore
router.post('/:id/ignore', setIgnored(true));
router.post('/:id/unignore', setIgnored(false));

// POST /admin/model-discovery/:id/confirm — price and tier are set, make the model routable
router.post('/:id/confirm', (req: Request, res: Response, next: NextFunction) => {
  try {
    const db = getDb();
    const discovered = db.prepare('SELECT id, provider_id, model_id FROM discovered_models WHERE id = ?').get(req.params.id) as
      | { id: string; provider_id: string; model_id: string }
      | undefined;
    if (!discovered) {
      res.status(404).json(errorBody('Discovered model not found'));
      return;
    }
    const parsed = confirmSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json(errorBody(parsed.error.issues.map(i => i.message).join(', ')));
      return;
    }
    const { model_id, ...fields } = parsed.data;
    // A free id becomes a new model; an id that already exists gets this
    // provider as its next fallback.
    const added = db.transaction(() => addModelForProvider(db, {
      ...fields,
      model_id: (model_id || '').trim() || discovered.model_id,
      provider_id: discovered.provider_id,
      provider_model_id: discovered.model_id,
    }))();
    res.json({ success: true, id: added.id, model_id: added.model_id, attached: !!added.attached, priority: added.attached?.priority });
  } catch (err) {
    if (err instanceof ModelIdTakenError || err instanceof ModelAlreadyServedError) {
      res.status(409).json(errorBody(err.message));
      return;
    }
    next(err);
  }
});

export default router;
