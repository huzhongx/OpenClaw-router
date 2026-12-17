/**
 * End-to-end diagnostic for the openclaw-router ↔ DashScope (qwen) integration.
 *
 * What it does:
 *   1. Pre-flight: verify DASHSCOPE_API_KEY, ROUTER_API_KEY, router reachability
 *   2. Diagnose any existing 'aliyun' provider (warn on wrong base_url)
 *   3. Idempotently seed a 'dashscope' provider (openai-compatible, /compatible-mode/v1)
 *   4. Idempotently seed the target model (default: qwen-plus) pointing to dashscope
 *   5. Run non-stream + stream chat completions through the router
 *   6. Report results; --cleanup removes the seeded records
 *
 * Usage:
 *   DASHSCOPE_API_KEY=sk-xxx ROUTER_API_KEY=ocr-xxx npx tsx scripts/test-qwen.ts
 *   npx tsx scripts/test-qwen.ts --model qwen-max --cleanup
 *   npx tsx scripts/test-qwen.ts --no-seed
 *   npx tsx scripts/test-qwen.ts --router-url http://localhost:3000
 *
 * Note: 'qwen3.7-plus' is NOT a real DashScope model. Real model names include
 * qwen-plus, qwen-max, qwen-turbo, qwen3-max-preview, qwen-coder-plus, etc.
 */
import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import { encrypt } from '../src/services/encryption';

const DASHSCOPE_BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const KNOWN_BAD_BASE = 'https://dashscope.aliyuncs.com/apps/anthropic'; // Anthropic-compat, not OpenAI-compat
const PROVIDER_NAME = 'dashscope';

// --- CLI args ---
const args = process.argv.slice(2);
function getArg(name: string, fallback?: string): string | undefined {
  const idx = args.findIndex(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (idx === -1) return fallback;
  const a = args[idx];
  const eq = a.indexOf('=');
  return eq >= 0 ? a.slice(eq + 1) : (args[idx + 1] || '');
}
const hasFlag = (name: string) => args.includes(`--${name}`);

const ROUTER_URL = getArg('router-url', 'http://localhost:3000')!;
const MODEL_ID = getArg('model', 'qwen-plus')!;
const NO_SEED = hasFlag('no-seed');
const CLEANUP = hasFlag('cleanup');
const NO_STREAM = hasFlag('no-stream');
const ONLY_STREAM = hasFlag('only-stream');

const DASHSCOPE_API_KEY = process.env.DASHSCOPE_API_KEY;
const ROUTER_API_KEY = process.env.ROUTER_API_KEY;
const DB_PATH = process.env.DB_PATH || './data/openclaw.db';

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

const out: string[] = [];
function log(line = '') { out.push(line); console.log(line); }
function section(title: string) {
  log('');
  log(`=== ${title} ===`);
}

function printResult(r: CheckResult) {
  const flag = r.ok ? '[ OK ]' : '[FAIL]';
  log(`${flag} ${r.name}`);
  log(`       ${r.detail}`);
}

function warn(message: string) {
  log(`[WARN] ${message}`);
}

// ---------- preflight ----------
async function preflight(): Promise<boolean> {
  section('Pre-flight');

  const checks: CheckResult[] = [];

  checks.push({
    name: 'DASHSCOPE_API_KEY env var',
    ok: !!DASHSCOPE_API_KEY,
    detail: DASHSCOPE_API_KEY
      ? `set (${DASHSCOPE_API_KEY.slice(0, 6)}…${DASHSCOPE_API_KEY.slice(-4)})`
      : 'missing — export DASHSCOPE_API_KEY=sk-xxx',
  });
  checks.push({
    name: 'ROUTER_API_KEY env var',
    ok: !!ROUTER_API_KEY,
    detail: ROUTER_API_KEY
      ? `set (${ROUTER_API_KEY.slice(0, 6)}…)`
      : 'missing — export ROUTER_API_KEY=<a router-issued API key>',
  });

  // Router reachability (try /admin/dashboard summary or root)
  try {
    const ctl = AbortSignal.timeout(5000);
    const res = await fetch(`${ROUTER_URL}/v1/models`, {
      method: 'GET',
      headers: ROUTER_API_KEY ? { Authorization: `Bearer ${ROUTER_API_KEY}` } : {},
      signal: ctl,
    }).catch(() => null);
    checks.push({
      name: `Router reachable at ${ROUTER_URL}`,
      ok: !!res,
      detail: res
        ? `GET /v1/models → ${res.status} ${res.statusText}`
        : 'no response — is the router running? Try: pm2 restart openclaw-router',
    });
  } catch (err: any) {
    checks.push({ name: `Router reachable at ${ROUTER_URL}`, ok: false, detail: err.message });
  }

  // DB open
  try {
    const db = new Database(DB_PATH, { readonly: true });
    const cnt = db.prepare('SELECT COUNT(*) as n FROM providers').get() as { n: number };
    db.close();
    checks.push({
      name: `DB open at ${DB_PATH}`,
      ok: true,
      detail: `providers table has ${cnt.n} rows`,
    });
  } catch (err: any) {
    checks.push({ name: `DB open at ${DB_PATH}`, ok: false, detail: err.message });
  }

  for (const c of checks) printResult(c);

  const allOk = checks.every(c => c.ok);
  if (!allOk) {
    log('');
    log('Pre-flight failed. Fix the issues above and re-run.');
  }
  return allOk;
}

// ---------- diagnose existing aliyun provider ----------
function diagnoseAliyun(): void {
  section('Diagnose existing "aliyun" provider (if any)');
  const db = new Database(DB_PATH, { readonly: true });
  const aliyun = db.prepare('SELECT id, name, type, base_url FROM providers WHERE name = ?').get('aliyun') as
    | { id: string; name: string; type: string; base_url: string }
    | undefined;
  db.close();

  if (!aliyun) {
    log('(no "aliyun" provider found — nothing to diagnose)');
    return;
  }

  log(`Found: type=${aliyun.type}  base_url=${aliyun.base_url}`);
  if (aliyun.base_url === KNOWN_BAD_BASE && aliyun.type === 'openai-compatible') {
    warn(`base_url "${KNOWN_BAD_BASE}" is the Anthropic-compat endpoint,`);
    warn(`but type is "openai-compatible". Mismatch → upstream will 404.`);
    warn(`Fix: UPDATE providers SET base_url = '${DASHSCOPE_BASE}' WHERE id = '${aliyun.id}';`);
  } else if (aliyun.base_url.startsWith('https://dashscope.aliyuncs.com/')) {
    log(`base_url looks like a DashScope endpoint — OK if /compatible-mode/v1`);
  } else {
    log(`base_url is unrelated to DashScope — leave as-is.`);
  }
}

// ---------- seed provider + model ----------
function seed(): { providerId: string; modelId: string; created: boolean } | null {
  section('Seed (idempotent)');
  if (NO_SEED) {
    log('--no-seed set — assuming provider & model already exist');
    const db = new Database(DB_PATH, { readonly: true });
    const p = db.prepare('SELECT id FROM providers WHERE name = ?').get(PROVIDER_NAME) as { id: string } | undefined;
    const m = db.prepare('SELECT id FROM models WHERE model_id = ?').get(MODEL_ID) as { id: string } | undefined;
    db.close();
    if (!p || !m) {
      log(`[FAIL] --no-seed but missing ${!p ? 'provider' : 'model'} — aborting`);
      return null;
    }
    log(`Using existing provider ${p.id}, model ${m.id}`);
    return { providerId: p.id, modelId: m.id, created: false };
  }

  const db = new Database(DB_PATH);
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  let created = false;

  // provider
  let providerId: string;
  const existing = db.prepare('SELECT id FROM providers WHERE name = ?').get(PROVIDER_NAME) as { id: string } | undefined;
  if (existing) {
    providerId = existing.id;
    log(`[ OK ] provider "${PROVIDER_NAME}" already exists (${providerId}) — verifying base_url`);
    db.prepare('UPDATE providers SET base_url = ?, type = ?, updated_at = ? WHERE id = ?')
      .run(DASHSCOPE_BASE, 'openai-compatible', now, providerId);
    log(`       base_url set to ${DASHSCOPE_BASE}`);
  } else {
    providerId = uuidv4();
    db.prepare(
      'INSERT INTO providers (id, name, type, base_url, api_key, is_active, priority, timeout_ms, max_retries, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 0, 30000, 1, ?, ?)'
    ).run(providerId, PROVIDER_NAME, 'openai-compatible', DASHSCOPE_BASE, encrypt(DASHSCOPE_API_KEY), now, now);
    created = true;
    log(`[ OK ] created provider "${PROVIDER_NAME}" (${providerId})`);
  }

  // model
  let modelRowId: string;
  const existingModel = db.prepare('SELECT id FROM models WHERE model_id = ?').get(MODEL_ID) as { id: string } | undefined;
  if (existingModel) {
    modelRowId = existingModel.id;
    log(`[ OK ] model "${MODEL_ID}" already exists (${modelRowId}) — verifying provider binding`);
    db.prepare('UPDATE models SET provider_id = ?, provider_model_id = ?, updated_at = ? WHERE id = ?')
      .run(providerId, MODEL_ID, now, modelRowId);
    log(`       bound to provider ${providerId}, upstream model "${MODEL_ID}"`);
  } else {
    modelRowId = uuidv4();
    db.prepare(
      'INSERT INTO models (id, model_id, display_name, provider_id, provider_model_id, input_price_per_1k, output_price_per_1k, max_tokens, supports_tools, supports_vision, supports_json_mode, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, NULL, 0, 0, 0, 1, ?, ?)'
    ).run(modelRowId, MODEL_ID, MODEL_ID, providerId, MODEL_ID, now, now);
    created = true;
    log(`[ OK ] created model "${MODEL_ID}" (${modelRowId})`);
  }

  db.close();
  return { providerId, modelId: modelRowId, created };
}

function cleanup(providerId: string, modelId: string) {
  section('Cleanup');
  const db = new Database(DB_PATH);
  const p = db.prepare('SELECT name FROM providers WHERE id = ?').get(providerId) as { name: string } | undefined;
  const m = db.prepare('SELECT model_id FROM models WHERE id = ?').get(modelId) as { model_id: string } | undefined;
  db.prepare('DELETE FROM models WHERE id = ?').run(modelId);
  log(`[ OK ] deleted model "${m?.model_id}" (${modelId})`);
  // Only delete provider if no other models reference it
  const remaining = db.prepare('SELECT COUNT(*) as n FROM models WHERE provider_id = ?').get(providerId) as { n: number };
  if (remaining.n === 0) {
    db.prepare('DELETE FROM providers WHERE id = ?').run(providerId);
    log(`[ OK ] deleted provider "${p?.name}" (${providerId}) — no other models bound`);
  } else {
    log(`[SKIP] provider "${p?.name}" still bound to ${remaining.n} other model(s), left in place`);
  }
  db.close();
}

// ---------- end-to-end chat calls ----------
async function callNonStream(): Promise<CheckResult> {
  const t0 = Date.now();
  try {
    const res = await fetch(`${ROUTER_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ROUTER_API_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL_ID,
        messages: [{ role: 'user', content: 'Reply with the single word: pong' }],
        max_tokens: 16,
        stream: false,
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    const ms = Date.now() - t0;
    let content = '';
    let finishReason = '';
    let usage: any = null;
    try {
      const j = JSON.parse(text);
      content = j.choices?.[0]?.message?.content ?? '';
      finishReason = j.choices?.[0]?.finish_reason ?? '';
      usage = j.usage ?? null;
    } catch { /* not JSON */ }
    const ok = res.ok && !!finishReason;
    return {
      name: `POST /v1/chat/completions (non-stream) model=${MODEL_ID}`,
      ok,
      detail: `status=${res.status}  latency=${ms}ms  finish_reason=${finishReason || '∅'}  ` +
              `content="${content.slice(0, 60).replace(/\n/g, ' ')}"  ` +
              `usage=${usage ? `${usage.total_tokens}t (p=${usage.prompt_tokens},c=${usage.completion_tokens})` : '∅'}` +
              (ok ? '' : `\n       body[0..200]=${text.slice(0, 200).replace(/\s+/g, ' ')}`),
    };
  } catch (err: any) {
    return {
      name: `POST /v1/chat/completions (non-stream) model=${MODEL_ID}`,
      ok: false,
      detail: `${err.name}: ${err.message}`,
    };
  }
}

async function callStream(): Promise<CheckResult> {
  const t0 = Date.now();
  try {
    const res = await fetch(`${ROUTER_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ROUTER_API_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL_ID,
        messages: [{ role: 'user', content: 'Count from 1 to 3, one number per line.' }],
        max_tokens: 64,
        stream: true,
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok || !res.body) {
      const text = await res.text();
      return {
        name: `POST /v1/chat/completions (stream) model=${MODEL_ID}`,
        ok: false,
        detail: `status=${res.status}  latency=${Date.now() - t0}ms  body[0..200]=${text.slice(0, 200).replace(/\s+/g, ' ')}`,
      };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = ''; let chunkCount = 0; let content = ''; let finishReason = ''; let sawDone = false; let usage: any = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunkCount++;
      buf += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, i); buf = buf.slice(i + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') { sawDone = true; continue; }
          try {
            const j = JSON.parse(payload);
            const d = j.choices?.[0]?.delta?.content;
            if (d) content += d;
            const fr = j.choices?.[0]?.finish_reason;
            if (fr) finishReason = fr;
            if (j.usage) usage = j.usage;
          } catch { /* malformed */ }
        }
      }
    }
    const ms = Date.now() - t0;
    return {
      name: `POST /v1/chat/completions (stream) model=${MODEL_ID}`,
      ok: !!finishReason || sawDone,
      detail: `status=200  latency=${ms}ms  chunks=${chunkCount}  finish_reason=${finishReason || '∅'}  ` +
              `sawDone=${sawDone}  content="${content.slice(0, 80).replace(/\n/g, '⏎')}"  ` +
              `usage=${usage ? `${usage.total_tokens}t` : '∅'}`,
    };
  } catch (err: any) {
    return {
      name: `POST /v1/chat/completions (stream) model=${MODEL_ID}`,
      ok: false,
      detail: `${err.name}: ${err.message}`,
    };
  }
}

// ---------- main ----------
async function main() {
  log('');
  log('=== openclaw-router ↔ DashScope (qwen) end-to-end test ===');
  log(`Router:  ${ROUTER_URL}`);
  log(`Model:   ${MODEL_ID}`);
  log(`Seed:    ${NO_SEED ? 'disabled' : 'enabled (idempotent)'}`);
  log(`Cleanup: ${CLEANUP ? 'yes' : 'no'}`);
  if (MODEL_ID === 'qwen3.7-plus') {
    warn(`"qwen3.7-plus" is NOT a real DashScope model — this test will fail at the upstream.`);
    warn(`Try --model qwen-plus instead.`);
  }

  if (!(await preflight())) process.exit(1);
  diagnoseAliyun();

  const seeded = seed();
  if (!seeded) process.exit(1);

  section('End-to-end calls');
  const results: CheckResult[] = [];
  if (!ONLY_STREAM) results.push(await callNonStream());
  if (!NO_STREAM) results.push(await callStream());
  for (const r of results) printResult(r);

  if (CLEANUP) cleanup(seeded.providerId, seeded.modelId);

  section('Summary');
  const passed = results.filter(r => r.ok).length;
  log(`Passed: ${passed}/${results.length}`);
  if (passed < results.length) {
    log('');
    log('Common fixes:');
    log('  - 404 model_not_found: model not in DB → check seed above, or pass --model qwen-plus');
    log('  - 401 invalid_api_key:  ROUTER_API_KEY is wrong or revoked');
    log('  - 502 upstream_error:   DashScope rejected — verify DASHSCOPE_API_KEY & model name on DashScope console');
    log('  - 404 from upstream:    base_url wrong; the "aliyun" provider above is the likely culprit');
    process.exit(1);
  }
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
