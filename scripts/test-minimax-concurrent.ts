/**
 * Concurrency + long-request stress test for MiniMax-M3.
 *
 * Goals:
 *  1. Replicate the 67% failure rate seen in production today.
 *  2. See if failure correlates with request size, output length, or concurrency.
 *
 * Strategy:
 *  - Spawn N parallel streaming requests per scenario.
 *  - For each, report status, finish_reason, contentLen, latency, verdict.
 *  - Tally pass/fail per scenario so we can spot a threshold.
 */
import Database from 'better-sqlite3';
import { decrypt } from '../src/services/encryption';

const MINIMAX_PROVIDER_ID = '1572cd2e-527b-4046-af0f-a4588c7164ee';
const TARGET_MODEL = 'MiniMax-M3';
const BASE_URL = 'https://api.minimaxi.com/v1';

const LONG_PROMPT = 'You are an expert engineer. Reference: '
  + 'Lorem ipsum dolor sit amet. '.repeat(1500)
  + '\n\nQuestion: What is the capital of France? Answer in one word.';

interface Attempt {
  idx: number;
  status: number | 'NETERR' | 'ABORT';
  latencyMs: number;
  chunkCount: number;
  contentLen: number;
  finishReason: string;
  sawDone: boolean;
  usage: string;
  error: string;
  ok: boolean;
}

async function runStream(idx: number, body: any, timeoutMs: number): Promise<Attempt> {
  const t0 = Date.now();
  try {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok || !res.body) {
      const text = await res.text();
      return {
        idx, status: res.status, latencyMs: Date.now() - t0, chunkCount: 0,
        contentLen: 0, finishReason: '', sawDone: false, usage: '',
        error: text.slice(0, 200).replace(/\s+/g, ' '), ok: false,
      };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = ''; let chunkCount = 0; let content = ''; let finishReason = '';
    let sawDone = false; let usage: any = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunkCount++;
      buf += decoder.decode(value, { stream: true });
      let idx2: number;
      while ((idx2 = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx2); buf = buf.slice(idx2 + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') { sawDone = true; continue; }
          try {
            const j = JSON.parse(payload);
            const delta = j.choices?.[0]?.delta?.content;
            if (delta) content += delta;
            const fr = j.choices?.[0]?.finish_reason;
            if (fr) finishReason = fr;
            if (j.usage) usage = j.usage;
          } catch {}
        }
      }
    }
    return {
      idx, status: 200, latencyMs: Date.now() - t0, chunkCount,
      contentLen: content.length, finishReason, sawDone,
      usage: usage ? `${usage.total_tokens}t` : 'none',
      error: '', ok: !!(finishReason || sawDone),
    };
  } catch (err: any) {
    return {
      idx, status: 'NETERR', latencyMs: Date.now() - t0, chunkCount: 0,
      contentLen: 0, finishReason: '', sawDone: false, usage: '',
      error: `${err.name}: ${err.message}`, ok: false,
    };
  }
}

async function runScenario(
  name: string,
  concurrency: number,
  body: any,
  timeoutMs: number,
): Promise<void> {
  console.log(`\n>> [${name}] concurrency=${concurrency}, timeout=${timeoutMs / 1000}s`);
  const tasks: Promise<Attempt>[] = [];
  for (let i = 0; i < concurrency; i++) {
    tasks.push(runStream(i, body, timeoutMs));
  }
  const results = await Promise.all(tasks);

  const ok = results.filter(r => r.ok);
  const fail = results.filter(r => !r.ok);
  const finishOk = results.filter(r => r.finishReason);
  console.log(`   pass=${ok.length}/${results.length}, with finish_reason=${finishOk.length}`);
  if (results.length > 0) {
    const lats = results.map(r => r.latencyMs).sort((a, b) => a - b);
    const p50 = lats[Math.floor(lats.length * 0.5)];
    const p90 = lats[Math.floor(lats.length * 0.9)];
    const max = lats[lats.length - 1];
    console.log(`   latency: p50=${p50}ms, p90=${p90}ms, max=${max}ms`);
  }
  for (const r of results) {
    const flag = r.ok ? '[ OK ]' : '[FAIL]';
    const fin = r.finishReason || '∅';
    const err = r.error ? ` err="${r.error.slice(0, 80)}"` : '';
    console.log(`   ${flag} #${r.idx}  status=${r.status}  lat=${r.latencyMs}ms  chunks=${r.chunkCount}  len=${r.contentLen}  fr=${fin}  done=${r.sawDone}  usage=${r.usage}${err}`);
  }
}

async function main() {
  console.log(`\n=== MiniMax-M3 concurrent/long-request stress test ===\n`);

  const db = new Database('./data/openclaw.db', { readonly: true });
  const row = db.prepare('SELECT name, api_key FROM providers WHERE id = ?').get(MINIMAX_PROVIDER_ID) as
    | { name: string; api_key: string | null } | undefined;
  db.close();
  if (!row || !row.api_key) { console.error('no api key'); process.exit(1); }
  const apiKey = decrypt(row.api_key);

  // Wrap each scenario body with auth header (need to refetch with bearer)
  // For simplicity, set apiKey via a custom fetch wrapper inside runStream.
  // Patch: pass apiKey via a header injection — easiest: modify runStream to take apiKey.
  // To keep code self-contained, redefine here:

  async function streamAuthed(idx: number, body: any, timeoutMs: number): Promise<Attempt> {
    const t0 = Date.now();
    try {
      const res = await fetch(`${BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok || !res.body) {
        const text = await res.text();
        return {
          idx, status: res.status, latencyMs: Date.now() - t0, chunkCount: 0,
          contentLen: 0, finishReason: '', sawDone: false, usage: '',
          error: text.slice(0, 200).replace(/\s+/g, ' '), ok: false,
        };
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = ''; let chunkCount = 0; let content = ''; let finishReason = '';
      let sawDone = false; let usage: any = null;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        chunkCount++;
        buf += decoder.decode(value, { stream: true });
        let idx2: number;
        while ((idx2 = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx2); buf = buf.slice(idx2 + 2);
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') { sawDone = true; continue; }
            try {
              const j = JSON.parse(payload);
              const delta = j.choices?.[0]?.delta?.content;
              if (delta) content += delta;
              const fr = j.choices?.[0]?.finish_reason;
              if (fr) finishReason = fr;
              if (j.usage) usage = j.usage;
            } catch {}
          }
        }
      }
      return {
        idx, status: 200, latencyMs: Date.now() - t0, chunkCount,
        contentLen: content.length, finishReason, sawDone,
        usage: usage ? `${usage.total_tokens}t` : 'none',
        error: '', ok: !!(finishReason || sawDone),
      };
    } catch (err: any) {
      return {
        idx, status: 'NETERR', latencyMs: Date.now() - t0, chunkCount: 0,
        contentLen: 0, finishReason: '', sawDone: false, usage: '',
        error: `${err.name}: ${err.message}`, ok: false,
      };
    }
  }

  async function scenario(name: string, conc: number, body: any, timeoutMs: number) {
    console.log(`\n>> [${name}] concurrency=${conc}, timeout=${timeoutMs / 1000}s`);
    const tasks: Promise<Attempt>[] = [];
    for (let i = 0; i < conc; i++) tasks.push(streamAuthed(i, body, timeoutMs));
    const results = await Promise.all(tasks);
    const ok = results.filter(r => r.ok);
    const finish = results.filter(r => r.finishReason);
    console.log(`   pass=${ok.length}/${results.length}, with finish_reason=${finish.length}`);
    const lats = results.map(r => r.latencyMs).sort((a, b) => a - b);
    if (lats.length > 0) {
      console.log(`   latency p50=${lats[Math.floor(lats.length * 0.5)]}ms, max=${lats[lats.length - 1]}ms`);
    }
    for (const r of results) {
      const flag = r.ok ? '[ OK ]' : '[FAIL]';
      const fin = r.finishReason || '∅';
      const err = r.error ? ` err="${r.error.slice(0, 100)}"` : '';
      console.log(`   ${flag} #${r.idx}  status=${r.status}  lat=${r.latencyMs}ms  chunks=${r.chunkCount}  len=${r.contentLen}  fr=${fin}  done=${r.sawDone}  usage=${r.usage}${err}`);
    }
  }

  // 1) Burst concurrency 5, short requests
  await scenario('burst-5 short', 5, {
    model: TARGET_MODEL,
    stream: true,
    messages: [{ role: 'user', content: 'Reply with the single word: pong' }],
    max_tokens: 16,
  }, 30_000);

  // 2) Burst concurrency 5, long output
  await scenario('burst-5 long-output', 5, {
    model: TARGET_MODEL,
    stream: true,
    messages: [{ role: 'user', content: 'Write a 300-word essay on the Roman Empire.' }],
    max_tokens: 4000,
  }, 90_000);

  // 3) Burst concurrency 5, long input
  await scenario('burst-5 long-input', 5, {
    model: TARGET_MODEL,
    stream: true,
    messages: [
      { role: 'system', content: LONG_PROMPT },
      { role: 'user', content: 'What is the capital of France? One word.' },
    ],
    max_tokens: 64,
  }, 60_000);

  // 4) Burst concurrency 5, long + long
  await scenario('burst-5 long+long', 5, {
    model: TARGET_MODEL,
    stream: true,
    messages: [
      { role: 'system', content: LONG_PROMPT },
      { role: 'user', content: 'Summarize in 3 bullet points.' },
    ],
    max_tokens: 2000,
  }, 120_000);

  // 5) Single super-long output (look for ~30s WAF cutoff)
  await scenario('single super-long (max=16000)', 1, {
    model: TARGET_MODEL,
    stream: true,
    messages: [{ role: 'user', content: 'Write a long essay (at least 2000 words) on the history of computing.' }],
    max_tokens: 16000,
  }, 180_000);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
