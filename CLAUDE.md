# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

OpenClaw Router is an AI model routing gateway that provides unified OpenAI/Anthropic-compatible APIs, aggregating multiple providers (OpenAI, Anthropic, Gemini, Mistral, Minimax, etc.) with fallback chains, billing, and a management dashboard.

## Commands

```bash
npm run dev          # Development with hot reload (tsx watch)
npm run build        # TypeScript compile + copy assets (dashboard HTML, SQL schema)
npm start            # Run compiled dist/index.js
npm run seed         # Initialize DB with admin user and default data
npm run create-admin # Create admin user interactively
npm run migrate      # Run database migrations
npx tsc --noEmit     # Type check only (no output)
```

No test framework is configured. Verify changes with `npx tsc --noEmit` and manual testing.

## Architecture

### Request Flow

1. Express middleware chain: body parsing → auth → rate limiting → route handler
2. Route handler validates request with Zod schema
3. `resolveRoute(modelId)` looks up routing config, falls back to models table
4. `createProvider(config)` instantiates the provider (registry pattern)
5. Provider executes request (streaming or non-streaming)
6. Usage is logged and balance deducted after response completes

### Provider Plugin System

- **Base class**: `src/providers/base.ts` — abstract `chat()`, `chatStream()`, `testConnection()`, `listModels()`
- **Registry**: `src/providers/registry.ts` — maps `provider.type` string to class
- **Implementations**: `openai.ts`, `anthropic.ts`, `gemini.ts`, `mistral.ts`, `openai-compatible.ts`
- Adding a provider: create class extending `BaseProvider`, register in `registry.ts`
- `listModels()` is for model discovery only: GET the upstream's model list (use `fetchModelList()`), normalise to `RemoteModel[]`, and **reject** with a short, key-free reason on failure (the URL is never part of the message — Gemini's contains the API key). `rowToProviderConfig()` (`src/providers/router.ts`) is the one place that resolves a provider's effective key and base URL; discovery must go through it too

### Streaming

- SSE via `text/event-stream` with 5-second keepalive pings
- **Critical**: Use `res.on('close')` for client disconnect detection, NOT `req.on('close')` (Node.js v22 fires `req close` as false positive)
- **Timeout strategy differs by path**:
  - **Streaming** (`chatStream`): use a manual `AbortController` + `clearTimeout` that covers ONLY the `fetch()` connect phase (`CONNECT_TIMEOUT`, capped at 120s). Do NOT use `AbortSignal.timeout()` here — it would kill the stream reader mid-flight after fetch returns.
  - **Non-streaming** (`chat()`): use `BaseProvider.fetchWithTimeout()` (`src/providers/base.ts`), which wraps `AbortSignal.timeout()` and converts `TimeoutError`/`AbortError` into a retryable `ProviderError` (status 504, `code: 'upstream_timeout'`). Without this, a bare native `TimeoutError` carries no `retryable` flag and never triggers fallback.
- OpenAI-compatible providers send `stream_options: { include_usage: true }` for token counting; some (e.g. MiniMax) report cache hits under `usage.prompt_tokens_details.cached_tokens`, hoisted to `cache_read_input_tokens`
- **Stream-error propagation invariant**: when an upstream error surfaces during streaming (including Anthropic SSE `event:error`), it must **reject** the shared `streamDone` Promise in the route handler so the outer catch can retry with the next provider. Never write the error directly to `res`/`res.end()` from the stream `on('error')` handler — that swallows the error, bypasses the fallback chain, and hands the client a useless `stream_error` instead of the next provider's response. Whether retry is safe also depends on `hasContent`/`streamFinished` (already-delivered content can't be taken back).
- **`/v1/messages` re-emits Anthropic streams, it does not pass them through** (`messages.ts` turns internal chunks back into content blocks). A delta must fit the block it lands on, or a client aborts with "Content block is not a thinking block": `signature_delta` and `thinking_delta` belong to an open `thinking` block — never to a `redacted_thinking` one — and every switch of block emits `content_block_stop` for the block it leaves. `redacted_thinking` is complete at `content_block_start` and never gets deltas. Check a change here with a strict accumulator (delta type vs. open block type, block indices in sequence, one open block at a time), as `verify6.ts` does.
- **Anthropic-only fields travel through `/v1/messages` unchanged**: `signature` on thinking blocks (in requests and in non-streaming responses) and `cache_control` on system blocks, content blocks (including `tool_result`) and tool definitions. They must be listed in the request's Zod schema — Zod strips unlisted keys, which silently dropped both before. Anthropic-type upstreams receive them; OpenAI-compatible and Gemini ones do not (`openai.ts` strips them, `gemini.ts` maps fields explicitly).
- **A `system`-role message inside `messages` is instructions, not conversation**: Claude Code sends its environment and project context this way after the user's message. `toProviderMessages()` folds it into the leading system message (after the `system` prompt) so the model actually sees it — it used to be dropped silently. The classifier must not read it as the user's request either (see below)

### Database

- SQLite with WAL mode via `better-sqlite3` (synchronous API)
- Schema: `src/db/schema.sql`
- Provider API keys are AES-256 encrypted in DB (`src/services/encryption.ts`)
- Environment overrides: `PROVIDER_{NAME}_API_KEY` and `PROVIDER_{NAME}_BASE_URL` override DB config

### Billing

- All costs stored as integer cents (USD * 100)
- Per-token pricing: `(tokens * price_per_1k) / 1000`
- Token counting: provider-reported usage first, character-based estimation as fallback

### Model Discovery

- Every provider adapter implements `listModels()`; `src/services/model-discovery.ts` calls them (manual `POST /admin/model-discovery/sync`, plus a scheduled run — `MODEL_DISCOVERY_INTERVAL_HOURS`, default 24, `0` disables) and stores the result in `discovered_models`
- A discovered model is **not routable** until a person confirms price and tier (`POST /admin/model-discovery/:id/confirm`). Both that endpoint and `POST /admin/models` go through `addModelForProvider()` (`src/services/model-catalog.ts`)
- **The same model id from several providers**: an id keeps one `models` row, which carries its price, tier and capabilities (requests served through the route are billed at that row's price). Adding the id again from another provider — from either Add dialog — is not a 409: the provider becomes the next fallback of a route under that id (`attachProviderToModel()`, which creates the route when the model stood alone; priority = last + 10). Because that route takes over serving the id, the model's Active switch and its deletion on the Models page apply to the route too. A provider that is already in the chain is rejected
- **Editing a route** (Routes page → Edit, `PUT /admin/routes/:id`): entries can be reordered, added, removed and switched off one by one — an off entry stays in the chain but is skipped. A save replaces the whole chain, so an empty one is rejected; everything in the request lands in one transaction. The route's Active switch also applies to the model row of the same id, for the same reason as above
- `discovered_models.status` is only `pending` / `ignored`. "Already added" is derived at read time by matching the provider and upstream id against `models` **and** `route_entries` — never stored — so the tables cannot drift apart
- `model_sync_state` keeps the last listing outcome per provider; a failed listing leaves `discovered_models` untouched and hides that provider from the "configured but not listed upstream" check

### Model "auto" Scheduling

- `classifyRequest()` (`src/services/task-tier.ts`) decides the tier — heavy / light, uncertain → heavy; tool rounds inherit the conversation's tier. It scores **only what the person typed**: context a client injects is left out — `<system-reminder …>` blocks (the tag may carry attributes), `system`-role messages inside `messages`, and the context Claude Code appended as a user message in older versions (`As you answer the user's questions, you can use the following context:` / `# Environment`). Before that, every Claude Code request was scored on its 10k-character injected context and came out heavy. `orderForTask()` (`src/services/auto-routing.ts`) then gives the order in which models are tried:
  1. the tier's own models, by `models.tier_rank` (ties by id) under the tier's strategy — `strategy_heavy` / `strategy_light` in `routing_config`, falling back to `default_strategy`
  2. the other tier's models, only when the cross-over switch allows it (`auto_heavy_to_light`, default on; `auto_light_to_heavy`, default off) — and always when the tier has no model at all
- Inside one model, its route's providers are tried by route priority before the next model. Keep `priority` for agent traffic: the order is stable, so a conversation stays on one model and provider prompt caches survive
- **Request size**: `tokensNeeded()` estimates the prompt (text + tool definitions + a flat allowance per image; image bytes are not read as text) plus room for the answer. Models with a known window smaller than that are skipped — `models.context_window`, else the largest `contextWindow` a provider's model list reported for the model or for any provider in its route; unknown windows are never filtered. When nothing of the tier fits, the other tier is used if crossing is allowed, otherwise the tier is tried anyway and the upstream decides
- **"Context length exceeded" is retryable** (`isContextOverflow()` in `src/providers/base.ts`), so the chain moves on to a provider or model with a larger window. When every provider says it, the client gets a 400 `context_length_exceeded` carrying the upstream's own words (`allTooLong()`), not a 502 "All providers failed" — it is the client's to fix
- What was decided is appended to `usage_logs.route_reason` (skipped models, tier crossings), and the Quality & Routing page's preview accepts `context_tokens` to show the same for a hypothetical request

### Dashboard

- Single HTML file: `src/dashboard/index.html` — pure vanilla JS, no build step
- SPA with hash-based routing (`#/dashboard`, `#/providers`, etc.)
- Served by `src/dashboard/dashboard.ts` at both `/` and `/admin` — the latter is the address the startup log announces. GET only: the `/admin/…` paths beneath it belong to the admin API
- JWT auth separate from API key auth
- Filter pattern: global state variables (`dashboardProvider`, `dashboardUser`) passed as query params to `/admin/dashboard/*` endpoints

## Key Files

| File | Purpose |
|------|---------|
| `src/config.ts` | Environment config, defaults, provider key env vars |
| `src/types.ts` | All TypeScript interfaces (ProviderConfig, ProviderRequest, StreamChunk, etc.) |
| `src/providers/router.ts` | Route resolution with multi-provider fallback and auto-routing strategies |
| `src/routes/v1/chat.ts` | OpenAI `/v1/chat/completions` endpoint |
| `src/routes/v1/messages.ts` | Anthropic `/v1/messages` endpoint with SSE conversion |
| `src/routes/admin/dashboard.ts` | Dashboard API endpoints with provider/user filters |
| `src/middleware/auth.ts` | API key validation (SHA-256 hash, supports Bearer and x-api-key) |
| `src/services/key-manager.ts` | Key hashing, validation, and CRUD |
| `src/services/model-discovery.ts` | Model discovery: sync provider model lists, confirm/ignore, scheduled sync |
| `src/services/task-tier.ts` | `model="auto"` task tiers: heuristic classifier (heavy / light) and the per-conversation tier memory |

## Conventions

- Provider errors carry `retryable: boolean` and `status: number` for fallback logic. Retryable means "the next provider may do better": 429 / 5xx, quota and rate limits, connect timeouts, and requests too long for the model. A 401 or a malformed request is not
- Zod schemas validate all API inputs before processing
- SQL filter helpers use parameterized queries (`?` placeholders) to prevent injection
- pino for structured JSON logging
