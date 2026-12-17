import type { ChatCompletionRequest, DetectedCapabilities, RoutingStrategy, ScoredModel } from '../types';
import type { TaskTier } from './task-tier';
import { getDb } from '../db/connection';
import { getQualityScore, getLatencyP50 } from './quality-scores';
import { estimateTokens } from './token-counter';

export const ROUTING_STRATEGIES: RoutingStrategy[] = ['priority', 'cheapest', 'quality', 'balanced', 'fastest'];

export function detectCapabilities(request: ChatCompletionRequest): DetectedCapabilities {
  const requiresTools = !!(request.tools && request.tools.length > 0);
  const requiresVision = request.messages.some(msg => {
    if (typeof msg.content === 'string') return false;
    if (Array.isArray(msg.content)) {
      return msg.content.some(part =>
        part.type === 'image_url' || part.type === 'image' || part.type === 'input_image'
      );
    }
    return false;
  });
  const requiresJsonMode = !!(
    request.response_format &&
    typeof request.response_format === 'object' &&
    (request.response_format.type === 'json_object' || request.response_format.type === 'json_schema')
  );
  return { requiresTools, requiresVision, requiresJsonMode };
}

/**
 * Every model "auto" may pick, with what the choice depends on. Ordered by
 * tier_rank, then by id, so the "priority" strategy is stable: the same
 * configuration always yields the same order, which keeps a conversation on
 * one model and lets provider prompt caches survive.
 *
 * contextWindow is the model's own value when set, otherwise the largest
 * window a provider's model list reported for it or for any provider serving
 * the same id through its route; null when nothing is known.
 */
export function getScoredModels(): ScoredModel[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT m.*, p.name as provider_name,
      COALESCE(m.context_window, (
        SELECT MAX(json_extract(d.meta_json, '$.contextWindow'))
        FROM discovered_models d
        WHERE d.listed = 1 AND (
          (d.provider_id = m.provider_id AND d.model_id = m.provider_model_id)
          OR EXISTS (
            SELECT 1 FROM route_entries re JOIN routes r ON r.id = re.route_id
            WHERE r.model_id = m.model_id AND re.provider_id = d.provider_id AND re.provider_model_id = d.model_id
          )
        )
      )) AS effective_context_window
    FROM models m JOIN providers p ON m.provider_id = p.id
    WHERE m.is_active = 1 AND p.is_active = 1
    ORDER BY m.tier_rank ASC, m.model_id ASC
  `).all() as any[];
  return rows.map(row => ({
    modelId: row.model_id,
    displayName: row.display_name,
    providerId: row.provider_id,
    providerName: row.provider_name,
    providerModelId: row.provider_model_id,
    inputPricePer1k: row.input_price_per_1k,
    outputPricePer1k: row.output_price_per_1k,
    blendedCost: 0.3 * row.input_price_per_1k + 0.7 * row.output_price_per_1k,
    qualityScore: getQualityScore(row.model_id),
    latencyP50: getLatencyP50(row.model_id, row.provider_name),
    supportsTools: !!row.supports_tools,
    supportsVision: !!row.supports_vision,
    supportsJsonMode: !!row.supports_json_mode,
    tier: row.tier === 'heavy' || row.tier === 'light' ? row.tier : null,
    tierRank: row.tier_rank ?? 100,
    contextWindow: row.effective_context_window ?? null,
  }));
}

export function filterByCapabilities(models: ScoredModel[], caps: DetectedCapabilities): ScoredModel[] {
  return models.filter(m => {
    if (caps.requiresTools && !m.supportsTools) return false;
    if (caps.requiresVision && !m.supportsVision) return false;
    if (caps.requiresJsonMode && !m.supportsJsonMode) return false;
    return true;
  });
}

/** Rank by a strategy. Ties fall back to the tier order, then to the id. */
export function rankByStrategy(models: ScoredModel[], strategy: RoutingStrategy): ScoredModel[] {
  const arr = [...models];
  const byOrder = (a: ScoredModel, b: ScoredModel) => (a.tierRank ?? 100) - (b.tierRank ?? 100) || a.modelId.localeCompare(b.modelId);
  switch (strategy) {
    case 'cheapest':
      arr.sort((a, b) => a.blendedCost - b.blendedCost || byOrder(a, b));
      break;
    case 'quality':
      arr.sort((a, b) => b.qualityScore - a.qualityScore || a.blendedCost - b.blendedCost || byOrder(a, b));
      break;
    case 'balanced': {
      const maxCost = Math.max(...arr.map(m => m.blendedCost), 0.001);
      arr.sort((a, b) => {
        const aScore = 0.5 * (a.qualityScore / 100) + 0.5 * (1 - a.blendedCost / maxCost);
        const bScore = 0.5 * (b.qualityScore / 100) + 0.5 * (1 - b.blendedCost / maxCost);
        return bScore - aScore || a.blendedCost - b.blendedCost || byOrder(a, b);
      });
      break;
    }
    case 'fastest':
      arr.sort((a, b) => {
        if (a.latencyP50 === null && b.latencyP50 === null) return byOrder(a, b);
        if (a.latencyP50 === null) return 1;
        if (b.latencyP50 === null) return -1;
        return a.latencyP50 - b.latencyP50 || byOrder(a, b);
      });
      break;
    case 'priority':
    default:
      // the caller's order is the configured order
      break;
  }
  return arr;
}

// ---- configuration ---------------------------------------------------------

function readConfig(key: string): string | undefined {
  const row = getDb().prepare('SELECT value FROM routing_config WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

function isStrategy(value: unknown): value is RoutingStrategy {
  return typeof value === 'string' && (ROUTING_STRATEGIES as string[]).includes(value);
}

export function getDefaultStrategy(): RoutingStrategy {
  const value = readConfig('default_strategy');
  return isStrategy(value) ? value : 'priority';
}

export function isAutoRoutingEnabled(): boolean {
  return readConfig('auto_enabled') !== '0';
}

/** How model "auto" chooses between the two tiers. */
export interface AutoPolicy {
  heavyStrategy: RoutingStrategy;
  lightStrategy: RoutingStrategy;
  /** a heavy task may end on light models once the heavy ones are exhausted */
  heavyToLight: boolean;
  /** a light task may use heavy models once the light ones are exhausted, or when none can hold the request */
  lightToHeavy: boolean;
}

export function getAutoPolicy(): AutoPolicy {
  const fallback = getDefaultStrategy();
  const heavy = readConfig('strategy_heavy');
  const light = readConfig('strategy_light');
  return {
    heavyStrategy: isStrategy(heavy) ? heavy : fallback,
    lightStrategy: isStrategy(light) ? light : fallback,
    // defaults are the behaviour auto had before these switches existed
    heavyToLight: readConfig('auto_heavy_to_light') !== '0',
    lightToHeavy: readConfig('auto_light_to_heavy') === '1',
  };
}

// ---- request size ----------------------------------------------------------

/** What an image roughly costs, whatever its encoding. Its bytes are not counted as text. */
const IMAGE_TOKENS = 1600;
/** Room left for the answer when the client does not say. */
const DEFAULT_OUTPUT_TOKENS = 4096;
/** A long requested output does not rule a model out on its own. */
const OUTPUT_RESERVE_CAP = 16384;

function collectStrings(node: unknown, into: string[], images: number[]): void {
  if (typeof node === 'string') {
    into.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectStrings(item, into, images);
    return;
  }
  if (node && typeof node === 'object') {
    const type = (node as { type?: unknown }).type;
    if (type === 'image' || type === 'image_url' || type === 'input_image') {
      images.push(1);
      return;
    }
    for (const value of Object.values(node)) collectStrings(value, into, images);
  }
}

/**
 * Rough size of a request in tokens: every string in the system prompt, the
 * messages and the tool definitions, plus a flat allowance per image. It only
 * has to tell "clearly too big for this model" from "probably fits" — a model
 * that is picked and then overflows is retried on the next one.
 */
export function estimateRequestTokens(request: ChatCompletionRequest): number {
  const strings: string[] = [];
  const images: number[] = [];
  collectStrings((request as { system?: unknown }).system, strings, images);
  collectStrings(request.messages, strings, images);
  collectStrings(request.tools, strings, images);
  return Math.ceil(estimateTokens(strings.join('\n')) * 1.1) + images.length * IMAGE_TOKENS;
}

/** Tokens a model's window must have room for: the request plus an answer. */
export function tokensNeeded(request: ChatCompletionRequest): number {
  const max = (request as { max_tokens?: unknown }).max_tokens;
  const reserve = typeof max === 'number' && max > 0 ? Math.min(max, OUTPUT_RESERVE_CAP) : DEFAULT_OUTPUT_TOKENS;
  return estimateRequestTokens(request) + reserve;
}

// ---- choosing ---------------------------------------------------------------

const fmtK = (tokens: number) => `${Math.round(tokens / 1000)}k`;
const fits = (m: ScoredModel, needed: number) => m.contextWindow == null || m.contextWindow >= needed;

/**
 * The order in which "auto" tries the models for a task tier:
 *   - no tier, or no model has one → the whole pool
 *   - the tier's own models first, in the tier's order
 *   - then the other tier's models, when the policy lets the task cross over
 *     (always when the tier has no model at all)
 * Models known to be too small for the request (`needed` tokens) are left out.
 * If that leaves a tier with nothing, its models are tried anyway and the
 * upstream decides — unless the other tier can hold the request and crossing
 * is allowed. The notes say what was decided, for the usage log.
 */
export function orderForTask(
  pool: ScoredModel[],
  tier: TaskTier | null | undefined,
  policy: AutoPolicy,
  needed = 0,
): { ranked: ScoredModel[]; notes: string[] } {
  const notes: string[] = [];
  const tooSmall = (models: ScoredModel[]) => models.filter(m => !fits(m, needed));
  const orAll = (fitted: ScoredModel[], all: ScoredModel[]) => (fitted.length > 0 ? fitted : all);
  const rank = (models: ScoredModel[], t: TaskTier) => rankByStrategy(models, t === 'heavy' ? policy.heavyStrategy : policy.lightStrategy);
  const tiered = pool.filter(m => m.tier);

  if (!tier || tiered.length === 0) {
    // no tiers in play: the task's own strategy ranks the whole pool
    const strategy = tier === 'light' ? policy.lightStrategy : policy.heavyStrategy;
    const fitting = pool.filter(m => fits(m, needed));
    const sized = orAll(fitting, pool);
    // only say "skipped" when something really was
    if (sized !== pool && fitting.length < pool.length) {
      notes.push(`上下文约 ${fmtK(needed)} tokens，跳过窗口不够的 ${tooSmall(pool).map(m => m.modelId).join('、')}`);
    }
    return { ranked: rankByStrategy(sized, strategy), notes };
  }

  const otherTier: TaskTier = tier === 'heavy' ? 'light' : 'heavy';
  const ownAll = tiered.filter(m => m.tier === tier);
  const otherAll = tiered.filter(m => m.tier === otherTier);
  const ownFits = ownAll.filter(m => fits(m, needed));
  const otherFits = otherAll.filter(m => fits(m, needed));
  const mayCross = tier === 'heavy' ? policy.heavyToLight : policy.lightToHeavy;
  const skipped = tooSmall(ownAll);
  const sizeNote = `上下文约 ${fmtK(needed)} tokens`;

  let own: ScoredModel[];
  let other: ScoredModel[];
  if (ownAll.length === 0) {
    // the tier has no model at all: the other tier is all there is
    own = [];
    other = orAll(otherFits, otherAll);
  } else if (ownFits.length === 0 && otherFits.length > 0 && mayCross) {
    // nothing of this tier can hold the request, but the other tier can
    own = [];
    other = otherFits;
    notes.push(`${sizeNote}，${tier} 档没有放得下的模型，改用 ${otherTier}`);
  } else {
    own = orAll(ownFits, ownAll);
    other = mayCross ? orAll(otherFits, otherAll) : [];
    if (skipped.length && ownFits.length > 0) notes.push(`${sizeNote}，跳过窗口不够的 ${skipped.map(m => m.modelId).join('、')}`);
    else if (skipped.length) notes.push(`${sizeNote}，${tier} 档没有窗口够大的模型，仍按顺序尝试`);
  }
  return { ranked: [...rank(own, tier), ...rank(other, otherTier)], notes };
}

/**
 * Backwards-compatible entry point: one strategy for both tiers and the
 * default cross-over behaviour, without looking at the request size.
 */
export function rankAutoCandidates(pool: ScoredModel[], strategy: RoutingStrategy, tier?: TaskTier | null): ScoredModel[] {
  return orderForTask(pool, tier, { heavyStrategy: strategy, lightStrategy: strategy, heavyToLight: true, lightToHeavy: false }).ranked;
}

export interface AutoRouteResult {
  selectedModelId: string;
  fallbackModelIds: string[];
  candidates: ScoredModel[];
  /** what was decided about the request size and the tiers, for the usage log */
  notes: string[];
}

/** Pick the model chain for a `model: "auto"` request: the selected model, then up to four fallbacks. */
export function autoRoute(request: ChatCompletionRequest, tier?: TaskTier | null, policy: AutoPolicy = getAutoPolicy()): AutoRouteResult {
  const caps = detectCapabilities(request);
  const allModels = getScoredModels();
  const capable = filterByCapabilities(allModels, caps);
  const pool = capable.length > 0 ? capable : allModels;
  const { ranked, notes } = orderForTask(pool, tier, policy, tokensNeeded(request));
  if (ranked.length === 0) return { selectedModelId: '', fallbackModelIds: [], candidates: [], notes };
  return {
    selectedModelId: ranked[0].modelId,
    fallbackModelIds: ranked.slice(1, 5).map(m => m.modelId),
    candidates: ranked,
    notes,
  };
}
