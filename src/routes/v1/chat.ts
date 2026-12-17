import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { resolveRoute, resolveModel, listActiveModels, AutoRouteRequiredError, resolveRouteWithFallbacks } from '../../providers/router';
import { allTooLong } from '../../providers/base';
import { autoRoute } from '../../services/auto-routing';
import { classifyRequest, setRouteDecision } from '../../services/task-tier';
import type { RoutingStrategy } from '../../types';
import { createProvider } from '../../providers/registry';
import { deductUsage, calculateCost, toCents } from '../../services/billing';
import { normalizeUsage, emptyUsage, isUsageValid, estimateTokens } from '../../services/token-counter';
import { logUsage, initUsageLogger } from '../../services/usage-logger';
import { apiKeyAuth } from '../../middleware/auth';
import { rateLimit } from '../../middleware/rate-limit';
import type { ChatCompletionRequest, ProviderRequest, ProviderError } from '../../types';
import { v4 as uuidv4 } from 'uuid';

const router = Router();

// Initialize usage logger on first import
initUsageLogger();

const chatSchema = z.object({
  model: z.string().min(1),
  messages: z.array(z.object({
    role: z.enum(['system', 'user', 'assistant', 'tool']),
    content: z.any(),
    tool_calls: z.any().optional(),
    tool_call_id: z.string().optional(),
    name: z.string().optional(),
  })).min(1),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().positive().optional(),
  stop: z.union([z.string(), z.array(z.string())]).optional(),
  stream: z.boolean().optional(),
  tools: z.array(z.any()).optional(),
  response_format: z.any().optional(),
  user: z.string().optional(),
  n: z.number().int().min(1).optional(),
});

// POST /v1/chat/completions
router.post('/chat/completions', apiKeyAuth, rateLimit, async (req: Request, res: Response) => {
  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: {
        message: parsed.error.issues.map(i => i.message).join(', '),
        type: 'invalid_request_error',
        param: null,
        code: 'invalid_request',
      },
    });
    return;
  }

  const body = parsed.data as ChatCompletionRequest;
  const startTime = Date.now();
  const requestId = `ocr-${uuidv4().slice(0, 8)}`;

  let effectiveModelId = body.model;

  try {
    let entries;
    (body as any)._effectiveModelId = effectiveModelId;
    try {
      entries = resolveRoute(body.model);
    } catch (err: any) {
      if (err instanceof AutoRouteRequiredError) {
        // Decide the task tier first: heavy tasks go to the heavy models,
        // light ones to the cheap models. The decision is parked for the usage
        // log, together with what the request size ruled out.
        const decision = classifyRequest(body, 'openai');
        const result = autoRoute(body, decision.tier);
        if (result.notes.length) decision.reason = [decision.reason, ...result.notes].filter(Boolean).join('；');
        setRouteDecision(requestId, decision);
        if (!result.selectedModelId) {
          res.status(422).json({ error: { message: 'No models available for auto-routing', type: 'invalid_request_error' } });
          return;
        }
        (body as any)._effectiveModelId = effectiveModelId;
        entries = resolveRouteWithFallbacks([result.selectedModelId, ...result.fallbackModelIds]);
      } else {
        throw err;
      }
    }

    if (body.stream) {
      return await handleStreaming(req, res, body, entries, requestId, startTime);
    }

    return await handleNonStreaming(req, res, body, entries, requestId, startTime);
  } catch (err: any) {
    const latencyMs = Date.now() - startTime;

    // Log error usage
    logUsage({
      userId: req.userId!,
      apiKeyId: req.apiKeyId || null,
      modelId: effectiveModelId,
      providerId: '',
      providerName: '',
      providerModelId: effectiveModelId,
      requestId,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costCents: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      latencyMs,
      ttftMs: null,
      finishReason: null,
      status: 'error',
      errorMessage: err.message || String(err),
      ipAddress: req.ip || null,
      userAgent: req.headers['user-agent'] || null,
    });

    if (err.retryable !== undefined) {
      res.status(err.status || 502).json({
        error: {
          message: err.message || 'Provider error',
          type: 'upstream_error',
          param: null,
          code: err.code || null,
        },
      });
      return;
    }

    res.status(404).json({
      error: {
        message: err.message || `Model not found: ${effectiveModelId}`,
        type: 'invalid_request_error',
        param: null,
        code: 'model_not_found',
      },
    });
  }
});

async function handleNonStreaming(
  req: Request,
  res: Response,
  body: ChatCompletionRequest,
  entries: any[],
  requestId: string,
  startTime: number,
): Promise<void> {
  const errors: ProviderError[] = [];
  const eid = (body as any)._effectiveModelId || body.model;
  let lastFailedEntry = entries[0];

  for (const entry of entries) {
    const provider = createProvider(entry.providerConfig);
    const providerRequest: ProviderRequest = {
      model: entry.providerModelId,
      messages: body.messages as any,
      temperature: body.temperature,
      top_p: body.top_p,
      max_tokens: body.max_tokens,
      stop: Array.isArray(body.stop) ? body.stop : body.stop ? [body.stop] : undefined,
      tools: body.tools,
      response_format: body.response_format,
      user: body.user,
    };

    try {
      const response = await provider.chat(providerRequest);
      const usage = normalizeUsage(response.usage);
      const latencyMs = Date.now() - startTime;
      const nsFinishReason = response.choices?.[0]?.finish_reason || null;

      // Price and log by the model that actually served the request. This is
      // eid for every request except model "auto", where eid is the literal
      // "auto" — that has no price row, so auto-routed requests were logged as
      // "auto" and never billed.
      const servedModelId = entry.model?.model_id || eid;
      const model = resolveModel(servedModelId);
      const costCents = model ? toCents(calculateCost(usage, model)) : 0;

      // Billing
      if (model && req.userId) {
        deductUsage(req.userId!, usage, model);
      }

      // Log usage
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

      // Return OpenAI-compatible response
      res.json({
        id: response.id || requestId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        // the model that answered, so a `model: "auto"` request can be told apart
        model: servedModelId,
        choices: response.choices.map(c => ({
          index: c.index,
          message: c.message,
          finish_reason: c.finish_reason,
        })),
        usage,
      });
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

  // All providers failed. When every one of them said the request itself is
  // too long, that is the client's to fix: a 400 with the upstream's own words.
  const tooLong = allTooLong(errors);
  if (tooLong) {
    res.status(400).json({ error: { message: tooLong.message, type: tooLong.type, param: null, code: tooLong.code } });
  } else {
    res.status(502).json({
      error: {
        message: `All providers failed: ${errors.map(e => String(e.message || e)).join('; ')}`,
        type: 'upstream_error',
        param: null,
        code: 'all_providers_failed',
      },
    });
  }

  logUsage({
    userId: req.userId!,
    apiKeyId: req.apiKeyId || null,
    modelId: eid,
    providerId: lastFailedEntry?.providerConfig?.id || '',
    providerName: lastFailedEntry?.providerConfig?.name || '',
    providerModelId: lastFailedEntry?.providerModelId || eid,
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

async function handleStreaming(
  req: Request,
  res: Response,
  body: ChatCompletionRequest,
  entries: any[],
  requestId: string,
  startTime: number,
): Promise<void> {
  const eid = (body as any)._effectiveModelId || body.model;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // Keepalive ping — prevents intermediaries (nginx, LB) from closing idle connection
  const pingInterval = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': ping\n\n');
    }
  }, 5_000);

  // AbortController for client disconnect (ESC / connection close)
  const clientAbort = new AbortController();
  let clientDisconnected = false;

  const onClientClose = () => {
    clientDisconnected = true;
    clientAbort.abort();
  };
  // Use res 'close' instead of req 'close' — only fires when connection
  // is closed BEFORE response.end(), avoiding false positives in Node.js v22
  res.on('close', onClientClose);

  // Cleanup helper
  const cleanup = () => {
    res.off('close', onClientClose);
    clearInterval(pingInterval);
  };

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
        messages: body.messages as any,
        temperature: body.temperature,
        top_p: body.top_p,
        max_tokens: body.max_tokens,
        stop: Array.isArray(body.stop) ? body.stop : body.stop ? [body.stop] : undefined,
        stream: true,
        tools: body.tools,
        response_format: body.response_format,
        user: body.user,
      };

      // Hoisted so the catch below can tell whether real output (text,
      // thinking or tool calls) was already sent to the client in this
      // attempt. Role-only chunks don't count: a retry may safely follow them.
      let streamedContent = false;
      // Model that serves this attempt — eid, or the concrete model for "auto"
      // (see handleNonStreaming).
      const servedModelId = entry.model?.model_id || eid;
      try {
        const providerStream = provider.chatStream(providerRequest, clientAbort.signal);
        let totalUsage = emptyUsage();
        let streamFinished = false;
        let finishReason: string | null = null;
        let hasContent = false; // Track if any meaningful chunk was written
        let hasToolCalls = false; // Track if tool_call deltas were sent
        // Accumulate streamed text so we can estimate completion tokens if the
        // upstream didn't return usage data (some providers drop usage on
        // certain paths, e.g. Z.ai under load).
        let accumulatedText = '';
        let accumulatedThinking = '';

        // Use Transform stream to convert provider chunks to SSE format
        const { Readable, Transform } = await import('stream');
        const sseTransform = new Transform({
          objectMode: true,
          transform(chunk: any, _encoding, callback) {
            if (chunk.usage && isUsageValid(chunk.usage)) totalUsage = chunk.usage;
            if (chunk.choices?.[0]?.finish_reason) {
              streamFinished = true;
              finishReason = chunk.choices[0].finish_reason;
            }

            // Capture TTFT on first chunk with any output (content, thinking, tool_calls)
            const delta = chunk.choices?.[0]?.delta;
            if (ttftMs === null && delta && (delta.content || delta.thinking || delta.tool_calls)) {
              ttftMs = Date.now() - startTime;
            }

            // Mark as having content if there's any delta payload (even empty role-only chunks count)
            if (delta && (delta.content || delta.thinking || delta.tool_calls || delta.role)) {
              hasContent = true;
            }
            // Real output was written to the client: a retry would append a
            // second answer to the same stream.
            if (delta && (delta.content || delta.thinking || delta.tool_calls)) {
              streamedContent = true;
            }
            if (delta?.tool_calls?.length) {
              hasToolCalls = true;
            }
            // Accumulate text for token estimation if usage is missing
            if (delta?.content) accumulatedText += delta.content;
            if (delta?.thinking) accumulatedThinking += delta.thinking;

            const sseData = `data: ${JSON.stringify({
              id: chunk.id || requestId,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: servedModelId,
              choices: chunk.choices,
              ...(chunk.usage ? { usage: chunk.usage } : {}),
            })}\n\n`;
            callback(null, sseData);
          },
          flush(callback) {
            // Only write [DONE] if stream produced meaningful content
            if (hasContent || streamFinished) {
              callback(null, 'data: [DONE]\n\n');
            } else {
              callback();
            }
          },
        });

        const readable = Readable.from(providerStream, { objectMode: true });
        // Forward provider errors (e.g. retryable upstream 1305) to the outer
        // for-loop catch so they can fall back to the next provider. Previously
        // this handler wrote a stream_error SSE and ended res directly, which
        // swallowed the error, bypassed the fallback chain, and gave clients a
        // useless "stream_error" instead of the next provider's response.
        //
        // We now ONLY reject the await so the outer catch (around line 566)
        // re-enters the for-loop's retryable path. We DO NOT res.end() here:
        // the outer catch's `continue` branch keeps res alive for the next
        // provider's stream to pipe into; if there is no next provider or all
        // fail, the "All providers failed" block (around line 597) writes the
        // error + [DONE] and res.end()s the response.
        let settled = false;
        const streamDone = new Promise<void>((resolve, reject) => {
          readable.on('error', (err) => {
            if (!settled) { settled = true; reject(err); }
          });
          sseTransform.on('error', (err) => {
            if (!settled) { settled = true; reject(err); }
          });
          sseTransform.on('end', () => {
            if (!settled) { settled = true; resolve(); }
          });
        });
        readable.pipe(sseTransform).pipe(res, { end: false });
        await streamDone;

        const wasCancelled = clientDisconnected;
        let status: 'success' | 'cancelled' | 'error';
        let errorMessage: string | null = null;

        if (wasCancelled && !streamFinished) {
          status = 'cancelled';
          errorMessage = 'Client disconnected';
        } else if (!streamFinished && !hasContent) {
          // Empty stream — no content was sent to client, safe to retry with next provider.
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
            ...(body.messages || []).map((m: any) => {
              if (typeof m.content === 'string') return m.content;
              if (Array.isArray(m.content)) {
                return m.content
                  .filter((b: any) => b && b.type === 'text')
                  .map((b: any) => b.text || '')
                  .join('');
              }
              return '';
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

        // Write [DONE] for non-empty but unfinished streams (hasContent but !streamFinished)
        if (!wasCancelled && hasContent && !streamFinished) {
          // Warn client if tool_call arguments were truncated
          if (hasToolCalls) {
            res.write(`data: ${JSON.stringify({ error: { message: 'Tool call arguments truncated due to incomplete stream', type: 'upstream_error', code: 'tool_call_truncated' } })}\n\n`);
          }
          res.write('data: [DONE]\n\n');
        }

        const latencyMs = Date.now() - startTime;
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
          finishReason: finishReason,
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

        // Real output already reached the client: retrying would append a
        // second answer to the same stream. End here instead — the "All
        // providers failed" block below sends the error + [DONE] and logs it.
        if (streamedContent) break;

        if (pe.retryable && i < entries.length - 1) {
          console.error(`[fallback] ${entry.providerConfig.name}/${entry.providerModelId} failed (retryable): ${pe.status} ${message} — retrying with next provider`);
          res.write(`: Retrying with next provider...\n\n`);
          continue;
        }
        // Send timeout error to client immediately instead of hanging
        if (pe.code === 'upstream_timeout') {
          res.write(`data: ${JSON.stringify({ error: { message: `Upstream provider connection timed out`, type: 'upstream_error', code: 'upstream_timeout' } })}\n\n`);
        }
        break;
      }
    }

    if (stoppedByClient) {
      // The client went away before any content was delivered.
      logUsage({
        userId: req.userId!,
        apiKeyId: req.apiKeyId || null,
        modelId: eid,
        providerId: lastFailedEntry?.providerConfig?.id || '',
        providerName: lastFailedEntry?.providerConfig?.name || '',
        providerModelId: lastFailedEntry?.providerModelId || eid,
        requestId,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costCents: 0,
        latencyMs: Date.now() - startTime,
        ttftMs: null,
        finishReason: null,
        status: 'cancelled',
        errorMessage: 'Client disconnected',
        ipAddress: req.ip || null,
        userAgent: req.headers['user-agent'] || null,
      });
      return;
    }

    // All providers failed. The status line went out with the stream, so "the
    // request is too long" can only be flagged in the error itself.
    const tooLong = allTooLong(errors);
    const errorData = tooLong
      ? { error: { message: tooLong.message, type: tooLong.type, code: tooLong.code } }
      : {
        error: {
          message: `All providers failed: ${errors.map(e => String(e.message || e)).join('; ')}`,
          type: 'upstream_error',
          code: 'all_providers_failed',
        },
      };
    res.write(`data: ${JSON.stringify(errorData)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();

    const latencyMs = Date.now() - startTime;
    logUsage({
      userId: req.userId!,
      apiKeyId: req.apiKeyId || null,
      modelId: eid,
      providerId: lastFailedEntry?.providerConfig?.id || '',
      providerName: lastFailedEntry?.providerConfig?.name || '',
      providerModelId: lastFailedEntry?.providerModelId || eid,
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
