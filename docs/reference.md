# Maintainer & Protocol Reference

Technical reference for `pi-provimux` internals and extension integrations. For installation and everyday use, see
[README.md](../README.md). For full architectural invariants and acceptance gates, see
[docs/design/clean-architecture.md](design/clean-architecture.md).

## Request formats & wire behavior

`pi-provimux` selects a Pi adapter per registered model at startup (fixed for the process lifetime):

- **Claude Messages (`anthropic-messages` → `{root}/v1/messages`):** selected automatically when `claudeMessages` is
  `"auto"` (or `true`), every top-priority account for the model is on the gateway's Claude executor (`provider:
  "claude"`), every entry those accounts name publishes a `request.messages` block on `providers.dev`, and the output
  limit is known (`max_output !== null`; Claude's format always sends `max_tokens`). Pi's switches come from those
  request facts (`extensions/pi-switches.ts`), combined across entries like every other value: a fact the entries state
  differently is unknown, and its feature stays off.
  - **Thinking:** adaptive (`forceAdaptiveThinking`, levels from the effort levels) where `thinking_types.adaptive` is
    true, else budget thinking where `enabled` is, else none. `off` is offered only where `disabled` is true (Pi then
    sends `thinking.type: "disabled"`); elsewhere it is unoffered and Pi sends no thinking field. Without thinking types,
    a model that lists effort levels stays on the Codex format.
  - **Temperature:** sent only where `temperature` is true for API version `2023-06-01`, the version the gateway and
    Pi's SDK send.
  - **Tools and system prompt:** strict tools (`tools_strict`), mid-conversation tool changes (`tools_updates` holds
    `add` and `remove`) and system messages (`system_updates`), and cache marks on tools (`cache_rules.explicit.targets`
    holds `tools`).
  - Sends Pi's session ID in `x-session-affinity` (omitted on compaction summary requests) so Provimux binds the
    conversation without inspecting message content; Provimux strips the header before forwarding upstream.
  - Supports Anthropic 1-hour prompt caching when `PI_CACHE_RETENTION=long`.
  - `/fast` and `/ultrafast` do not apply (standard price is kept).
- **OpenAI Responses (`openai-responses` → `{root}/v1/responses`):** selected automatically when every top-priority
  account for the model is an API key on the gateway's Codex executor (`provider: "codex"`, `kind: "apikey"`) and every
  entry those accounts name publishes a `request.responses` block. Strict tools (`tools_strict`), grammar tools
  (`tools_freeform` holds `lark` and `regex`), added tools (`tools_updates` holds `add`), tool search (`tools_search`)
  and mid-conversation system messages (`system_updates`) follow those facts; the thinking levels are the effort levels
  `providers.dev` lists. The 30-minute explicit cache mode is on where every entry publishes a
  `/prompt_cache_options/ttl` of `30m` for `responses`, else 24-hour retention where every entry publishes a
  `/prompt_cache_retention` of `24h`.
  - Sends the full serialized conversation on each turn (keeping OpenAI's prompt cache stable across idle periods) and
    carries Pi's session ID in `session-id`.
  - `/fast` and `/ultrafast` do not apply.
- **Codex Responses (`provimux-codex-responses` → `{root}/backend-api/codex/responses`):** used for all other chat
  models (ChatGPT logins, routes that mix executors, accounts of another kind, entries that state no request facts for
  the format, or `claudeMessages: false`). A model held here only for want of request facts is named by
  `/provimux-refresh`.
  - Uses a patched copy of Pi's `openai-codex-responses` adapter with WebSocket transport and SSE fallback.
  - **Optional Codex transport env overrides:** `PROVIMUX_TRANSPORT` (default `"auto"`, e.g. `"sse"` or `"websocket"`)
    and `PROVIMUX_WS_IDLE_TTL_MS` (idle socket cache TTL in ms, integer `1..2147483647`, default `1800000` / 30 min).
    A pinned Keeper send (`"guarded_responses"`, below) ignores `PROVIMUX_TRANSPORT`: it always goes over HTTP SSE.
  - **GPT base prompt:** for `gpt-` model IDs, any top-level `instructions` set by a hook moves into the leading
    `developer` input item; if the input does not start with a `developer` message, `You are a helpful assistant.` is
    prepended so GPT prompt caches stay warm.
  - **Cache-preserving effort changes:** when `providers.dev` publishes `effort_updates: true` for `responses`, the
    first turn's effort stays on request-level `reasoning.effort` and later changes ride as `configuration_update` input
    items immediately before the user message they apply to.
  - **Grammar tools:** where the gateway lists the model with `supports_openai_grammar_tools: true`, Pi sends tools
    that carry an OpenAI grammar as `type: "custom"` with their raw text, not as JSON-escaped function arguments. Without
    that field, or with any other value, they go as functions. `apply_patch_tool_type` is not read: a gateway also lists
    `freeform` for models whose tools it translates.
  - **Per-instance socket isolation:** WebSocket caches, SSE fallback sets, debug stats, and `continuation` state are
    partitioned by `pmx:<instanceId>:<sha256(canonicalAgentDir, wsUrl, apiKey, jwtAccountId)>`. Shutdown, compaction,
    and `/provimux-route release` close only that instance's sockets (never another same-process folder's socket, even
    with a copied `sessionId`).
  - **Service-tier pricing:** the patched adapter disables Pi's built-in tier multiplier so `providers.dev` priority /
    ultrafast prices are never double-counted.
- **Codemode classifiers (`openai-decisions`):** gateway models with `supports_decisions: true` register as Pi
  classifiers using Pi's built-in OpenAI `classify` handler pinned to the startup (or `--api-key` rebound) key. The
  handler is read from Pi's all-providers module on the first classification, never at registration: Pi's extension
  loader resolves only five pi-ai entry points, and that is the one that reaches it. No model is read from it.
- **No Pi catalog:** no format choice, switch, thinking level or price comes from Pi's built-in models, a model ID or a
  provider name. The executor kinds (`nativeFormatOf`) say which format an account answers; the readings its entries
  name say how.

## Gateway Protocol 3 (`X-Provimux-Protocol: 3`)

Startup, `/login`, and `/provimux-refresh` run two parallel model-list fetches:

1. `GET {root}/v1/models?client_version=pi` (unnegotiated Codex client descriptor list: `slug`/`id`, `display_name`,
   `visibility`, `supports_decisions`, `supports_openai_grammar_tools`). A model listed with `visibility: "hide"` is not
   registered for chat; one with `supports_decisions: true` still registers as a classifier, whatever its `visibility`.
2. `GET {root}/v1/models` with header `X-Provimux-Protocol: 3`.

| Gateway response | Protocol status | Behavior |
|---|---|---|
| HTTP `200`, `object: "list"`, `gateway_protocol: 3`, valid `data[]` | `{ supported: true, version: 3 }` | Parses `accounts[]` (`provider`, `kind`, `priority`, `host`, `forecast`, `keeper_pin`), preserving `forecast: null` rows so undisclosed routes remain ambiguous, and the top-level `keeper_pin` (below). Enables protocol-3 inference header and receipt stripping. |
| HTTP `406 Not Acceptable` | `{ supported: false, reason: "http_406" }` | Home mode or unsupported revision. Issues one unnegotiated `GET {root}/v1/models` for `owned_by` only, warns once, disables protocol-3 header, pins nothing (`keeperPinFormats: []`). |
| HTTP `200` without `gateway_protocol: 3` | `{ supported: false, reason: "not_protocol_3" }` | Plain CLIProxyAPI or Provimux `< 8.1.15-pmx.2`. Reads `owned_by` only, discards any `accounts`, disables protocol-3 header, pins nothing (`keeperPinFormats: []`). |
| Network error / non-200 | `{ supported: false, reason: "unreachable" }` | Fails closed (`keeperPinFormats: []`); HTTP `401` surfaces via the Codex list request. |

The top-level `keeper_pin` of a protocol-3 list names the formats the gateway pins for Keeper: `"messages"`
(`/v1/provimux/keeper/messages`) and `"responses"` (`/v1/provimux/keeper/responses`). A list without it pins nothing,
and so do `[]` and any value that is not an array of strings. Names this version does not know are ignored. Every other
row of the table pins nothing.

An `accounts[]` row may carry its own `keeper_pin`, read the same way: the formats the gateway pins on that account.
A row without it pins nothing there (`[]`).

Live gateway ingress enforces the installation account marker format `/^[as]\.[a-z2-7]{20}$/` on both
`AccountForecast.account` and `AnsweredAttempt.account`.

### Runtime `--api-key` rebinding

Pi applies CLI `--api-key` after extension factories load and before `session_start`. On the first `session_start` of a
process, `settleSessionStartKey` checks `ctx.modelRegistry.getProviderAuthStatus("provimux")`:

- While pending (before `session_start` settles), `provimux:bridge:v5` exposes `rebindPending: true` (`protocol.reason:
  "rebind_pending"`, `keeperPinFormats: []`, `getAuthHeaders() => null`) so the startup key's `answered[]` history
  never leaks to another caller key.
- If a different runtime key is supplied, `connection.apiKey` switches to it for chat adapters, `oauth.getApiKey()`,
  `openai-decisions` classifiers, and the bridge. Initial forecasts are cleared synchronously, and one bounded
  protocol-3 `GET {root}/v1/models` runs under the runtime key (fetching any newly referenced shards from the gateway's
  readings, with the runtime key, via `ensureProviders`). Offline, `406`, non-protocol-3, or unreachable responses stay
  fail-closed.

### Receipt stripping, fail-closed correlation & 5-gate completion

When protocol 3 is verified, ordinary and built-in warm requests carry `X-Provimux-Protocol: 3` (stripped by Provimux at
ingress; request bodies stay byte-identical). Sideband receipts are intercepted before Pi's SDK parsers see them:

- **SSE (`text/event-stream`):** `event: provimux.answered_attempt` frames are parsed and dropped byte-cleanly; all
  other frames forward untouched.
- **Non-stream JSON (`application/json`):** `provimux_answered_attempt` is extracted and removed from the response body.
- **Codex WebSocket:** `{"type":"provimux.answered_attempt","data":...}` frames are stripped; `provimux_request_id` is
  read and deleted from `response.created`.

Each attempt resets `{ currentRequestId, provisional, provisionalConflicted, terminalSeen, auth }` on retries and
WS→SSE fallbacks. A provisional receipt is discarded unless `currentRequestId` is present and non-empty
(`X-Provimux-Request-Id` on HTTP, `response.created.provimux_request_id` on WS, never replayed on the same socket) and
matches `receipt.request_id`. Conflicting duplicate receipts fail closed for the attempt.

A provisional receipt is committed **at most once** only when all five gates pass:

1. Validated `AnsweredAttempt` matching `currentRequestId` with valid live account marker and no conflict.
2. Matching successful native terminal event on the same attempt (`message_stop`, `response.completed` / `response.done`
   not failed/incomplete/cancelled, or complete parsed JSON body).
3. Request `AbortSignal` is not aborted.
4. Pi adapter `stream.result()` (or non-stream promise) resolves without throwing.
5. Resolved `AssistantMessage.stopReason` is neither `"error"` nor `"aborted"` (nor empty/`"pending"`).

Outcomes:
- **Gates 1–5 pass:** attaches an internal non-global `Symbol` `ConfirmedAttempt` to the message and emits
  `kind: "attributed"`.
- **Gates 2–5 pass, gate 1 fails, `operation === "ordinary"`:** emits `kind: "unattributed_ordinary"` (`reason`:
  `"no_receipt" | "uncorrelated" | "invalid_receipt" | "protocol_unnegotiated"`) so `pi-cache-keeper` clears prior pin
  eligibility without advancing its cache clock.
- **Any of gates 2–5 fails:** drops the provisional receipt and emits nothing.

## `providers.dev` v3 readings & regime settlement

`extensions/readings/` reads the `providers.dev` v3 readings only from the connected Protocol-3 Provimux gateway's
held copy (Provimux `>= 8.1.25-pmx.3`), through two endpoints under `<root>/v1/provimux/readings/v3`:

- `GET .../meta` (`contract_version: 3`, `dataset_version`, `generated_at`, `directory: { providers, pi_routes }`)
- `GET .../readings/{provider}` (per-provider shard; no request names a model)

`pi-provimux` never sends a request to `providers.dev`: the process `ReadingsClient` is built by
`createGatewayReadingsClient` (`extensions/readings/fallback.ts`), whose round router asks only the gateway the last
list read answered with Protocol 3 (`ProcessStart.readingsMirror`), and whose own direct source cannot send. With no
such gateway, a round sends nothing and the held catalog stays. `loadMappedModels` called without the process's client
builds its own the same way, on the gateway it lists from.

- **Requests:** `3,000 ms` to headers, `5,000 ms` in all; no redirect followed; the gateway key (`Authorization:
  Bearer`, omitted when blank) goes only to the gateway's origin. A valid provider the gateway holds none of
  (`404 reading_not_cached`) is left out of the round, and not asked again until the gateway's `/meta` answers `200`, a
  round is forced, or the gateway URL or key changes.
- **Backoff (one record per gateway URL and key):** a failed round leaves the gateway alone, the held catalog kept and
  no request sent, for `15 min` after a stale or conflicting generation (`StaleGenerationError`, one
  `stale_suppressed` notice per window), `503 readings_disabled`, or a `/meta` `404`; for `30 s` after
  `503 readings_unavailable` and any other failure (`401`, `403`, `500`, network, timeout, invalid JSON or schema). A
  caller's abort leaves no backoff. A forced round (`/login` and `/provimux-refresh` pass `forceReadings: true`; Keeper's
  `ensureReadingsProviders({ force: true })`) is never held back.
- **`/login` probes:** a list read that fails (such as a refused key) leaves `readingsMirror` as it was before it began.

Shards are cached atomically (`0600`) for 24 hours in `<agentDir>/tmp/provimux-readings.json` with per-URL ETags
(`If-None-Match` / `304`) and a 16 MiB cap. `providers-dev-readings.json` (direct copies of earlier versions) and legacy
`providers-dev-data.json` are never read, modified, or deleted. If a shard returns a different
`(dataset_version, generated_at)` than `/meta`, the round retries once from `/meta`; if skew or an error persists, the
previous complete snapshot stays untouched (`latest: false`).

- **Multi-account startup mapping (`combineRoute`):**
  - Unknown/undisclosed rows (`forecast: null` or no `answered`/`expected` ref) stay in the candidate list as unknown
    candidates (never dropped).
  - `input_window`, `max_output`, `rely_on_s`, `retention_s`: minimum known across candidates (`null` if any is `null`).
  - `effort_levels`, `input_kinds`: item-by-item intersection in first-candidate order (`input_kinds` projected to
    `text` / `image` only at Pi registration).
  - `price`: whole-card selection — `null` if any candidate's input rate is `null`; otherwise highest `input`, then
    highest `output`, then lowest `ref` by Unicode code point, then unknown `cache_write` first on tied ref.
  - `access`, `effort_updates`, `effort_default`, `service_tiers`: exact agreement across all candidates, else `null`.
  - Unknown limits register as `0` (`maxTokens: 0` also sets `compat.supportsMaxOutputTokens: false`; threshold
    auto-compaction is cancelled when `contextWindow === 0`).
- **Post-completion settlement (`extensions/settle.ts`):** runs at `message_end` from the held catalog using confirmed
  evidence only (`dispatchAt`, `receipt.api`, `receipt.billing_mode`, confirmed `service_tier`, `batch: false`,
  `input_tokens = input + cacheRead + cacheWrite`, `region` left `undefined` unless explicitly observed, and final body
  normalization via `observeCacheBody`). Claude multi-bucket `5m` / `1h` cache writes settle via `settleClaudeWrite`
  over `receipt.block_ttls`, `receipt.write_tokens`, and `usage.cacheWrite`; unsplit mixed or unknown TTLs yield
  `priceUnknown: true` (`0`).
- **Cache writes with no published rate (`writesCostInput`):** where an entry publishes no `cache_write` rate in any of
  its prices, a reported write costs the `input` rate, both in the settled answer and in the model cost Pi registers
  (there only when no entry of the route publishes one). A rate published for some requests only stays unknown for the
  others, and so does a missing rate on `anthropic-messages`. `pi-cache-keeper` prices writes by the same rule.

## Cache refreshes during a long wait

For `anthropic-messages` (and `openai-responses` if the gateway declares `adds`), `model.promptCache` is declared at
startup **only** when every highest-priority account adds the same `cache.retention` (e.g. `1h` on a Claude login). All
other routes declare nothing so Pi does not send speculative refreshes.

`extensions/warm-guard.ts` gates built-in refreshes (`maxTokens: 1, disableContinuation: true`) using confirmed
`ConfirmedAttempt` receipts:

- **Before a refresh:** requires the run's originating answer to have finished cleanly with a named account and entry
  matching the startup list and the timed lifetime.
- **On a Messages route past the 5-minute cache** (or whose 5-minute lifetime providers.dev does not give): also
  requires the model's latest cache write in the session to be a whole 1-hour write that Pi's own usage split
  (`cacheWrite1h`) confirms, with no failed or aborted answer since. A receipt's `write_tokens["1h"]` or
  `block_ttls` alone never counts, so an answer with no split, or a pure read before such a write, stops the refresh.
- **After a refresh:** requires the same account and entry, no error, and at least 90% cache read; otherwise stops
  warming for the run and marks that account against refreshes for the session until a full 1-hour write is confirmed.
- **Inspecting session logs:** from a checkout of this repo, run:
  ```bash
  python3 scripts/warm-records.py --provider provimux --since 2026-12-03
  ```

## Extension bridge (`provimux:bridge:v5`)

Other extensions (such as `pi-cache-keeper` and external router-model extensions) connect over the single versioned
`pi.events` channel `"provimux:bridge:v5"` (zero `globalThis` bridge registry). Every `discover` and `ready` message
includes canonicalized `agentDir` and optional `instanceScope`; `pi-provimux` replies only when both match, so shared
`EventBus` hosts stay isolated.

- **Order-independent handshake:** `pi-provimux` emits `{ kind: "ready", version: 5, agentDir, instanceScope, bridge }`
  during factory registration before cold HTTP finishes, and replies synchronously to `{ kind: "discover", version: 5,
  agentDir, instanceScope, reply }`.
- **Key `ProvimuxBridgeV5` members:**
  - `getReadingsCatalog()` / `ensureReadingsProviders(providers, { force, signal, shouldCommit })` — shared-first, in-flight coalesced shard
    loading per `(canonicalAgentDir, generation)` from the gateway's readings alone (at most 1 `/meta` and 1
    `/readings/{provider}` per generation across paired extensions). A provider the gateway holds no shard of, such as a
    direct Pi provider's, stays absent from this catalog; without a Protocol-3 gateway, nothing is read.
  - `getCapabilities()` — `{ protocol, rebindPending, keeperPinFormats, keeperOutcomesSupported, sessionRouteSupported,
    keeperMessagesUrl, keeperResponsesUrl, keeperFetchSupportedApis, endpoints, getAuthHeaders() }`. `keeperPinFormats`
    alone says what the gateway pins (`"messages"`, `"responses"`): empty when it pins none, without protocol 3, while
    `rebindPending`, and once disposed. The keeper URLs are the guarded endpoints on the connected gateway, given whether
    or not it pins that format. `keeperFetchSupportedApis` names the registered APIs whose `"guarded_responses"` sends
    go through Keeper's fetch, once, over HTTP with a plain UTF-8 JSON body: `["provimux-codex-responses"]` under
    protocol 3 once the Codex stream has loaded with its uncompressed-send patch in place, else empty (also while
    `rebindPending` and once disposed).
  - `getModelRoute(modelId)` / `getAllModelRoutes()` — frozen `ModelRouteView` snapshots (`undefined` / empty while
    `rebindPending` or when protocol 3 is not active). Each account carries `keeperPin`, what the gateway pins on it
    (`[]` when its row names nothing).
  - `registerKeeperFetch(fetchFn, mode, onOutcome?)` — instance-scoped `WeakMap` marking Keeper's inner fetch:
    - `"guarded_messages"` (and any URL ending in `/v1/provimux/keeper/messages` or carrying `X-Provimux-Keeper-Pin`):
      bypasses `createProtocol3Fetch`, `AttemptTracker`, settlement, footer, and `onConfirmedTurnOutcome` so Keeper owns
      the single physical POST, local `412` refusal inspection, and native `message_stop` `provimux_account` check.
    - `"guarded_responses"`: a pinned Responses summary. Tracked, not bypassed: it carries `X-Provimux-Protocol: 3`,
      its `provimux_answered_attempt` receipt is stripped and reported to the fetch's `onOutcome` as a `keeper_paid`
      outcome (never to `onConfirmedTurnOutcome`), and Pi sends it once (`maxRetries: 0`): a `412` refusal or any
      other failure reaches Keeper's fetch and Pi as the gateway sent it, with no outcome. Register it only when
      `keeperPinFormats` includes `"responses"` (on the Codex format, also `keeperFetchSupportedApis` includes
      `"provimux-codex-responses"`). On `provimux-codex-responses` it always goes over HTTP SSE to
      `{root}/backend-api/codex/responses` through that fetch, its JSON body uncompressed (no `Content-Encoding: zstd`),
      whatever `PROVIMUX_TRANSPORT` says, with the `x-client-request-id`, `session-id` and `prompt_cache_key` of the
      session's ordinary turns (Pi sends all three only for a call with a `sessionId` and a `cacheRetention` other than
      `"none"`). Keeper's `onPayload` sees the request as Pi built it, before the Codex reshaping
      (configuration updates, efforts, the GPT base prompt); the fetch gets the reshaped body as sent. An ordinary
      turn's hook and its wire body stand in the same relation, so compare hook with hook and body with body.
    - `"unpinned_responses"`: strips sideband receipts without emitting `"ordinary"` or `"builtin_warm"` turn outcomes.
      A request to a guarded endpoint or carrying `X-Provimux-Keeper-Pin` passes untracked.
  - `onStartupUpdate(listener)` — fires when startup discovery, late reads, or `--api-key` rebinding settles. A late
    read in a window registered from a saved list with routes hands a model its live accounts (with their `keeperPin`)
    and owner only where it maps that model to the same `route` rows and request format as saved (`sameRoute`); a
    model it changed or dropped keeps no accounts until the next start, and a read for a key since rebound hands over
    nothing.
  - `onConfirmedTurnOutcome(listener)` — fires once per completed turn strictly after the 5-gate completion rule passes.
  - `warmGuard` — `{ isAccountMarkedAgainst(account), getDeclaredLifetimes(modelId) }`.
- **Disposal:** `session_shutdown` unsubscribes listeners, stops emitting, and returns empty/disposed capability views.

## Files on disk & runtime state

All configuration and cache files created by `pi-provimux` live under `<agentDir>` (default `~/.pi/agent`) and are
written atomically with mode `0600` (parent dir `0700`); existing files are tightened to `0600` on startup (the patched
Codex loader module generated by `extensions/codex-loader.ts` lives in the OS temp folder under `<tmpdir>/pi-provimux/`
rather than `<agentDir>`):

| File | Purpose |
|---|---|
| `provimux.json` | Saved `baseUrl`, `apiKey`, `apiKeyFor`, and user preferences (`fast`, `pause`, `tps`, `answered`, `claudeMessages`). |
| `provimux-models.json` | Cached mapped models, tier costs, derived endpoint URLs, `fetchedAt`, one-way `keyId` SHA-256 prefix (never stores raw API keys), and `values` / `formats` markers. Live reads replace the saved list (`replaceCache: true`); `mergeModelsWithExistingCache` supports up to 7-day stale retention when `replaceCache` is false. |
| `tmp/provimux-readings.json` | Single-generation snapshot of the gateway's `providers.dev` readings (`format: 2`, `checked_at`, ETags, `meta`, and per-provider shards). |

`pi-provimux` never reads or writes `auth.json` directly (Pi writes the OAuth credential returned by `/login`). In-process
shared state uses a single global symbol: `Symbol.for("pi-provimux.runtime.v5")` in `extensions/runtime.ts`.

## Upstream tracking

Release versioning (`<upstream major × 100 + minor>.<patch>.<fork release>`), manual upstream tracking, and npm
publishing are documented in [docs/FOLLOWING.md](FOLLOWING.md).
