/**
 * Replay the EXACT request body the router sends to MiniMax-M3.
 *
 * The router's openai.ts adds `stream_options: { include_usage: true }` when
 * stream=true. My earlier tests omitted this and saw 100% pass. This script
 * includes it to see if that triggers the 64% production failure rate.
 */
import Database from 'better-sqlite3';
import { decrypt } from '../src/services/encryption';

const MINIMAX_PROVIDER_ID = '1572cd2e-527b-4046-af0f-a4588c7164ee';
const TARGET_MODEL = 'MiniMax-M3';
const BASE_URL = 'https://api.minimaxi.com/v1';

interface Attempt {
  idx: number;
  ok: boolean;
  status: number | 'NETERR';
  latencyMs: number;
  chunkCount: number;
  contentLen: number;
  finishReason: string;
  sawDone: boolean;
  usage: string;
  error: string;
}

const LONG_PROMPT = 'Reference: ' + 'Lorem ipsum dolor sit amet. '.repeat(1500) + '\n\nQ: capital of France?';

async function run(idx: number, body: any, timeoutMs: number): Promise<Attempt> {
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
        idx, ok: false, status: res.status, latencyMs: Date.now() - t0,
        chunkCount: 0, contentLen: 0, finishReason: '', sawDone: false, usage: '',
        error: text.slice(0, 200).replace(/\s+/g, ' '),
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
      idx, ok: !!(finishReason || sawDone), status: 200, latencyMs: Date.now() - t0,
      chunkCount, contentLen: content.length, finishReason, sawDone,
      usage: usage ? `${usage.total_tokens}t (p=${usage.prompt_tokens},c=${usage.completion_tokens})` : 'none',
      error: '',
    };
  } catch (err: any) {
    return {
      idx, ok: false, status: 'NETERR', latencyMs: Date.now() - t0,
      chunkCount: 0, contentLen: 0, finishReason: '', sawDone: false, usage: '',
      error: `${err.name}: ${err.message}`,
    };
  }
}

async function main() {
  console.log(`\n=== Replay router's exact body (with stream_options.include_usage) ===\n`);

  const db = new Database('./data/openclaw.db', { readonly: true });
  const row = db.prepare('SELECT api_key FROM providers WHERE id = ?').get(MINIMAX_PROVIDER_ID) as
    | { api_key: string | null } | undefined;
  db.close();
  if (!row?.api_key) { console.error('no key'); process.exit(1); }
  const apiKey = decrypt(row.api_key);

  async function withKey(idx: number, body: any, timeout: number): Promise<Attempt> {
    const t0 = Date.now();
    try {
      const res = await fetch(`${BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok || !res.body) {
        const text = await res.text();
        return { idx, ok: false, status: res.status, latencyMs: Date.now() - t0, chunkCount: 0, contentLen: 0, finishReason: '', sawDone: false, usage: '', error: text.slice(0, 200).replace(/\s+/g, ' ') };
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
        idx, ok: !!(finishReason || sawDone), status: 200, latencyMs: Date.now() - t0,
        chunkCount, contentLen: content.length, finishReason, sawDone,
        usage: usage ? `${usage.total_tokens}t (p=${usage.prompt_tokens},c=${usage.completion_tokens})` : 'none',
        error: '',
      };
    } catch (err: any) {
      return { idx, ok: false, status: 'NETERR', latencyMs: Date.now() - t0, chunkCount: 0, contentLen: 0, finishReason: '', sawDone: false, usage: '', error: `${err.name}: ${err.message}` };
    }
  }

  async function scenario(name: string, conc: number, body: any, timeout: number) {
    console.log(`\n>> [${name}] conc=${conc}`);
    const tasks: Promise<Attempt>[] = [];
    for (let i = 0; i < conc; i++) tasks.push(withKey(i, body, timeout));
    const results = await Promise.all(tasks);
    const ok = results.filter(r => r.ok);
    console.log(`   pass=${ok.length}/${results.length}`);
    for (const r of results) {
      const flag = r.ok ? '[ OK ]' : '[FAIL]';
      const fin = r.finishReason || '∅';
      const err = r.error ? ` err="${r.error.slice(0, 80)}"` : '';
      console.log(`   ${flag} #${r.idx}  status=${r.status}  lat=${r.latencyMs}ms  chunks=${r.chunkCount}  len=${r.contentLen}  fr=${fin}  done=${r.sawDone}  usage=${r.usage}${err}`);
    }
  }

  // The router's exact body — note `stream_options: {include_usage: true}`
  const SHORT_BODY = {
    model: TARGET_MODEL,
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'user', content: 'Reply with the single word: pong' }],
    max_tokens: 16,
  };
  const LONG_OUTPUT_BODY = {
    model: TARGET_MODEL,
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'user', content: 'Write a 300-word essay on the Roman Empire.' }],
    max_tokens: 4000,
  };
  const LONG_INPUT_BODY = {
    model: TARGET_MODEL,
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: 'system', content: LONG_PROMPT },
      { role: 'user', content: 'Capital of France? One word.' },
    ],
    max_tokens: 64,
  };
  const LONG_BOTH_BODY = {
    model: TARGET_MODEL,
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: 'system', content: LONG_PROMPT },
      { role: 'user', content: 'Summarize in 3 bullet points.' },
    ],
    max_tokens: 2000,
  };

  // Run 5 of each in parallel
  await scenario('short (with stream_options)', 5, SHORT_BODY, 30_000);
  await scenario('long-output (with stream_options)', 5, LONG_OUTPUT_BODY, 90_000);
  await scenario('long-input (with stream_options)', 5, LONG_INPUT_BODY, 60_000);
  await scenario('long+long (with stream_options)', 5, LONG_BOTH_BODY, 120_000);

  // And 10 short ones to roughly match production concurrency
  await scenario('short x10 (with stream_options)', 10, SHORT_BODY, 30_000);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
