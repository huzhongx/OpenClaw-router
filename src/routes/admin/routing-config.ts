import { Router, Request, Response } from 'express';
import { getDb } from '../../db/connection';
import { adminAuth } from '../../middleware/admin-auth';
import {
  ROUTING_STRATEGIES, filterByCapabilities, getAutoPolicy, getDefaultStrategy, getScoredModels, isAutoRoutingEnabled, orderForTask,
} from '../../services/auto-routing';
import type { DetectedCapabilities, RoutingStrategy } from '../../types';

const router = Router();
router.use(adminAuth);

const isStrategy = (value: unknown): value is RoutingStrategy =>
  typeof value === 'string' && (ROUTING_STRATEGIES as string[]).includes(value);

function currentConfig() {
  const policy = getAutoPolicy();
  // what is stored, so the dashboard can tell "follows the default" from "set to the default"
  const stored = (key: string) => {
    const row = getDb().prepare('SELECT value FROM routing_config WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? '';
  };
  return {
    success: true,
    default_strategy: getDefaultStrategy(),
    auto_enabled: isAutoRoutingEnabled(),
    available_strategies: ROUTING_STRATEGIES,
    strategy_heavy: policy.heavyStrategy,
    strategy_light: policy.lightStrategy,
    strategy_heavy_set: stored('strategy_heavy') !== '',
    strategy_light_set: stored('strategy_light') !== '',
    heavy_to_light: policy.heavyToLight,
    light_to_heavy: policy.lightToHeavy,
  };
}

// GET /admin/routing/config
router.get('/config', (_req: Request, res: Response) => {
  const { success, ...config } = currentConfig();
  res.json(config);
});

// PUT /admin/routing/config
router.put('/config', (req: Request, res: Response) => {
  const db = getDb();
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const body = req.body || {};

  if (body.default_strategy !== undefined && !isStrategy(body.default_strategy)) {
    res.status(400).json({ error: { message: `Invalid strategy: ${body.default_strategy}` } });
    return;
  }
  // '' clears a tier's own strategy, so it follows the default one again
  for (const field of ['strategy_heavy', 'strategy_light'] as const) {
    if (body[field] !== undefined && body[field] !== '' && !isStrategy(body[field])) {
      res.status(400).json({ error: { message: `Invalid strategy for ${field}: ${body[field]}` } });
      return;
    }
  }

  const updates: Array<[key: string, value: string]> = [];
  if (body.default_strategy !== undefined) updates.push(['default_strategy', body.default_strategy]);
  if (body.auto_enabled !== undefined) updates.push(['auto_enabled', body.auto_enabled ? '1' : '0']);
  if (body.strategy_heavy !== undefined) updates.push(['strategy_heavy', body.strategy_heavy]);
  if (body.strategy_light !== undefined) updates.push(['strategy_light', body.strategy_light]);
  if (body.heavy_to_light !== undefined) updates.push(['auto_heavy_to_light', body.heavy_to_light ? '1' : '0']);
  if (body.light_to_heavy !== undefined) updates.push(['auto_light_to_heavy', body.light_to_heavy ? '1' : '0']);

  // routing_config is a key/value table and the newer keys may not exist yet
  const upsert = db.prepare(`
    INSERT INTO routing_config (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
  db.transaction(() => {
    for (const [key, value] of updates) upsert.run(key, value, now);
  })();

  res.json(currentConfig());
});

// GET /admin/routing/auto-preview — the order "auto" would try for a request shape.
// context_tokens (optional) lets the preview pretend the request is that big.
router.get('/auto-preview', (req: Request, res: Response) => {
  const { tools, vision, json_mode } = req.query;
  const tierParam = req.query.tier;
  const tier = tierParam === 'heavy' || tierParam === 'light' ? tierParam : null;
  const caps: DetectedCapabilities = {
    requiresTools: tools === '1' || tools === 'true',
    requiresVision: vision === '1' || vision === 'true',
    requiresJsonMode: json_mode === '1' || json_mode === 'true',
  };
  const policy = getAutoPolicy();
  // a strategy in the URL stands for both tiers; the cross-over switches stay as configured
  const effective = isStrategy(req.query.strategy)
    ? { ...policy, heavyStrategy: req.query.strategy, lightStrategy: req.query.strategy }
    : policy;
  const needed = Math.max(0, Number(req.query.context_tokens) || 0);

  const allModels = getScoredModels();
  const capable = filterByCapabilities(allModels, caps);
  const { ranked, notes } = orderForTask(capable.length > 0 ? capable : allModels, tier, effective, needed);

  res.json({
    capabilities: caps,
    strategy: tier === 'heavy' ? effective.heavyStrategy : tier === 'light' ? effective.lightStrategy : (effective.heavyStrategy),
    tier,
    policy: effective,
    context_tokens: needed,
    notes,
    total_active_models: allModels.length,
    matching_models: capable.length,
    candidates: ranked.slice(0, 10),
    selected: ranked[0] || null,
    fallbacks: ranked.slice(1, 5) || [],
  });
});

export default router;
