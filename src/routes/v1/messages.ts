import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { resolveRoute, resolveModel, AutoRouteRequiredError, resolveRouteWithFallbacks } from '../../providers/router';
import { allTooLong } from '../../providers/base';
import { autoRoute } from '../../services/auto-routing';
import { classifyRequest, setRouteDecision } from '../../services/task-tier';
import type { RoutingStrategy } from '../../types';
import { createProvider } from '../../providers/registry';
import { deductUsage, calculateCost, toCents } from '../../services/billing';
import { normalizeUsage, emptyUsage, isUsageValid, estimateTokens } from '../../services/token-counter';
import { logUsage } from '../../services/usage-logger';
import { apiKeyAuth } from '../../middleware/auth';
import { rateLimit } from '../../middleware/rate-limit';
import type { ProviderRequest, ProviderError, StreamChunk } from '../../types';
import { v4 as uuidv4 } from 'uuid';

const router = Router();

// ============================================================
// Anthropic Messages API request schema
// ============================================================

const anthropicContentBlockSchema = z.object({
  type: z.enum(['text', 'image', 'tool_use', 'tool_result', 'thinking', 'redacted_thinking']),
  text: z.string().optional(),
  source: z.object({ type: z.literal('base64'), media_type: z.string(), data: z.string() }).optional(),
  id: z.string().optional(),
  name: z.string().optional(),
  input: z.any().optional(),
  tool_use_id: z.string().optional(),
  content: z.any().optional(),
  thinking: z.string().optional(),
  data: z.string().optional(),
  // A thinking block comes back with its signature; without it the block is not
  // valid in a later turn. Zod drops keys that are not listed here.
  signature: z.string().optional(),
  // Anthropic prompt-cache breakpoint. Clients that use it (Claude Code) rely on it.
  cache_control: z.any().optional(),
});

const anthropicContentSchema = z.array(anthropicContentBlockSchema);

const anthropicMessageSchema = z.object({
  role: z.enum(['user', 'assistant', 'system']),
  content: z.union([z.string(), anthropicContentSchema]),
});

const anthropicToolSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  input_schema: z.any().optional(),
  // prompt-cache breakpoint on a tool definition
  cache_control: z.any().optional(),
});

const messagesRequestSchema = z.object({
  model: z.string().min(1),
  messages: z.array(anthropicMessageSchema).min(1),
  system: z.union([z.string(), z.array(anthropicContentBlockSchema)]).optional(),
  max_tokens: z.number().int().positive().optional().default(16384),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  stop_sequences: z.array(z.string()).optional(),
  stream: z.boolean().optional().default(false),
  tools: z.array(anthropicToolSchema).optional(),
  tool_choice: z.any().optional(),
  metadata: z.any().optional(),
  thinking: z.any().optional(),
});

type AnthropicContentBlock =
  | { type: 'text'; text: string; cache_control?: any }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string }; cache_control?: any }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, any> }
  | { type: 'tool_result'; tool_use_id: string; content: string | any[]; cache_control?: any }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'redacted_thinking'; data: string };

type AnthropicRequest = z.infer<typeof messagesRequestSchema>;

// ============================================================
// POST /v1/messages
// ============================================================
router.post('/messages', apiKeyAuth, rateLimit, async (req: Request, res: Response) => {
  const parsed = messagesRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: parsed.error.issues.map(i => i.message).join(', '),
      },
    });
    return;
  }

  const body = parsed.data;
  const startTime = Date.now();
  const requestId = `msg_${uuidv4().slice(0, 24)}`;

  try {
    let entries;
    try {
      entries = resolveRoute(body.model);
    } catch (err: any) {
      // model "auto": classify the task, then let its tier pick the model
      // chain (same behaviour as /v1/chat/completions).
      if (!(err instanceof AutoRouteRequiredError)) throw err;
      const decision = classifyRequest(body, 'anthropic');
      // what the request size ruled out goes into the usage log next to the decision
      const result = autoRoute(body, decision.tier);
      if (result.notes.length) decision.reason = [decision.reason, ...result.notes].join('；');
      setRouteDecision(requestId, decision);
      if (!result.selectedModelId) {
        res.status(422).json({ type: 'error', error: { type: 'invalid_request_error', message: 'No models available for auto-routing' } });
        return;
      }
      entries = resolveRouteWithFallbacks([result.selectedModelId, ...result.fallbackModelIds]);
    }

    if (body.stream) {
      return await handleStreaming(req, res, body, entries, requestId, startTime);
    }

    return await handleNonStreaming(req, res, body, entries, requestId, startTime);
  } catch (err: any) {
    const latencyMs = Date.now() - startTime;

    logUsage({
      userId: req.userId!,
      apiKeyId: req.apiKeyId || null,
      modelId: body.model,
      providerId: '',
      providerName: '',
      providerModelId: body.model,
      requestId,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      costCents: 0,
      latencyMs,
      ttftMs: null,
      finishReason: null,
      status: 'error',
      errorMessage: err.message || String(err),
      ipAddress: req.ip || null,
      userAgent: req.headers['user-agent'] || null,
    });

    const status = err.retryable !== undefined ? (err.status || 502) : 404;
    res.status(status).json({
      type: 'error',
      error: {
        type: err.code === 'model_not_found' ? 'invalid_request_error' : 'api_error',
        message: err.message || `Model not found: ${body.model}`,
      },
    });
  }
});

// ============================================================
// Convert Anthropic messages → ProviderRequest
// ============================================================

function toProviderMessages(body: AnthropicRequest): Array<{ role: string; content: string | any; tool_calls?: any; tool_call_id?: string; name?: string; cache_control?: any }> {
  const messages: Array<any> = [];

  // Everything the client wants treated as instructions: the `system` prompt,
  // plus the role "system" messages a client sends inside `messages`.
  let systemText = '';
  const systemParts: any[] = [];
  const addSystemBlocks = (blocks: any[]) => {
    for (const b of blocks) {
      if (b.type !== 'text') continue;
      const part: any = { type: 'text', text: b.text || '' };
      // Structured blocks — preserve cache_control
      if (b.cache_control) part.cache_control = b.cache_control;
      systemParts.push(part);
    }
  };
  if (typeof body.system === 'string') systemText = body.system;
  else if (Array.isArray(body.system)) addSystemBlocks(body.system);

  for (const msg of body.messages) {
    // Claude Code sends context this way (environment, project instructions).
    // The Messages API has no "system" role inside `messages`, and this message
    // used to be dropped silently, so the model never saw that context.
    if (msg.role === 'system') {
      if (typeof msg.content === 'string') systemText += (systemText ? '\n\n' : '') + msg.content;
      else addSystemBlocks(msg.content as any[]);
      continue;
    }
    if (typeof msg.content === 'string') {
      messages.push({ role: msg.role, content: msg.content });
    } else {
      const blocks = msg.content as AnthropicContentBlock[];

      // For assistant messages, extract tool_use blocks as tool_calls
      if (msg.role === 'assistant') {
        const textParts: string[] = [];
        const toolCalls: any[] = [];
        const thinkingBlocks: any[] = [];

        for (const block of blocks) {
          if (block.type === 'text') {
            textParts.push(block.text || '');
          } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
            // Preserve thinking blocks for Anthropic provider reconstruction
            thinkingBlocks.push(block);
          } else if (block.type === 'tool_use') {
            toolCalls.push({
              id: block.id,
              type: 'function',
              function: {
                name: block.name,
                arguments: JSON.stringify(block.input || {}),
              },
            });
          }
        }

        const msgObj: any = {
          role: 'assistant',
          content: textParts.join('') || null,
        };
        if (toolCalls.length > 0) {
          msgObj.tool_calls = toolCalls;
        }
        if (thinkingBlocks.length > 0) {
          msgObj._thinking_blocks = thinkingBlocks;
        }
        messages.push(msgObj);
      } else if (msg.role === 'user') {
        // Text/image blocks of this turn. Text-only turns keep the existing
        // shape (one plain string message per block). A turn containing an
        // image is sent as one multimodal message with real image_url parts:
        // images used to be passed as a base64 data-URL *string*, i.e. plain
        // text the upstream model could not see.
        let turn: Array<{ type: string; text?: string; image_url?: { url: string }; cache_control?: any }> = [];
        const flushTurn = () => {
          // A turn with an image, or with a prompt-cache breakpoint on one of its
          // blocks, has to keep its block structure; other turns stay plain strings.
          if (turn.some((part) => part.type === 'image_url' || part.cache_control)) {
            messages.push({ role: 'user', content: turn });
          } else {
            for (const part of turn) messages.push({ role: 'user', content: part.text || '' });
          }
          turn = [];
        };

        for (const block of blocks) {
          if (block.type === 'tool_result') {
            flushTurn();
            const resultContent = typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content.map((b: any) => {
                      if (b.type === 'text') return b.text || '';
                      if (b.type === 'image' && b.source) return `data:${b.source.media_type};base64,${b.source.data}`;
                      return '';
                    }).filter(Boolean).join('')
                : '';
            messages.push({
              role: 'tool',
              content: resultContent,
              tool_call_id: block.tool_use_id,
              ...(block.cache_control ? { cache_control: block.cache_control } : {}),
            });
          } else if (block.type === 'text') {
            turn.push({ type: 'text', text: block.text || '', ...(block.cache_control ? { cache_control: block.cache_control } : {}) });
          } else if (block.type === 'image') {
            turn.push({
              type: 'image_url',
              image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
              ...(block.cache_control ? { cache_control: block.cache_control } : {}),
            });
          }
        }
        flushTurn();
      }
    }
  }

  // The instructions lead the conversation, whatever position the client put them in.
  if (systemParts.length > 0) {
    if (systemText) systemParts.unshift({ type: 'text', text: systemText });
    messages.unshift({ role: 'system', content: systemParts });
  } else if (systemText) {
    messages.unshift({ role: 'system', content: systemText });
  }

  return messages as any;
}

function toProviderTools(tools: AnthropicRequest['tools']): any[] | undefined {
  if (!tools?.length) return undefined;
  return tools.map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description || '',
      parameters: t.input_schema || { type: 'object', properties: {} },
      ...(t.cache_control ? { cache_control: t.cache_control } : {}),
    },
  }));
}

// ============================================================
// Convert ProviderResponse → Anthropic Messages response
// ============================================================

function toAnthropicResponse(
  response: any,
  body: AnthropicRequest,
  requestId: string,
): any {
  const content: AnthropicContentBlock[] = [];
  const stopReasonMap: Record<string, string> = {
    'stop': 'end_turn',
    'length': 'max_tokens',
    'tool_calls': 'tool_use',
    'content_filter': 'end_turn',
  };

  const choice = response.choices?.[0];
  if (!choice) {
    return {
      id: requestId,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      model: body.model,
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    };
  }

  // Thinking content (from Anthropic provider)
  const thinkingBlocks = choice.message?._thinking_blocks;
  if (Array.isArray(thinkingBlocks)) {
    for (const tb of thinkingBlocks) {
      if (tb.type === 'thinking') {
        // the signature travels with the block: the client has to send it back unchanged
        content.push({ type: 'thinking', thinking: tb.thinking || '', ...(tb.signature ? { signature: tb.signature } : {}) });
      } else if (tb.type === 'redacted_thinking') {
        content.push({ type: 'redacted_thinking', data: tb.data || '' });
      }
    }
  }

  // Text content
  if (choice.message?.content) {
    content.push({ type: 'text', text: choice.message.content });
  }

  // Tool calls
  if (choice.message?.tool_calls?.length) {
    for (const tc of choice.message.tool_calls) {
      let input: Record<string, any> = {};
      try {
        input = JSON.parse(tc.function?.arguments || '{}');
      } catch { /* ignore */ }

      content.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.function?.name || '',
        input,
      });
    }
  }

  const usage = response.usage || {};

  return {
    id: response.id || requestId,
    type: 'message',
    role: 'assistant',
    content,
    model: response.model || body.model,
    stop_reason: stopReasonMap[choice.finish_reason || ''] || 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens || 0,
      output_tokens: usage.completion_tokens || 0,
      cache_read_input_tokens: (usage as any).cache_read_input_tokens || 0,
      cache_creation_input_tokens: (usage as any).cache_creation_input_tokens || 0,
    },
  };
}

// ============================================================
// Non-streaming handler
// ============================================================

async function handleNonStreaming(
  req: Request,
  res: Response,
  body: AnthropicRequest,
  entries: any[],
  requestId: string,
  startTime: number,
): Promise<void> {
  const errors: ProviderError[] = [];
  const providerMessages = toProviderMessages(body);
  const providerTools = toProviderTools(body.tools);
  let lastFailedEntry = entries[0];

  for (const entry of entries) {
    const provider = createProvider(entry.providerConfig);
    const providerRequest: ProviderRequest = {
      model: entry.providerModelId,
      messages: providerMessages as any,
      temperature: body.temperature,
      top_p: body.top_p,
      max_tokens: body.max_tokens,
      stop: body.stop_sequences,
      tools: providerTools,
      tool_choice: body.tool_choice,
      user: body.metadata?.user_id,
      thinking: body.thinking,
    };

    try {
      const response = await provider.chat(providerRequest);
      const usage = normalizeUsage(response.usage);
      const latencyMs = Date.now() - startTime;
      const nsFinishReason = response.choices?.[0]?.finish_reason || null;
      // Price and log by the model that actually served the request (body.model
      // is the literal "auto" for auto-routed requests and has no price row).
      const servedModelId = entry.model?.model_id || body.model;
      const model = resolveModel(servedModelId);
      const costCents = model ? toCents(calculateCost(usage, model)) : 0;

      if (model && req.userId) {
        deductUsage(req.userId!, usage, model);
      }

      logUsage({
        userId: req.userId!,
        apiKeyId: req.apiKeyId || null,
        modelId: servedModelId,
        providerId: entry.providerConfig.id,
        providerName: entry.providerConfig.name,
        providerModelId: entry.providerModelId,
        requestId,
        inputTokens: usage.prompt_tokens,
        outputTokens: usage.completion_tokens,
        totalTokens: usage.total_tokens,
        cacheReadInputTokens: usage.cache_read_input_tokens || 0,
        cacheCreationInputTokens: usage.cache_creation_input_tokens || 0,
        costCents,
        latencyMs,
        ttftMs: latencyMs,
        finishReason: nsFinishReason,
        status: 'success',
        errorMessage: null,
        ipAddress: req.ip || null,
        userAgent: req.headers['user-agent'] || null,
      });

      res.json(toAnthropicResponse(response, body, requestId));
      return;
    } catch (err: any) {
      const message = typeof err?.message === 'string' ? err.message : String(err);
      const pe: ProviderError = err?.retryable !== undefined ? err : {
        status: typeof err?.status === 'number' ? err.status : 500,
        message,
        retryable: false,
      };
      errors.push(pe);
      lastFailedEntry = entry;
      if (!pe.retryable) break;
    }
  }

  // When every provider said the request itself is too long, that is the
  // client's to fix: a 400 with the upstream's own words, not a gateway failure.
  const tooLong = allTooLong(errors);
  if (tooLong) {
    res.status(400).json({ type: 'error', error: { type: tooLong.type, message: tooLong.message } });
  } else {
    res.status(502).json({
      type: 'error',
      error: {
        type: 'api_error',
        message: `All providers failed: ${errors.map(e => String(e.message || e)).join('; ')}`,
      },
    });
  }

  logUsage({
    userId: req.userId!,
    apiKeyId: req.apiKeyId || null,
    modelId: body.model,
    providerId: lastFailedEntry?.providerConfig?.id || '',
    providerName: lastFailedEntry?.providerConfig?.name || '',
    providerModelId: lastFailedEntry?.providerModelId || body.model,
    requestId,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    costCents: 0,
    latencyMs: Date.now() - startTime,
    ttftMs: null,
    status: 'error',
    errorMessage: errors.map(e => String(e.message || e)).join('; '),
    ipAddress: req.ip || null,
    userAgent: req.headers['user-agent'] || null,
  });
}

// ============================================================
// Streaming handler — Anthropic SSE event format
// ============================================================

async function handleStreaming(
  req: Request,
  res: Response,
  body: AnthropicRequest,
  entries: any[],
  requestId: string,
  startTime: number,
): Promise<void> {
  // Set SSE headers and flush immediately
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // Send message_start immediately so Claude Code knows the connection is alive
  res.write(`event: message_start\ndata: ${JSON.stringify({
    type: 'message_start',
    message: {
      id: requestId, type: 'message', role: 'assistant', content: [],
      model: body.model, stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  })}\n\n`);

  // Keepalive ping — prevents intermediaries (nginx, LB) from closing idle connection
  const pingInterval = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': ping\n\n');
    }
  }, 5_000);

  const clientAbort = new AbortController();
  let clientDisconnected = false;

  const onClientClose = () => {
    clientDisconnected = true;
    clientAbort.abort();
  };
  res.on('close', onClientClose);

  const cleanup = () => {
    res.off('close', onClientClose);
    clearInterval(pingInterval);
  };

  const providerMessages = toProviderMessages(body);
  const providerTools = toProviderTools(body.tools);

  const errors: ProviderError[] = [];
  let lastFailedEntry = entries[0]; // Track the provider that actually failed

  try {
    let ttftMs: number | null = null;
    let stoppedByClient = false; // client disconnected before any content was delivered

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const provider = createProvider(entry.providerConfig);
      const providerRequest: ProviderRequest = {
        model: entry.providerModelId,
        messages: providerMessages as any,
        temperature: body.temperature,
        top_p: body.top_p,
        max_tokens: body.max_tokens,
        stop: body.stop_sequences,
        stream: true,
        tools: providerTools,
        tool_choice: body.tool_choice,
        user: body.metadata?.user_id,
        thinking: body.thinking,
      };

      try {
        const stream = provider.chatStream(providerRequest, clientAbort.signal);
        let totalUsage = emptyUsage();
        let currentBlockIndex = -1;
        let currentBlockType: string | null = null;
        let streamFinished = false;
        let finishReason: string | null = null;
        let hasContent = false; // Track if any meaningful chunk was written
        let hasToolCalls = false; // Track if tool_call deltas were sent
        // Accumulate streamed text so we can estimate completion tokens if the
        // upstream didn't return usage data (some providers drop usage on
        // certain paths, e.g. Z.ai under load).
        let accumulatedText = '';
        let accumulatedThinking = '';

        // Use a simple Transform that wraps the conversion logic
        const { Transform, Readable } = await import('stream');
        const sseTransform = new Transform({
          objectMode: true,
          transform(chunk: any, _encoding, callback) {
            if (chunk.usage && isUsageValid(chunk.usage)) totalUsage = chunk.usage;

            // Capture TTFT on first chunk with any output (content, thinking, tool_calls)
            const delta = chunk.choices?.[0]?.delta;
            if (ttftMs === null && delta && (delta.content || delta.thinking || delta.tool_calls)) {
              ttftMs = Date.now() - startTime;
            }

            const choice = chunk.choices?.[0];
            if (!choice) return callback(null, null);

            let output = '';

            if (choice.delta?.role && !choice.delta?.content && choice.delta?.thinking === undefined && !choice.delta?.tool_calls?.length) {
              // Role-only chunk (e.g. very first chunk with delta:{role:"assistant"}).
              // Skip — we already sent message_start above. Note: many OpenAI-compatible
              // providers include `role:"assistant"` on EVERY chunk, so we must only
              // match role-only chunks (no content/thinking/tool_calls), otherwise
              // we'd drop every content delta below.
            } else if (choice.delta?.thinking !== undefined) {
              hasContent = true;
              if (choice.delta.thinking) accumulatedThinking += choice.delta.thinking;
              if (currentBlockType !== 'thinking') {
                if (currentBlockType !== null) {
                  output += `event: content_block_stop\ndata: {"type":"content_block_stop","index":${currentBlockIndex}}\n\n`;
                }
                currentBlockIndex++;
                currentBlockType = 'thinking';
                output += `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: currentBlockIndex, content_block: { type: 'thinking', thinking: '' } })}\n\n`;
              }
              output += `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: currentBlockIndex, delta: { type: 'thinking_delta', thinking: choice.delta.thinking } })}\n\n`;
            } else if (choice.delta?.thinking_signature !== undefined) {
              // A signature belongs to the thinking block it signs: it must be a
              // signature_delta on an open "thinking" block. It used to be sent on a
              // separate "redacted_thinking" block, which clients reject with
              // "Content block is not a thinking block".
              hasContent = true;
              if (currentBlockType !== 'thinking') {
                if (currentBlockType !== null) {
                  output += `event: content_block_stop\ndata: {"type":"content_block_stop","index":${currentBlockIndex}}\n\n`;
                }
                currentBlockIndex++;
                currentBlockType = 'thinking';
                output += `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: currentBlockIndex, content_block: { type: 'thinking', thinking: '' } })}\n\n`;
              }
              output += `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: currentBlockIndex, delta: { type: 'signature_delta', signature: choice.delta.thinking_signature } })}\n\n`;
            } else if (choice.delta?.redacted_thinking !== undefined) {
              // Opaque encrypted thinking: complete at start, never gets deltas.
              hasContent = true;
              if (currentBlockType !== null) {
                output += `event: content_block_stop\ndata: {"type":"content_block_stop","index":${currentBlockIndex}}\n\n`;
              }
              currentBlockIndex++;
              currentBlockType = 'redacted_thinking';
              output += `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: currentBlockIndex, content_block: { type: 'redacted_thinking', data: choice.delta.redacted_thinking } })}\n\n`;
            } else if (choice.delta?.content) {
              hasContent = true;
              accumulatedText += choice.delta.content;
              if (currentBlockType !== 'text') {
                // The block that was open (the thinking block, usually) ends
                // here. Its stop used to be left out, so the client saw a
                // thinking block that never closed under the text.
                if (currentBlockType !== null) {
                  output += `event: content_block_stop\ndata: {"type":"content_block_stop","index":${currentBlockIndex}}\n\n`;
                }
                currentBlockIndex++;
                currentBlockType = 'text';
                output += `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: currentBlockIndex, content_block: { type: 'text', text: '' } })}\n\n`;
              }
              output += `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: currentBlockIndex, delta: { type: 'text_delta', text: choice.delta.content } })}\n\n`;
            } else if (choice.delta?.tool_calls?.length) {
              hasContent = true;
              hasToolCalls = true;
              for (const tc of choice.delta.tool_calls) {
                if (tc.id && tc.id !== '') {
                  // Close previous block if any
                  if (currentBlockType !== null) {
                    output += `event: content_block_stop\ndata: {"type":"content_block_stop","index":${currentBlockIndex}}\n\n`;
                  }
                  currentBlockIndex++;
                  currentBlockType = 'tool_use';
                  output += `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: currentBlockIndex, content_block: { type: 'tool_use', id: tc.id, name: tc.function?.name || '', input: {} } })}\n\n`;
                }
                if (tc.function?.arguments) output += `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: currentBlockIndex, delta: { type: 'input_json_delta', partial_json: tc.function.arguments } })}\n\n`;
              }
            }

            // Some OpenAI-compatible providers (notably MiniMax M-series) put
            // `finish_reason` in the SAME chunk as a final content delta
            // (e.g. the closing </mm:think> text). Check it independently of
            // the delta branches above so message_stop is always emitted
            // when finish_reason arrives, regardless of what else is in
            // the chunk.
            if (choice.finish_reason && !streamFinished) {
              streamFinished = true;
              finishReason = choice.finish_reason;
              const stopMap: Record<string, string> = { 'stop': 'end_turn', 'length': 'max_tokens', 'tool_calls': 'tool_use', 'content_filter': 'end_turn' };
              if (currentBlockType !== null) output += `event: content_block_stop\ndata: {"type":"content_block_stop","index":${currentBlockIndex}}\n\n`;
              output += `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopMap[choice.finish_reason] || 'end_turn' }, usage: { output_tokens: totalUsage.completion_tokens || 0 } })}\n\n`;
              output += `event: message_stop\ndata: {"type":"message_stop"}\n\n`;
            }

            callback(null, output || null);
          },
          flush(callback) {
            // If stream ended without finish_reason, close any open content block
            if (!streamFinished && currentBlockType !== null) {
              res.write(`event: content_block_stop\ndata: {"type":"content_block_stop","index":${currentBlockIndex}}\n\n`);
            }
            // Warn client if tool_call arguments were truncated
            if (!streamFinished && hasToolCalls) {
              res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Tool call arguments truncated due to incomplete stream' } })}\n\n`);
            }
            callback();
          },
        });

        const readable = Readable.from(stream, { objectMode: true });
        // Forward provider stream errors (e.g. retryable upstream 1305) to the
        // outer for-loop catch so they can fall back to the next provider.
        // The previous readable.on('error') handler wrote an `event: error`
        // and ended `res` directly, which (a) swallowed the error and bypassed
        // the fallback chain and (b) left the awaited Promise below pending
        // forever, so billing/logUsage never ran for the failed request.
        let settled = false;
        const streamDone = new Promise<void>((resolve, reject) => {
          const onStreamError = (err: any) => {
            if (settled) return;
            settled = true;
            // An error after finish_reason was already forwarded is moot: the
            // message is complete (message_delta + message_stop were sent), so
            // end the stream normally instead of reporting a failure.
            if (streamFinished) { resolve(); return; }
            reject(err);
          };
          readable.on('error', onStreamError);
          sseTransform.on('error', onStreamError);
          sseTransform.on('end', () => {
            if (!settled) { settled = true; resolve(); }
          });
        });
        readable.pipe(sseTransform).pipe(res, { end: false });

        let streamError: any = null; // upstream error raised after content was already delivered
        try {
          await streamDone;
        } catch (err) {
          // Nothing has reached the client yet, so it is safe to retry with
          // the next provider: rethrow and let the outer catch handle it.
          if (!hasContent) throw err;
          // Part of the message was already delivered and can't be taken
          // back: don't retry, finish this response with an error event.
          streamError = err;
        }

        // Snapshot disconnect state immediately after stream ends,
        // BEFORE res.end() triggers req 'close' event
        const wasCancelled = clientDisconnected;
        let status: 'success' | 'cancelled' | 'error';
        let errorMessage: string | null = null;

        if (wasCancelled && !streamFinished) {
          status = 'cancelled';
          errorMessage = 'Client disconnected';
        } else if (streamError && !streamFinished) {
          // Upstream failed after part of the message was already delivered.
          // Retrying would append a second answer to the same message, so
          // close the open block and end this one with an error event.
          status = 'error';
          errorMessage = typeof streamError?.message === 'string' ? streamError.message : String(streamError);
          if (hasToolCalls) errorMessage += ' (tool call arguments may be truncated)';
          if (currentBlockType !== null) {
            res.write(`event: content_block_stop\ndata: {"type":"content_block_stop","index":${currentBlockIndex}}\n\n`);
            currentBlockType = null;
          }
          res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: errorMessage } })}\n\n`);
        } else if (!hasContent) {
          // Empty stream — no content was sent to client (regardless of whether
          // finish_reason arrived), safe to retry with next provider.
          // Skip logUsage here: this is a retryable error, the final outcome will be logged
          // by the retry attempt (success) or the "All providers failed" block below.
          const pe = new Error('Stream ended without finish_reason') as Error & ProviderError;
          pe.status = 502;
          pe.retryable = true;
          pe.code = 'empty_stream';
          throw pe;
        } else if (!streamFinished) {
          status = 'error';
          errorMessage = 'Stream ended without finish_reason';
        } else if (totalUsage.total_tokens === 0 && accumulatedText) {
          // Content was delivered and stream finished, but upstream returned
          // no usage data (some providers drop usage on certain paths, e.g.
          // Z.ai under load). Treat as success — the user's request was
          // satisfied — and estimate tokens from the request/response so
          // billing still deducts something close to actual usage.
          const promptText = [
            typeof body.system === 'string' ? body.system : '',
            ...((body.messages || []) as any[]).flatMap((m: any) => {
              if (typeof m.content === 'string') return [m.content];
              if (Array.isArray(m.content)) {
                return m.content
                  .filter((b: any) => b && (b.type === 'text' || b.type === 'tool_result'))
                  .map((b: any) => typeof b === 'string' ? b : (b.text ?? (typeof b.content === 'string' ? b.content : '')));
              }
              return [];
            }),
          ].join('\n');
          const estimatedPrompt = estimateTokens(promptText);
          const estimatedCompletion = estimateTokens(accumulatedText) + estimateTokens(accumulatedThinking);
          totalUsage = {
            prompt_tokens: estimatedPrompt,
            completion_tokens: estimatedCompletion,
            total_tokens: estimatedPrompt + estimatedCompletion,
          };
          status = 'success';
          // Keep a non-null note so the dashboard Reason column surfaces
          // that usage was reconstructed, not provider-reported.
          errorMessage = 'usage_missing_estimated';
        } else if (totalUsage.total_tokens === 0) {
          // Stream finished and no usage was reported, but we also have no
          // real text content (only a role-only chunk or a thinking block).
          // The client received an effectively empty assistant message —
          // safe to retry with the next provider in the fallback chain.
          const pe = new Error('Stream ended without finish_reason') as Error & ProviderError;
          pe.status = 502;
          pe.retryable = true;
          pe.code = 'empty_stream';
          throw pe;
        } else {
          status = 'success';
        }

        const latencyMs = Date.now() - startTime;
        // Price and log by the model that actually served the request.
        const servedModelId = entry.model?.model_id || body.model;
        const model = resolveModel(servedModelId);
        const costCents = model ? toCents(calculateCost(totalUsage, model)) : 0;

        if (!wasCancelled) {
          res.end();
        }

        if (status === 'cancelled' || status === 'error') {
          if (model && req.userId && totalUsage.total_tokens > 0) {
            deductUsage(req.userId!, totalUsage, model);
          }
          logUsage({
            userId: req.userId!, apiKeyId: req.apiKeyId || null,
            modelId: servedModelId, providerId: entry.providerConfig.id,
            providerName: entry.providerConfig.name,
            providerModelId: entry.providerModelId, requestId,
            inputTokens: totalUsage.prompt_tokens, outputTokens: totalUsage.completion_tokens,
            totalTokens: totalUsage.total_tokens,
            cacheReadInputTokens: totalUsage.cache_read_input_tokens || 0,
            cacheCreationInputTokens: totalUsage.cache_creation_input_tokens || 0,
            costCents, latencyMs, ttftMs,
            finishReason: !streamFinished ? null : finishReason,
            status, errorMessage,
            ipAddress: req.ip || null, userAgent: req.headers['user-agent'] || null,
          });
          cleanup();
          return;
        }

        // Post-stream billing
        if (model && req.userId) {
          deductUsage(req.userId!, totalUsage, model);
        }
        logUsage({
          userId: req.userId!, apiKeyId: req.apiKeyId || null,
          modelId: servedModelId, providerId: entry.providerConfig.id,
          providerName: entry.providerConfig.name,
          providerModelId: entry.providerModelId, requestId,
          inputTokens: totalUsage.prompt_tokens, outputTokens: totalUsage.completion_tokens,
          totalTokens: totalUsage.total_tokens,
          cacheReadInputTokens: totalUsage.cache_read_input_tokens || 0,
          cacheCreationInputTokens: totalUsage.cache_creation_input_tokens || 0,
          costCents, latencyMs, ttftMs,
          finishReason,
          status, errorMessage,
          ipAddress: req.ip || null, userAgent: req.headers['user-agent'] || null,
        });
        cleanup();
        return;
      } catch (err: any) {
        // If client disconnected, stop retrying. The aborted upstream request
        // surfaces here as a stream error — that is a cancel, not a provider
        // failure, so it must not be logged below as "All providers failed".
        if (clientDisconnected) {
          stoppedByClient = true;
          break;
        }

        const message = typeof err?.message === 'string' ? err.message : String(err);
        const pe: ProviderError = err?.retryable !== undefined ? err : {
          status: typeof err?.status === 'number' ? err.status : 500,
          message,
          retryable: false,
        };
        errors.push(pe);
        lastFailedEntry = entry;

        if (pe.retryable && i < entries.length - 1) {
          console.error(`[fallback] ${entry.providerConfig.name}/${entry.providerModelId} failed (retryable): ${pe.status} ${message} — retrying with next provider`);
          res.write(`: Retrying with next provider...\n\n`);
          continue;
        }
        // Send timeout error to client immediately instead of hanging
        if (pe.code === 'upstream_timeout') {
          res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Upstream provider connection timed out' } })}\n\n`);
        }
        break;
      }
    }

    if (stoppedByClient) {
      // The client went away before any content was delivered.
      logUsage({
        userId: req.userId!, apiKeyId: req.apiKeyId || null,
        modelId: body.model,
        providerId: lastFailedEntry?.providerConfig?.id || '',
        providerName: lastFailedEntry?.providerConfig?.name || '',
        providerModelId: lastFailedEntry?.providerModelId || body.model, requestId,
        inputTokens: 0, outputTokens: 0, totalTokens: 0,
        cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
        costCents: 0, latencyMs: Date.now() - startTime,
        ttftMs: null,
        finishReason: null,
        status: 'cancelled', errorMessage: 'Client disconnected',
        ipAddress: req.ip || null, userAgent: req.headers['user-agent'] || null,
      });
      return;
    }

    // All providers failed. The status line went out with the stream, so "the
    // request is too long" can only be flagged in the error itself.
    const tooLong = allTooLong(errors);
    const errorEvent = tooLong
      ? { type: 'error', error: { type: tooLong.type, message: tooLong.message } }
      : {
        type: 'error',
        error: {
          type: 'api_error',
          message: `All providers failed: ${errors.map(e => e.message).join('; ')}`,
        },
      };
    res.write(`event: error\ndata: ${JSON.stringify(errorEvent)}\n\n`);
    res.end();

    const latencyMs = Date.now() - startTime;
    logUsage({
      userId: req.userId!,
      apiKeyId: req.apiKeyId || null,
      modelId: body.model,
      providerId: lastFailedEntry?.providerConfig?.id || '',
      providerName: lastFailedEntry?.providerConfig?.name || '',
      providerModelId: lastFailedEntry?.providerModelId || body.model,
      requestId,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      costCents: 0,
      latencyMs,
      ttftMs: null,
      finishReason: null,
      status: 'error',
      errorMessage: errors.map(e => e.message).join('; '),
      ipAddress: req.ip || null,
      userAgent: req.headers['user-agent'] || null,
    });
  } finally {
    cleanup();
  }
}

export default router;
