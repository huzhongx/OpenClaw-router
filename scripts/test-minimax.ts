/**
 * Diagnostic script: probe the upstream MiniMax provider directly to check
 * whether `MiniMax-M3` is currently healthy or still returning truncated streams.
 *
 * Runs three checks:
 *   1. GET  /v1/models               — connectivity + account validity
 *   2. POST /v1/chat/completions     — non-streaming (control)
 *   3. POST /v1/chat/completions     — streaming (the actual failure mode)
 *
 * Run with:  npx tsx scripts/test-minimax.ts
 */
import Database from 'better-sqlite3';
import { decrypt } from '../src/services/encryption';

const MINIMAX_PROVIDER_ID = '1572cd2e-527b-4046-af0f-a4588c7164ee';
const TARGET_MODEL = 'MiniMax-M3';
const BASE_URL = 'https://api.minimaxi.com/v1';

interface TestResult {
  name: string;
  status: number | 'NETERR';
  latencyMs: number;
  ok: boolean;
  detail: string;
}

async function timed<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const t0 = Date.now();
  const result = await fn();
  return { result, ms: Date.now() - t0 };
}

function row(s: string, width = 14): string {
  return s.padEnd(width, ' ');
}

function printResult(r: TestResult): void {
  const flag = r.ok ? '[ OK ]' : '[FAIL]';
  console.log(`${flag} ${row(r.name, 32)}  status=${String(r.status).padEnd(6)}  ${r.latencyMs}ms`);
  console.log(`       ${r.detail}`);
}

async function testModels(apiKey: string): Promise<TestResult> {
  try {
    const { result, ms } = await timed(() =>
      fetch(`${BASE_URL}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(15_000),
      }),
    );
    const text = await result.text();
    let modelCount = 0;
    let containsM3 = false;
    try {
      const j = JSON.parse(text);
      const list = j.data ?? j.models ?? [];
      modelCount = Array.isArray(list) ? list.length : 0;
      containsM3 = Array.isArray(list) && list.some((m: any) =>
        String(m.id ?? m.name ?? '').toLowerCase().includes('MiniMax-M3'.toLowerCase()),
      );
    } catch { /* not JSON — auth error or HTML page */ }
    return {
      name: 'GET /v1/models',
      status: result.status,
      latencyMs: ms,
      ok: result.ok,
      detail: result.ok
        ? `models=${modelCount}, contains ${TARGET_MODEL}=${containsM3}`
        : `body[0..200]=${text.slice(0, 200).replace(/\s+/g, ' ')}`,
    };
  } catch (err: any) {
    return {
      name: 'GET /v1/models',
      status: 'NETERR',
      latencyMs: 0,
      ok: false,
      detail: `${err.name}: ${err.message}`,
    };
  }
}

async function testNonStream(apiKey: string): Promise<TestResult> {
  try {
    const { result, ms } = await timed(() =>
      fetch(`${BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: TARGET_MODEL,
          messages: [{ role: 'user', content: 'Respond with the single word: pong' }],
          max_tokens: 16,
          stream: false,
        }),
        signal: AbortSignal.timeout(60_000),
      }),
    );
    const text = await result.text();
    let content = '';
    let finishReason = '';
    try {
      const j = JSON.parse(text);
      content = j.choices?.[0]?.message?.content ?? '';
      finishReason = j.choices?.[0]?.finish_reason ?? '';
    } catch { /* not JSON */ }
    return {
      name: 'POST /chat/completions (non-stream)',
      status: result.status,
      latencyMs: ms,
      ok: result.ok && !!finishReason,
      detail: `finish_reason=${finishReason || '∅'}, content="${content.slice(0, 60).replace(/\n/g, ' ')}"`,
    };
  } catch (err: any) {
    return {
      name: 'POST /chat/completions (non-stream)',
      status: 'NETERR',
      latencyMs: 0,
      ok: false,
      detail: `${err.name}: ${err.message}`,
    };
  }
}

async function testStream(apiKey: string): Promise<TestResult> {
  const ctl = new AbortController();
  const t0 = Date.now();
  try {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: TARGET_MODEL,
        messages: [{ role: 'user', content: 'Count from 1 to 5, one number per line.' }],
        max_tokens: 64,
        stream: true,
      }),
      signal: AbortSignal.timeout(60_000),
    });

    if (!res.ok || !res.body) {
      const text = await res.text();
      return {
        name: 'POST /chat/completions (stream)',
        status: res.status,
        latencyMs: Date.now() - t0,
        ok: false,
        detail: `body[0..200]=${text.slice(0, 200).replace(/\s+/g, ' ')}`,
      };
    }

    // Walk the SSE stream, tracking chunk count, content, and finish_reason.
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let chunkCount = 0;
    let content = '';
    let finishReason = '';
    let usage: any = null;
    let sawDone = false;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunkCount++;
      buf += decoder.decode(value, { stream: true });

      // Process complete SSE lines (data: ... \n\n)
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') {
            sawDone = true;
            continue;
          }
          try {
            const j = JSON.parse(payload);
            const delta = j.choices?.[0]?.delta?.content;
            if (delta) content += delta;
            const fr = j.choices?.[0]?.finish_reason;
            if (fr) finishReason = fr;
            if (j.usage) usage = j.usage;
          } catch { /* malformed chunk */ }
        }
      }
    }

    const ms = Date.now() - t0;
    return {
      name: 'POST /chat/completions (stream)',
      status: 200,
      latencyMs: ms,
      ok: !!finishReason || sawDone,
      detail: `chunks=${chunkCount}, finish_reason=${finishReason || '∅'}, sawDone=${sawDone}, ` +
             `content="${content.slice(0, 80).replace(/\n/g, '⏎')}", ` +
             `usage=${usage ? `${usage.total_tokens}t` : 'none'}`,
    };
  } catch (err: any) {
    return {
      name: 'POST /chat/completions (stream)',
      status: 'NETERR',
      latencyMs: Date.now() - t0,
      ok: false,
      detail: `${err.name}: ${err.message}`,
    };
  }
}

async function main(): Promise<void> {
  console.log(`\n=== MiniMax-M3 upstream diagnostic ===`);
  console.log(`Base URL: ${BASE_URL}`);
  console.log(`Model:    ${TARGET_MODEL}\n`);

  const db = new Database('./data/openclaw.db', { readonly: true });
  const row = db.prepare('SELECT name, api_key FROM providers WHERE id = ?').get(MINIMAX_PROVIDER_ID) as
    | { name: string; api_key: string | null }
    | undefined;
  db.close();

  if (!row) {
    console.error(`Provider ${MINIMAX_PROVIDER_ID} not found in DB`);
    process.exit(1);
  }
  if (!row.api_key) {
    console.error(`Provider "${row.name}" has no API key in DB`);
    process.exit(1);
  }

  const apiKey = decrypt(row.api_key);
  const keyPreview = apiKey ? `${apiKey.slice(0, 6)}…${apiKey.slice(-4)}` : '(empty)';
  console.log(`Provider: ${row.name}, key: ${keyPreview}\n`);

  const r1 = await testModels(apiKey);
  printResult(r1);

  if (!r1.ok) {
    console.log('\nSkipping chat tests — provider is not reachable / not authorized.\n');
  } else {
    console.log('');
    const r2 = await testNonStream(apiKey);
    printResult(r2);
    console.log('');
    const r3 = await testStream(apiKey);
    printResult(r3);
  }

  console.log('');
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
