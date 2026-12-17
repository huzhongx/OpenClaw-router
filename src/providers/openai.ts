import type {
  ProviderConfig,
  ProviderRequest,
  ProviderResponse,
  ProviderChoice,
  ProviderMessage,
  RemoteModel,
  StreamChunk,
  ProviderError,
} from '../types';
import { BaseProvider, asNumber, asString, isContextOverflow } from './base';

// Listed by GET /models but unusable with /chat/completions: embeddings, audio,
// image, moderation, legacy completions and reranker families.
const NON_CHAT_MODEL_ID = /^(text-embedding|dall-e|whisper|tts-|gpt-image|gpt-audio|gpt-realtime|omni-moderation|text-moderation|babbage|davinci|text-search|text-similarity|code-search|rerank|embed-)/i;

/**
 * Fields of the Anthropic format that travel inside the router's messages —
 * prompt-cache breakpoints, and the thinking blocks an Anthropic upstream
 * needs back — have no meaning on an OpenAI-compatible API, and a strict one
 * rejects unknown keys. Leave them out.
 */
function withoutCacheControl<T extends object>(value: T): T {
  if (!value || typeof value !== 'object' || !('cache_control' in value)) return value;
  const { cache_control, ...rest } = value as Record<string, unknown>;
  return rest as T;
}

function toOpenAiMessage(message: ProviderMessage): ProviderMessage {
  const { _thinking_blocks, ...rest } = message as ProviderMessage & { _thinking_blocks?: unknown };
  const out = withoutCacheControl(rest);
  return Array.isArray(out.content) ? { ...out, content: out.content.map(withoutCacheControl) } : out;
}

export class OpenAIProvider extends BaseProvider {
  async chat(request: ProviderRequest): Promise<ProviderResponse> {
    const body = this.buildBody(request);
    const res = await this.fetchWithTimeout(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      await this.handleError(res);
    }

    const data: any = await res.json();

    // Handle non-standard response formats
    // Some providers return { result, choices } or { output, data } instead of { choices }
    if (!data.choices && (data.result || data.output || data.data || data.content)) {
      const text = data.result || data.output || (Array.isArray(data.data) ? data.data[0]?.content : null) || data.content || '';
      data.choices = [{
        index: 0,
        message: { role: 'assistant', content: typeof text === 'string' ? text : JSON.stringify(text) },
        finish_reason: 'stop',
      }];
      if (!data.usage) {
        data.usage = { prompt_tokens: data.prompt_tokens || data.input_tokens || 0, completion_tokens: data.completion_tokens || data.output_tokens || 0, total_tokens: 0 };
        data.usage.total_tokens = data.usage.prompt_tokens + data.usage.completion_tokens;
      }
      if (!data.id) data.id = `ocr-${Date.now()}`;
      if (!data.model) data.model = this.config.name;
    }

    return this.transformResponse(data);
  }

  async *chatStream(request: ProviderRequest, signal?: AbortSignal): AsyncIterable<StreamChunk> {
    const body = this.buildBody({ ...request, stream: true });
    // Use manual AbortController + clearTimeout so timeout only covers fetch(),
    // NOT the subsequent stream reading.
    // Cap at 120s but respect shorter provider timeouts (e.g. 30s).
    const CONNECT_TIMEOUT = Math.min(120_000, this.timeout);
    const connectController = new AbortController();
    const connectTimer = setTimeout(() => connectController.abort(), CONNECT_TIMEOUT);
    let res: Response;
    try {
      const fetchSignal = signal
        ? AbortSignal.any([signal, connectController.signal])
        : connectController.signal;
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: fetchSignal,
      });
    } catch (err: any) {
      clearTimeout(connectTimer);
      if (connectController.signal.aborted && !signal?.aborted) {
        const pe = new Error(`Upstream connection timeout (${Math.round(CONNECT_TIMEOUT / 1000)}s)`) as Error & ProviderError;
        pe.status = 504;
        pe.retryable = true;
        pe.code = 'upstream_timeout';
        throw pe;
      }
      throw err;
    }
    clearTimeout(connectTimer);

    if (!res.ok) {
      await this.handleError(res);
    }

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data: ')) continue;
        const data = trimmed.slice(6);
        if (data === '[DONE]') return;

        try {
          const parsed = JSON.parse(data);
          // OpenAI-compatible providers (notably MiniMax) report cache hits
          // under usage.prompt_tokens_details.cached_tokens. Hoist it to the
          // top-level cache_read_input_tokens field so the rest of the router
          // (normalizeUsage, logUsage) can treat it uniformly with Anthropic.
          let usage = parsed.usage;
          if (usage && usage.prompt_tokens_details?.cached_tokens != null) {
            usage = {
              ...usage,
              cache_read_input_tokens: usage.prompt_tokens_details.cached_tokens,
            };
          }
          yield {
            id: parsed.id,
            model: parsed.model,
            choices: (parsed.choices || []).map((c: any) => ({
              index: c.index ?? 0,
              delta: c.delta || {},
              finish_reason: c.finish_reason || null,
            })),
            usage: usage || undefined,
          };
        } catch {
          // Skip malformed chunks
        }
      }
    }
  }

  async testConnection(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/models`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(10000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * GET {baseUrl}/models. Covers OpenAI, Mistral and the OpenAI-compatible
   * gateways; also inherited by MistralProvider and OpenAICompatibleProvider.
   */
  async listModels(): Promise<RemoteModel[]> {
    const data = await this.fetchModelList(`${this.baseUrl}/models`, this.headers());
    // OpenAI / Mistral / Anthropic-style listings use "data"; some gateways use "models".
    if (!Array.isArray(data?.data) && !Array.isArray(data?.models)) {
      throw new Error('unrecognized response: no model list');
    }
    const items: unknown[] = Array.isArray(data.data) ? data.data : data.models;
    const seen = new Set<string>();
    const out: RemoteModel[] = [];
    for (const raw of items) {
      const item: Record<string, any> = typeof raw === 'string' ? { id: raw } : (raw && typeof raw === 'object' ? raw : {});
      const id = asString(item.id ?? item.name ?? item.model) || '';
      if (!id || seen.has(id) || NON_CHAT_MODEL_ID.test(id)) continue;
      seen.add(id);
      const created = asNumber(item.created);
      out.push({
        id,
        displayName: asString(item.display_name ?? item.displayName) || (item.id ? asString(item.name) : undefined),
        ownedBy: asString(item.owned_by ?? item.ownedBy),
        createdAt: asString(item.created_at) || (created !== undefined ? new Date(created * 1000).toISOString() : undefined),
        contextWindow: asNumber(item.context_length ?? item.context_window ?? item.max_context_length ?? item.input_token_limit),
        maxOutputTokens: asNumber(item.max_completion_tokens ?? item.max_output_tokens ?? item.output_token_limit ?? item.top_provider?.max_completion_tokens),
        // OpenRouter-style pricing, as USD-per-token strings
        inputPricePerToken: asNumber(item.pricing?.prompt),
        outputPricePerToken: asNumber(item.pricing?.completion),
      });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  protected headers(): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      h['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return h;
  }

  private buildBody(request: ProviderRequest): any {
    const body: any = {
      model: request.model,
      messages: request.messages.map(toOpenAiMessage),
    };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.top_p !== undefined) body.top_p = request.top_p;
    if (request.max_tokens !== undefined) {
      const fieldName = this.config.extra?.max_tokens_field || 'max_tokens';
      body[fieldName] = request.max_tokens;
    }
    if (request.stop) body.stop = request.stop;
    if (request.stream !== undefined) body.stream = request.stream;
    if (request.stream) body.stream_options = { include_usage: true };
    if (request.tools?.length) {
      // Anthropic's cache_control on a tool definition is meaningless (and can be
      // rejected as unknown) on an OpenAI-compatible API: leave it out.
      body.tools = request.tools.map(t => (t.function?.cache_control === undefined ? t : { ...t, function: { ...t.function, cache_control: undefined } }));
    }
    if (request.tool_choice) body.tool_choice = request.tool_choice;
    if (request.response_format) body.response_format = request.response_format;
    if (request.user) body.user = request.user;
    return body;
  }

  private transformResponse(data: any): ProviderResponse {
    return {
      id: data.id,
      model: data.model,
      choices: (data.choices || []).map((c: any): ProviderChoice => ({
        index: c.index ?? 0,
        message: c.message || { role: 'assistant', content: null },
        finish_reason: c.finish_reason || null,
      })),
      usage: {
        prompt_tokens: data.usage?.prompt_tokens || 0,
        completion_tokens: data.usage?.completion_tokens || 0,
        total_tokens: data.usage?.total_tokens || 0,
        cache_read_input_tokens: data.usage?.prompt_tokens_details?.cached_tokens || 0,
        cache_creation_input_tokens: 0,
      },
    };
  }

  private async handleError(res: Response): Promise<never> {
    let message = `HTTP ${res.status}`;
    let code: string | undefined;
    try {
      const data: any = await res.json();
      message = data.error?.message || message;
      code = data.error?.code;
    } catch { /* ignore parse error */ }

    const err = new Error(message) as Error & ProviderError;
    err.status = res.status;
    err.code = code;
    // 429 (rate limit) and 5xx are always retryable.
    let retryable = res.status === 429 || res.status >= 500;
    // Some providers (e.g. Tencent hy3, MiniMax) return quota / usage-limit
    // errors with non-429 HTTP status. These are per-provider limits — the
    // request can still succeed on the next provider in the fallback chain, so
    // treat them as retryable. Detect via Zhipu/OpenAI-style numeric error
    // codes (1308 = quota/rate limit reached) and keyword heuristics.
    const codeNum = Number(code);
    const isQuotaError =
      codeNum === 1308 ||
      /\b(使用上限|用量上限|Token Plan|5 小时的使用上限|rate.?limit|quota|too many requests)\b/i.test(message);
    if (isQuotaError) retryable = true;
    // Too long for this model: the next one may have a larger window.
    if (!retryable && isContextOverflow(message, code)) retryable = true;
    err.retryable = retryable;
    throw err;
  }
}
