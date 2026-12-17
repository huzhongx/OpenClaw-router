// Task-tier classification for model "auto".
//
// Two tiers:
//   heavy — planning, architecture, design, hard debugging
//   light — executing an existing plan, mechanical edits, simple asks
//
// The router cannot know what the client intends, so it can only look at the
// request itself:
//
//   1. A turn whose last message is a tool result continues work that is
//      already under way → reuse the tier decided earlier in this
//      conversation. That keeps one conversation on one model (so provider
//      prompt caches survive) and runs the classifier once per human message
//      instead of once per tool round.
//   2. A turn whose last message is human-authored is scored by heuristics.
//      A short message with no planning word in it ("继续", "好") is light.
//   3. Anything ambiguous goes to heavy: sending a hard task to a cheap model
//      costs far more than sending an easy one to an expensive model. Once a
//      conversation has a tier, an ambiguous follow-up keeps it instead of
//      moving the conversation to another model.
//
// The keyword lists and weights are the tuning knobs. Every decision is
// written to usage_logs (route_tier / route_source / route_reason) so results
// can be reviewed in the dashboard and the knobs adjusted.
import crypto from 'crypto';

export type TaskTier = 'heavy' | 'light';
export type RequestFormat = 'openai' | 'anthropic';

export interface TierDecision {
  tier: TaskTier;
  // heuristic: scored from the human message
  // inherited: reused from this conversation
  // default: signals were inconclusive
  // kept: the message gave no clear signal, so the conversation kept its tier
  // kept: an ambiguous human message; the conversation kept its tier
  source: 'heuristic' | 'inherited' | 'kept' | 'default';
  score: number; // > 0 leans heavy, < 0 leans light
  reason: string;
}

interface Turn { role: 'user' | 'assistant'; text: string; toolResult: boolean }
interface Normalized { system: string; turns: Turn[]; reasoning: boolean }

// ---- tuning knobs ----------------------------------------------------------

/** "follow the plan" phrasing — the strongest execution signal there is. */
const FOLLOW_PLAN_RE = /(按(照|照着)?(上面|上述|之前|刚才|既定|已有|这个|这份|你的|它的)?(的)?(方案|计划|步骤|建议|思路)|照此|照做|照这个|就这么办|按这个来|as planned|as per the plan|(?:implement|execute|apply|proceed with|go ahead with|follow|continue with)\s+(?:with\s+)?(?:the|this|that|your|above|previous)?\s*(?:plan|proposal|design|steps)\b)/gi;

/** Planning / analysis / design vocabulary → heavy. */
const HEAVY_RE = /(规划|计划|方案|架构|设计|拆解|分解|思路|策略|路线图|评估|权衡|调研|选型|对比|重构|排查|根因|为什么|为何|分析|评审|可行性|取舍|提案|影响范围|\b(?:plan|design|architect|strateg|roadmap|proposal|compar|evaluat|assess|investigat|why|explain|analy[sz]|trade-?off|approach|refactor))/gi;

/** Executing / mechanical work → light. */
const LIGHT_RE = /(执行|按方案|按计划|照做|直接改|修改|改成|替换|重命名|运行|格式化|提交|部署|继续|删掉|加上|\b(?:implement|apply|rename|replace|run|format|commit|deploy|go ahead|proceed|continue|just do))/gi;

/** A short message that opens a problem rather than asking for one change ("帮我处理一下这个报错"). Short, but not simple. */
const OPEN_PROBLEM_RE = /(报错|错误|异常|失败|崩|挂了|不通|不工作|不生效|处理一下|看一下|排查|调试|解决)/i;

/** Client-injected context blocks (Claude Code and others). */
// The tag may carry attributes (`<system-reminder cls-safety-check="…">`).
const REMINDER_RE = /<system-reminder(?:\s[^>]*)?>([\s\S]*?)<\/system-reminder>/gi;
const PLAN_MODE_RE = /plan mode|planning mode|计划模式|规划模式/i;

const CONVERSATION_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CONVERSATIONS = 20000;

// ---- request normalization -------------------------------------------------

function partsText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p: any) => (p && p.type === 'text' ? String(p.text || '') : '')).join('');
  }
  return '';
}

function normalizeOpenAI(body: any): Normalized {
  let system = '';
  const turns: Turn[] = [];
  for (const m of body.messages || []) {
    if (m.role === 'system') { system += partsText(m.content); continue; }
    if (m.role === 'tool') { turns.push({ role: 'user', text: partsText(m.content), toolResult: true }); continue; }
    turns.push({ role: m.role === 'assistant' ? 'assistant' : 'user', text: partsText(m.content), toolResult: false });
  }
  return { system, turns, reasoning: body.reasoning_effort !== undefined || body.thinking?.budget_tokens !== undefined };
}

function normalizeAnthropic(body: any): Normalized {
  let system = '';
  if (typeof body.system === 'string') system = body.system;
  else if (Array.isArray(body.system)) system = partsText(body.system);
  const turns: Turn[] = [];
  for (const m of body.messages || []) {
    // Context a client injects as a "system" message inside `messages` (Claude
    // Code: environment, project instructions). Nobody typed it, and it is not
    // part of the conversation either.
    if (m.role === 'system') continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    if (typeof m.content === 'string') { turns.push({ role, text: m.content, toolResult: false }); continue; }
    const blocks: any[] = Array.isArray(m.content) ? m.content : [];
    turns.push({
      role,
      text: blocks.map((b) => (b && b.type === 'text' ? b.text || '' : '')).join(''),
      toolResult: role === 'user' && blocks.some((b) => b && b.type === 'tool_result'),
    });
  }
  const thinking = body.thinking;
  return { system, turns, reasoning: !!thinking && (thinking.type === 'enabled' || thinking.budget_tokens !== undefined) };
}

/** Context Claude Code used to append as a user message, before it sent it as a "system" message: not something the person typed either. */
const INJECTED_CONTEXT_RE = /^(?:As you answer the user's questions, you can use the following context:|# Environment\b)/;

/** Text of a human-authored turn, or null for tool results, assistant turns,
 *  and synthetic messages (client-injected context, reminder-only messages). */
function humanText(turn: Turn): string | null {
  if (turn.role !== 'user' || turn.toolResult) return null;
  const text = turn.text.replace(REMINDER_RE, ' ').trim();
  if (!text || INJECTED_CONTEXT_RE.test(text)) return null;
  return text;
}

// ---- scoring ---------------------------------------------------------------

const unique = (words: string[]) => [...new Set(words.map((w) => w.toLowerCase()))];

function scoreTask(rawText: string, req: Normalized): TierDecision {
  const reminders = (rawText.match(REMINDER_RE) || []).join('\n');
  const text = rawText.replace(REMINDER_RE, ' ').trim();
  const followPlan = text.search(FOLLOW_PLAN_RE) !== -1;
  // "按计划执行" is execution, not planning: drop follow-the-plan phrasing
  // before looking for planning words.
  const heavyWords = unique((text.replace(FOLLOW_PLAN_RE, ' ').match(HEAVY_RE) || []));
  // "部署失败了，看一下" reports a failed attempt at something; it asks for a
  // diagnosis, not for a deploy. In a message that opens a problem the verb
  // does not count as a request to act.
  const opensProblem = OPEN_PROBLEM_RE.test(text);
  const lightWords = unique((opensProblem ? '' : text).match(LIGHT_RE) || []);

  const heavy: string[] = [];
  const light: string[] = [];
  let h = 0;
  let l = 0;
  if (followPlan) { l += 4; light.push('要求按既定方案执行'); }
  if (heavyWords.length) { h += 3 + Math.min(heavyWords.length, 3); heavy.push(`规划/分析类用词 ${heavyWords.slice(0, 4).join('、')}`); }
  if (lightWords.length) { l += 2 + Math.min(lightWords.length, 3); light.push(`执行类用词 ${lightWords.slice(0, 4).join('、')}`); }
  const planMode = PLAN_MODE_RE.test(reminders);
  if (planMode) { h += 6; heavy.push('客户端处于计划模式'); }
  if (req.reasoning) { h += 4; heavy.push('开启了推理/思考模式'); }
  const steps = (text.match(/^\s*\d+[.、)）]\s*\S/gm) || []).length;
  if (steps >= 3) { h += 2; heavy.push(`列出 ${steps} 个步骤`); }
  const files = new Set(text.match(/[\w./-]+\.(?:tsx?|jsx?|py|java|go|rs|c|cpp|h|hpp|sh|md|json|ya?ml|sql|html|css|vue|toml)/g) || []).size;
  if (files >= 3) { h += 1; heavy.push(`提到 ${files} 个文件`); }
  if (text.length > 600) { h += 1; heavy.push('任务描述较长'); }
  // A short message with no planning word in it is a simple ask. It decides on
  // its own: with two points it stayed one short of the threshold, so every
  // short follow-up ("继续", "好") fell through to heavy by default. Two things
  // outrank it. The client saying "plan" or "think" has said what kind of work
  // this is. And a short message that opens a problem ("帮我处理一下这个报错")
  // asks for a diagnosis, which is not simple however few words it takes.
  if (opensProblem) { h += 2; heavy.push('要求排查/解决问题'); }
  if (text.length <= 80 && heavyWords.length === 0 && !planMode && !req.reasoning && !opensProblem) { l += 3; light.push('任务描述很短'); }

  const describe = (label: string, n: number, parts: string[]) => `${label}信号 ${n}${parts.length ? `（${parts.join('；')}）` : ''}`;
  const detail = `${describe('重档', h, heavy)}，${describe('轻档', l, light)}`;
  if (h >= 3 && h > l) return { tier: 'heavy', source: 'heuristic', score: h - l, reason: detail };
  if (l >= 3 && l > h) return { tier: 'light', source: 'heuristic', score: h - l, reason: detail };
  return { tier: 'heavy', source: 'default', score: h - l, reason: `信号不足，默认重档。${detail}` };
}

// ---- conversation memory ---------------------------------------------------

interface Remembered { tier: TaskTier; reason: string; expires: number }
const conversations = new Map<string, Remembered>();

// Identity of a conversation: system prompt + first human message. Stable
// across the tool rounds of one session, different between sessions.
function conversationKey(system: string, firstHumanText: string): string {
  return crypto.createHash('sha1').update(`${system.slice(0, 2000)}\u0000${firstHumanText.slice(0, 1000)}`).digest('hex');
}

function remember(key: string, d: TierDecision): void {
  if (conversations.size >= MAX_CONVERSATIONS) {
    const now = Date.now();
    for (const [k, v] of conversations) if (v.expires <= now) conversations.delete(k);
    if (conversations.size >= MAX_CONVERSATIONS) {
      conversations.delete(conversations.keys().next().value as string);
    }
  }
  conversations.set(key, { tier: d.tier, reason: d.reason, expires: Date.now() + CONVERSATION_TTL_MS });
}

/** Decide which tier an auto-routed request belongs to. */
export function classifyRequest(body: any, format: RequestFormat): TierDecision {
  const req = format === 'anthropic' ? normalizeAnthropic(body) : normalizeOpenAI(body);
  const { turns } = req;
  const last = turns[turns.length - 1];
  if (!last) return { tier: 'heavy', source: 'default', score: 0, reason: '请求里没有消息，默认重档' };

  let human: Turn | undefined;
  let firstHuman: Turn | undefined;
  for (const t of turns) {
    if (humanText(t) === null) continue;
    if (!firstHuman) firstHuman = t;
    human = t;
  }
  const key = conversationKey(req.system, firstHuman ? firstHuman.text : '');

  if (humanText(last) === null) {
    // Tool round or a synthetic message: continue this conversation's tier.
    const remembered = conversations.get(key);
    if (remembered && remembered.expires > Date.now()) {
      return { tier: remembered.tier, source: 'inherited', score: 0, reason: `沿用本会话之前定的档（${remembered.reason}）` };
    }
    // No record (restart, or the system prompt changed): decide from the most
    // recent human message, exactly as that turn would have been decided.
    const d = scoreTask(human ? human.text : '', req);
    remember(key, d);
    return { ...d, reason: `这一轮不是用户输入（工具结果或客户端附带的上下文），按最近一条用户消息判断：${d.reason}` };
  }

  const d = scoreTask(last.text, req);
  // A message with no clear signals either way does not move the conversation
  // to another model. The first message of a conversation has nothing to fall
  // back on, so that one still goes to heavy.
  if (d.source === 'default') {
    const remembered = conversations.get(key);
    if (remembered && remembered.expires > Date.now()) {
      const kept = { tier: remembered.tier, source: 'kept' as const, score: 0, reason: `信号不足，沿用本会话之前的档（${remembered.reason}）` };
      remember(key, kept);
      return kept;
    }
  }
  remember(key, d);
  return d;
}

// ---- hand-off to the usage logger -----------------------------------------
// The route handlers log usage from several places; rather than thread the
// decision through every call, it is parked under the request id here and
// picked up by logUsage().

interface PendingRoute { d: TierDecision; at: number }
const pendingRoutes = new Map<string, PendingRoute>();

export function setRouteDecision(requestId: string, d: TierDecision): void {
  pendingRoutes.set(requestId, { d, at: Date.now() });
  if (pendingRoutes.size > 1000) {
    // Requests that never logged (unexpected exception) must not accumulate.
    const cutoff = Date.now() - 10 * 60 * 1000;
    for (const [k, v] of pendingRoutes) if (v.at < cutoff) pendingRoutes.delete(k);
    while (pendingRoutes.size > 1000) pendingRoutes.delete(pendingRoutes.keys().next().value as string);
  }
}

export function takeRouteDecision(requestId: string | null | undefined): { routeTier: string; routeSource: string; routeReason: string } | null {
  if (!requestId) return null;
  const entry = pendingRoutes.get(requestId);
  if (!entry) return null;
  pendingRoutes.delete(requestId);
  return { routeTier: entry.d.tier, routeSource: entry.d.source, routeReason: entry.d.reason.slice(0, 500) };
}

/** Test helper: forget every conversation and parked decision. */
export function resetTierState(): void {
  conversations.clear();
  pendingRoutes.clear();
}
