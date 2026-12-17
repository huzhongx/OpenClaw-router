import type {
  ProviderConfig,
  ProviderError,
  ProviderRequest,
  ProviderResponse,
  RemoteModel,
  StreamChunk,
} from '../types';

// ---- helpers for reading loosely-typed "list models" responses ----

/** A trimmed non-empty string, or undefined. */
export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** A finite number from a number or numeric string, or undefined. */
export function asNumber(value: unknown): number | undefined {
  if (value == null || value === '' || typeof value === 'boolean') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * "This request does not fit the model": the upstream rejected it for its size,
 * not its content. That says nothing about the provider's health, and the next
 * provider — or, under model "auto", the next model — may have a larger window,
 * so such an error is worth a retry instead of failing the request.
 */
const CONTEXT_OVERFLOW_RE = /context[_ -]?length|context[_ -]?window|context size|maximum context|max context|too many tokens|token limit|input (?:is )?too long|prompt is too long|exceeds? the (?:maximum|context|model)|input token count exceeds|requested \d+ tokens|(?:上下文|输入|提示词|请求)[^\n。]{0,16}(?:过长|超出|超限|上限|长度限制|超过)/i;

export function isContextOverflow(message: string, code?: string): boolean {
  return code === 'context_length_exceeded' || CONTEXT_OVERFLOW_RE.test(message || '');
}

/**
 * When every provider rejected the request for its size, nothing is wrong with
 * the gateway and retrying will not help: the client has to shorten the
 * request. Returns the error to give it — the last upstream's own words, as a
 * 400 — or null when the failures were of any other kind.
 */
export function allTooLong(errors: Array<{ message?: string; code?: string }>): { message: string; type: 'invalid_request_error'; code: 'context_length_exceeded' } | null {
  if (errors.length === 0) return null;
  if (!errors.every(e => isContextOverflow(String(e.message || ''), e.code))) return null;
  return {
    message: errors[errors.length - 1].message || 'The request is too long for every model that could serve it',
    type: 'invalid_request_error',
    code: 'context_length_exceeded',
  };
}

const LIST_STATUS_HINTS: Record<number, string> = {
  401: ' — API key rejected',
  403: ' — not allowed to list models',
  404: ' — this endpoint does not offer a model list',
  429: ' — rate limited',
};

/**
 * Short, key-free description of a failed "list models" response: the
 * provider's own explanation when it sent one ("No active Token Plan
 * subscription available", …), otherwise a generic hint for the status code.
 */
async function listErrorDetail(res: Response, apiKey: string): Promise<string> {
  let body = '';
  try {
    body = await res.text();
  } catch { /* unreadable body */ }
  let message = '';
  try {
    const data = JSON.parse(body);
    message = data?.error?.message || data?.message || (typeof data?.error === 'string' ? data.error : '');
  } catch { /* not JSON: the generic hint below is all there is */ }
  if (message) {
    // Some gateways echo the presented credential in their error text.
    const text = apiKey.length >= 8 ? String(message).split(apiKey).join('[redacted]') : String(message);
    return `: ${text.replace(/\s+/g, ' ').slice(0, 200)}`;
  }
  return LIST_STATUS_HINTS[res.status] || '';
}

export abstract class BaseProvider {
  protected config: ProviderConfig;

  constructor(config: ProviderConfig) {
    this.config = config;
  }

  abstract chat(request: ProviderRequest): Promise<ProviderResponse>;
  abstract chatStream(request: ProviderRequest, signal?: AbortSignal): AsyncIterable<StreamChunk>;
  abstract testConnection(): Promise<boolean>;
  /** What the upstream currently offers. Used only by model discovery; must reject on any failure. */
  abstract listModels(): Promise<RemoteModel[]>;

  get name(): string {
    return this.config.name;
  }

  protected get baseUrl(): string {
    return this.config.baseUrl.replace(/\/+$/, '');
  }

  protected get apiKey(): string {
    return this.config.apiKey;
  }

  protected get timeout(): number {
    return this.config.timeoutMs;
  }

  /** Merge external signal with timeout signal — either one aborting cancels the fetch */
  protected mergeSignal(signal?: AbortSignal): AbortSignal {
    if (!signal) return AbortSignal.timeout(this.timeout);
    const ac = new AbortController();
    const onTimeout = () => ac.abort(new DOMException('Timeout', 'TimeoutError'));
    const timer = setTimeout(onTimeout, this.timeout);
    const onExternal = () => { clearTimeout(timer); ac.abort(signal.reason); };
    signal.addEventListener('abort', onExternal, { once: true });
    ac.signal.addEventListener('abort', () => { clearTimeout(timer); signal.removeEventListener('abort', onExternal); }, { once: true });
    return ac.signal;
  }

  /**
   * fetch with the provider's timeout. Surfaces timeouts as retryable
   * ProviderErrors (status 504, code upstream_timeout) so the fallback loop
   * in chat.ts/messages.ts can switch to the next provider — mirroring the
   * connect-timeout handling in chatStream. Non-timeout errors (network, DNS,
   * etc.) are rethrown unchanged.
   *
   * Used by the non-streaming chat() path; without this, a 30s upstream hang
   * throws a bare native TimeoutError that carries no retryable flag and so
   * never triggers fallback.
   */
  protected async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(this.timeout) });
    } catch (err: any) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        const pe = new Error(`Upstream timeout (${Math.round(this.timeout / 1000)}s)`) as Error & ProviderError;
        pe.status = 504;
        pe.retryable = true;
        pe.code = 'upstream_timeout';
        throw pe;
      }
      throw err;
    }
  }

  /**
   * GET a provider's "list models" endpoint and return the parsed JSON, for
   * model discovery only. Every failure becomes an Error whose message is a
   * short, human-readable reason. The URL is deliberately kept out of that
   * message: for Gemini it contains the API key.
   */
  protected async fetchModelList(url: string, headers: Record<string, string>): Promise<any> {
    const timeoutMs = 15_000;
    let res: Response;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err: any) {
      // cause.code: ECONNREFUSED, ENOTFOUND, …; cause.message: e.g. "invalid port" for ports fetch refuses
      const reason = err?.cause?.code || err?.cause?.message || err?.name || 'unknown error';
      throw new Error(reason === 'TimeoutError' || reason === 'AbortError'
        ? `no response within ${timeoutMs / 1000}s`
        : `connection failed (${reason})`);
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}${await listErrorDetail(res, this.apiKey)}`);
    }
    try {
      return await res.json();
    } catch {
      throw new Error('response is not JSON');
    }
  }
}
