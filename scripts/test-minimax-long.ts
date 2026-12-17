/**
 * Probe MiniMax-M3 with long-context / long-output requests to see whether
 * upstream truncates the SSE stream when the request is large.
 *
 * Scenarios (all streaming unless noted):
 *   A. Control:    short prompt  + max_tokens=64
 *   B. Long out:   short prompt  + max_tokens=8000
 *   C. Long in:    ~30K-char system prompt + short question + max_tokens=64
 *   D. Long both:  ~30K-char system prompt + max_tokens=4000
 *
 * Each scenario reports: status, latency, chunks received, content length,
 * finish_reason, sawDone, usage — so you can see exactly which dimension
 * triggers the truncation.
 */
import Database from 'better-sqlite3';
import { decrypt } from '../src/services/encryption';

const MINIMAX_PROVIDER_ID = '1572cd2e-527b-4046-af0f-a4588c7164ee';
const TARGET_MODEL = 'MiniMax-M3';
const BASE_URL = 'https://api.minimaxi.com/v1';

interface StreamReport {
  scenario: string;
  status: number | 'NETERR';
  latencyMs: number;
  chunkCount: number;
  contentLen: number;
  finishReason: string;
  sawDone: boolean;
  usage: string;
  error: string;
  ok: boolean;
  verdict: string;
}

const LONG_PROMPT = [
  'You are an expert software engineer. The following is a long reference document.',
  'Please read carefully and answer the question at the end.\n\n',
  'REFERENCE DOCUMENT:\n',
].join('\n')
  + 'Lorem ipsum dolor sit amet. '.repeat(1500)   // ~30 KB of filler
  + '\n\nQUESTION: What is the capital of France? Answer in one word.';

function approxTokens(s: string): number {
  // ~4 chars per token, rough but good enough for sizing the request.
  return Math.ceil(s.length / 4);
}

async function runStream(scenario: string, body: any, timeoutMs: number): Promise<StreamReport> {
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
        scenario,
        status: res.status,
        latencyMs: Date.now() - t0,
        chunkCount: 0,
        contentLen: 0,
        finishReason: '',
        sawDone: false,
        usage: '',
        error: `body[0..300]=${text.slice(0, 300).replace(/\s+/g, ' ')}`,
        ok: false,
        verdict: 'upstream returned error',
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let chunkCount = 0;
    let content = '';
    let finishReason = '';
    let sawDone = false;
    let usage: any = null;
    let streamClosedCleanly = false;

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        streamClosedCleanly = true;
        break;
      }
      chunkCount++;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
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
          } catch { /* malformed chunk */ }
        }
      }
    }

    const ms = Date.now() - t0;
    const usageStr = usage ? `${usage.total_tokens}t (p=${usage.prompt_tokens},c=${usage.completion_tokens})` : 'none';
    const ok = !!(finishReason || sawDone);
    let verdict: string;
    if (finishReason && sawDone) verdict = 'healthy (finish_reason + [DONE])';
    else if (finishReason && !sawDone) verdict = 'partial (finish_reason but no [DONE])';
    else if (!finishReason && sawDone) verdict = 'partial ([DONE] but no finish_reason)';
    else if (!streamClosedCleanly) verdict = 'TRUNCATED (stream closed before done)';
    else verdict = 'no finish_reason and no [DONE]';

    return {
      scenario, status: 200, latencyMs: ms, chunkCount,
      contentLen: content.length, finishReason, sawDone, usage: usageStr,
      error: '', ok, verdict,
    };
  } catch (err: any) {
    return {
      scenario, status: 'NETERR', latencyMs: Date.now() - t0,
      chunkCount: 0, contentLen: 0, finishReason: '', sawDone: false, usage: '',
      error: `${err.name}: ${err.message}`, ok: false, verdict: 'NETERR',
    };
  }
}

async function main() {
  console.log(`\n=== MiniMax-M3 long-request diagnostic ===`);
  console.log(`Base URL: ${BASE_URL}\n`);

  const db = new Database('./data/openclaw.db', { readonly: true });
  const row = db.prepare('SELECT name, api_key FROM providers WHERE id = ?').get(MINIMAX_PROVIDER_ID) as
    | { name: string; api_key: string | null } | undefined;
  db.close();

  if (!row || !row.api_key) {
    console.error('Provider / API key not found'); process.exit(1);
  }
  const apiKey = decrypt(row.api_key);

  const baseBody = (overrides: any) => ({
    model: TARGET_MODEL,
    stream: true,
    ...overrides,
  });

  const scenarios: Array<{ name: string; body: any; timeout: number }> = [
    {
      name: 'A. Control (short in, short out)',
      timeout: 30_000,
      body: baseBody({
        messages: [{ role: 'user', content: 'Say hello in 5 words.' }],
        max_tokens: 64,
      }),
    },
    {
      name: 'B. Long output (short in, max_tokens=8000)',
      timeout: 120_000,
      body: baseBody({
        messages: [{ role: 'user', content: 'Write a 500-word essay on the history of the Roman Empire.' }],
        max_tokens: 8000,
      }),
    },
    {
      name: `C. Long input (~${approxTokens(LONG_PROMPT)} tok prompt, short out)`,
      timeout: 60_000,
      body: baseBody({
        messages: [
          { role: 'system', content: LONG_PROMPT },
          { role: 'user', content: 'What is the capital of France? Answer in one word.' },
        ],
        max_tokens: 64,
      }),
    },
    {
      name: `D. Long both (~${approxTokens(LONG_PROMPT)} tok prompt, max_tokens=4000)`,
      timeout: 180_000,
      body: baseBody({
        messages: [
          { role: 'system', content: LONG_PROMPT },
          { role: 'user', content: 'Summarize the reference document above in 5 bullet points.' },
        ],
        max_tokens: 4000,
      }),
    },
  ];

  const reports: StreamReport[] = [];
  for (const s of scenarios) {
    console.log(`>> Running ${s.name} ...`);
    // Patch api key in (clone so we don't mutate the shared baseBody factory)
    const body = { ...s.body, /* keep model for fetch */ };
    // We need to pass apiKey via Authorization header. Set it on the wrapper.
    const wrapped = async () => {
      const res = await fetch(`${BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(s.timeout),
      });
      if (!res.ok || !res.body) {
        const text = await res.text();
        return {
          scenario: s.name, status: res.status, latencyMs: 0, chunkCount: 0,
          contentLen: 0, finishReason: '', sawDone: false, usage: '',
          error: `body[0..300]=${text.slice(0, 300).replace(/\s+/g, ' ')}`,
          ok: false, verdict: 'upstream returned error',
        } as StreamReport;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = ''; let chunkCount = 0; let content = ''; let finishReason = '';
      let sawDone = false; let usage: any = null; let streamClosedCleanly = false;
      const t0 = Date.now();
      while (true) {
        const { value, done } = await reader.read();
        if (done) { streamClosedCleanly = true; break; }
        chunkCount++;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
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
      const ms = Date.now() - t0;
      const usageStr = usage ? `${usage.total_tokens}t (p=${usage.prompt_tokens},c=${usage.completion_tokens})` : 'none';
      const ok = !!(finishReason || sawDone);
      let verdict: string;
      if (finishReason && sawDone) verdict = 'healthy';
      else if (finishReason && !sawDone) verdict = 'partial (finish_reason, no [DONE])';
      else if (!finishReason && sawDone) verdict = 'partial ([DONE], no finish_reason)';
      else if (!streamClosedCleanly) verdict = 'TRUNCATED (stream closed before done)';
      else verdict = 'no finish_reason and no [DONE]';
      return {
        scenario: s.name, status: 200, latencyMs: ms, chunkCount,
        contentLen: content.length, finishReason, sawDone, usage: usageStr,
        error: '', ok, verdict,
      } as StreamReport;
    };
    const report = await wrapped();
    reports.push(report);
    // brief pause to avoid hammering
    await new Promise(r => setTimeout(r, 500));
  }

  console.log('\n=== Results ===\n');
  for (const r of reports) {
    const flag = r.ok ? '[ OK ]' : '[FAIL]';
    console.log(`${flag} ${r.scenario}`);
    console.log(`       status=${r.status}  latency=${r.latencyMs}ms  chunks=${r.chunkCount}`);
    console.log(`       contentLen=${r.contentLen}  finish_reason=${r.finishReason || '∅'}  sawDone=${r.sawDone}  usage=${r.usage || '∅'}`);
    console.log(`       verdict: ${r.verdict}`);
    if (r.error) console.log(`       error: ${r.error}`);
    console.log('');
  }

  console.log('\n=== Summary ===');
  console.log(`Total scenarios: ${reports.length}`);
  console.log(`Healthy:         ${reports.filter(r => r.ok && r.verdict === 'healthy').length}`);
  console.log(`Partial:         ${reports.filter(r => r.verdict.startsWith('partial')).length}`);
  console.log(`Truncated:       ${reports.filter(r => r.verdict.startsWith('TRUNCATED')).length}`);
  console.log(`Errors:          ${reports.filter(r => r.status !== 200).length}`);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
