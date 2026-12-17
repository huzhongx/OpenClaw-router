/**
 * Test MiniMax-M3 with the EXACT shape Claude Code sends:
 *   - tools: []  (Claude Code always sends tool defs)
 *   - tool_choice: auto
 *   - large system prompt (Claude Code system message is usually 2-4K tokens)
 *   - stream + stream_options.include_usage
 *
 * Goal: see if `tools` triggers the production failure mode.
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

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'Read',
      description: 'Reads a file from the local filesystem.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'The absolute path to the file to read.' },
          offset: { type: 'integer', description: 'Line offset to start reading from.' },
          limit: { type: 'integer', description: 'Maximum number of lines to read.' },
        },
        required: ['file_path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Bash',
      description: 'Executes a bash command.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command to execute.' },
          description: { type: 'string', description: 'Clear, concise description of what this command does.' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Edit',
      description: 'Performs exact string replacements in files.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
        required: ['file_path', 'old_string', 'new_string'],
      },
    },
  },
];

const SYSTEM_PROMPT = `You are Claude Code, Anthropic\'s official CLI for Claude.

You are an interactive CLI tool that helps users with software engineering tasks. You are concise, direct, and to the point. Use the tools available to you to take action.

When you encounter a tool result that includes a placeholder like "..." or "[truncated]", interpret this literally and respond with the actual content.

Here are some useful facts about the environment:
- The current working directory is /root/.openclaw/workspace/openclaw-router
- The system is linux
- The user\'s shell is bash
- You can use the Read, Bash, Edit, Write, Glob, Grep, and Task tools
- You can call multiple tools in a single response
- You should prefer reading files in chunks of 2000 lines or fewer

Here are some guidelines:
- Be concise. Keep responses under 4 lines unless asked to elaborate.
- Avoid using emojis unless the user explicitly requests them.
- Use the Bash tool for system commands, not built-in shell.
- Prefer the Edit tool over Write for existing files.
- Always validate that file paths exist before reading them.

When making function calls using tools that accept array or object parameters ensure those are structured using JSON.

Notes:
- NEVER add comments to code unless asked
- Always consider whether changes to code you\'re making affect shared state
- Do not create files unless absolutely necessary
- Use the AskUserQuestion tool to clarify ambiguous instructions
- When invoking Edit tool, the old_string must match exactly
- Response should be in the user\'s locale (zh-CN or en-US based on context)`;

async function runStreamAuthed(idx: number, body: any, apiKey: string, timeoutMs: number): Promise<Attempt> {
  const t0 = Date.now();
  try {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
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

async function main() {
  console.log(`\n=== MiniMax-M3 with Claude Code shape (tools + system prompt + tool_choice) ===\n`);

  const db = new Database('./data/openclaw.db', { readonly: true });
  const row = db.prepare('SELECT api_key FROM providers WHERE id = ?').get(MINIMAX_PROVIDER_ID) as
    | { api_key: string | null } | undefined;
  db.close();
  if (!row?.api_key) { console.error('no key'); process.exit(1); }
  const apiKey = decrypt(row.api_key);

  async function scenario(name: string, conc: number, body: any, timeout: number) {
    console.log(`\n>> [${name}] conc=${conc}, timeout=${timeout / 1000}s`);
    const tasks: Promise<Attempt>[] = [];
    for (let i = 0; i < conc; i++) tasks.push(runStreamAuthed(i, body, apiKey, timeout));
    const results = await Promise.all(tasks);
    const ok = results.filter(r => r.ok);
    console.log(`   pass=${ok.length}/${results.length}`);
    const lats = results.map(r => r.latencyMs).sort((a, b) => a - b);
    if (lats.length > 0) {
      console.log(`   latency p50=${lats[Math.floor(lats.length * 0.5)]}ms, max=${lats[lats.length - 1]}ms`);
    }
    for (const r of results) {
      const flag = r.ok ? '[ OK ]' : '[FAIL]';
      const fin = r.finishReason || '∅';
      const err = r.error ? ` err="${r.error.slice(0, 80)}"` : '';
      console.log(`   ${flag} #${r.idx}  status=${r.status}  lat=${r.latencyMs}ms  chunks=${r.chunkCount}  len=${r.contentLen}  fr=${fin}  done=${r.sawDone}  usage=${r.usage}${err}`);
    }
  }

  // 1) Tools only, short user msg
  await scenario('1. tools + short prompt', 5, {
    model: TARGET_MODEL,
    stream: true,
    stream_options: { include_usage: true },
    tools: TOOLS,
    tool_choice: 'auto',
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: 'list files in current dir' },
    ],
    max_tokens: 4000,
  }, 90_000);

  // 2) Tools + multi-turn with tool result (most realistic)
  await scenario('2. tools + tool_result in history', 5, {
    model: TARGET_MODEL,
    stream: true,
    stream_options: { include_usage: true },
    tools: TOOLS,
    tool_choice: 'auto',
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: 'read /etc/hostname' },
      { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"/etc/hostname"}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'VM-0-8-ubuntu' },
      { role: 'user', content: 'now read /etc/os-release' },
    ],
    max_tokens: 4000,
  }, 90_000);

  // 3) Tools + tool result is large (file content)
  const BIG_TOOL_RESULT = 'line ' + Array.from({ length: 500 }, (_, i) => i).join('\nline ');
  await scenario('3. tools + large tool_result', 3, {
    model: TARGET_MODEL,
    stream: true,
    stream_options: { include_usage: true },
    tools: TOOLS,
    tool_choice: 'auto',
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: 'read the file' },
      { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"/tmp/x.log"}' } }] },
      { role: 'tool', tool_call_id: 't1', content: BIG_TOOL_RESULT },
      { role: 'user', content: 'summarize' },
    ],
    max_tokens: 2000,
  }, 90_000);

  // 4) Heavy concurrency with tools
  await scenario('4. tools + conc=10', 10, {
    model: TARGET_MODEL,
    stream: true,
    stream_options: { include_usage: true },
    tools: TOOLS,
    tool_choice: 'auto',
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: 'list the files' },
    ],
    max_tokens: 2000,
  }, 60_000);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
