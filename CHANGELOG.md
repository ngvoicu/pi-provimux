# Changelog

To update an installed pi-provimux to any version below: `pi update --extension npm:pi-provimux` (or
`pi update --extension git:github.com/ngvoicu/pi-provimux` for a Git install), then restart each Pi that is open (quit
it and start it again; `/reload` is not enough). A bare `pi update` updates Pi itself, not this extension.

## 105.3.2

**Answers that write a cache with no published write price now have a cost.** Some entries, such as
`openrouter/openai/gpt-chat-latest`, publish an input and a cache-read price but no cache-write price. An answer that
reported cache writes on one of them was shown with an unknown price and counted as $0.

- Those writes now cost the entry's input price, in the settled answer and in the model cost Pi shows.
  `pi-cache-keeper` already counts them this way.
- A published cache-write price is used as before. An entry that publishes one only for some requests keeps an unknown
  price for the others, and so does an entry with no input price.

**Update** with `pi update --extension npm:pi-provimux`, then restart Pi.

## 105.3.1

**Models on a ChatGPT login now take grammar tools as raw text.** Pi sends a tool that carries an OpenAI grammar, such
as `codemode`, as a custom tool with its raw text only where the model is marked for it. API-key models on OpenAI
Responses already were; models on the Codex format never were, so Pi sent that text as JSON-escaped function arguments.

- pi-provimux marks a Codex-format model where the gateway's list says `supports_openai_grammar_tools: true`. The
  gateway says so only where every account that may answer is on its Codex executor. Other Codex-format models keep
  function tools.
- `apply_patch_tool_type: "freeform"` marks nothing: the gateway also sends it for models whose tools it translates.
- It needs a gateway that sends the field: Provimux `>= 8.1.33-pmx.1` or CLIProxyAPI `>= 8.1.26`. With an older one
  nothing changes.
- The mark comes with the gateway's model list at start. If that list takes more than three seconds, Pi starts with the
  list saved before and the mark applies from the next start.

This follows upstream pi-cliproxyapi-provider 1.5.2 and 1.5.3. Its per-session Codex WebSocket cleanup was already
covered: each loaded extension closes only its own sockets.

**Update** with `pi update --extension npm:pi-provimux`, then restart Pi.

## 105.1.8

**Update both extensions together.** Install `pi-cache-keeper` **`0.15.0`** alongside `pi-provimux 105.1.8`.
Keeper `0.14.0` cannot attach to bridge v5 and loses `keeper-pin`. If you stay on `0.14.0`, set
`cacheRetention: "short"` until you update Keeper. Guarded refreshes and summaries require Provimux
`>= 8.1.25-pmx.4`. We recommend `8.1.33-pmx.1`, which also discovers Google AI Ultra models from V3 readings.

- Older gateway readings that predate request facts now get a conditional check before native routing. If the gateway
  still serves an older copy, the next automatic check waits 15 minutes. Retry deadlines are saved atomically across
  restarts. An incomplete upgrade keeps the previous offline catalog intact, including providers another session added.
- Concurrent sessions share the startup API key lookup. Routes stay hidden until the key settles, preventing Keeper
  from pinning an account from the previous key. A late lookup cannot bind a session after shutdown.
- OpenAI API keys with `websockets: true` that name no entry stay on `provimux-codex-responses`.

**Provimux bridge v5.** The bridge channel is now `provimux:bridge:v5` (`PROVIMUX_BRIDGE_VERSION` 5, `ProvimuxBridgeV5`)
with no v3 or v4 fallback. The runtime symbol is `Symbol.for("pi-provimux.runtime.v5")`. The unused
`WarmGuardView.setKeeperActive` method has been removed. `getCapabilities()` always returns arrays for
`keeperPinFormats` and `keeperFetchSupportedApis`. Each route account's `keeperPin` is also an array.

**Readings come from your Provimux gateway alone.** pi-provimux reads the gateway's copy of providers.dev V3 metadata
and prices through `/v1/provimux/readings/v3/meta` and `/v1/provimux/readings/v3/readings/{provider}`. It never contacts
providers.dev directly, even on failure. This applies at startup, on `/login`, `/provimux-refresh` and an `--api-key`
change, and to Keeper reads through the bridge. Providers absent from the gateway remain unknown through the bridge.

Gateway readings require Provimux `>= 8.1.25-pmx.3`. With older versions, plain CLIProxyAPI or no gateway, values
that are unavailable locally stay unknown (`0`). The first online start reads the gateway's copy into
`<agentDir>/tmp/provimux-readings.json` and leaves the previous `providers-dev-readings.json` untouched.

Automatic retries wait 15 minutes for disabled readings, a missing metadata endpoint, a stale or conflicting
generation, or an incomplete replacement. Other failures wait 30 seconds. Both `/login` and `/provimux-refresh`
request readings immediately, even during a cooldown. A failed login leaves the previous readings source in place.

**Native formats follow the request facts published by providers.dev.** pi-provimux no longer reads Pi's built-in model
catalog to select Claude Messages or OpenAI Responses, or to set thinking, temperature, tools and caching. New models
such as `gpt-6.3-astra` and the `-healthcare` models can use native formats without an extension release. The model
name and vendor prefix have no bearing on routing.

- Every top-priority account must use the same supported executor, and all named entries must agree on request facts.
  Routes mixing Claude and an OpenAI-compatible executor stay on Codex Responses. OpenAI API keys naming several
  models with matching facts can use `openai-responses`. Run `/provimux-refresh` to see which models lack the facts
  needed to switch formats.
- Claude models offer `off` only when they accept `thinking.type: "disabled"`. Models that require a thinking budget
  get one. The extension no longer copies `allowedFallbackModels` from Pi, so `claude-fable-5` and `claude-fable-5-2`
  no longer send Anthropic's server-side `fallbacks` list or its beta header.
- With `PI_CACHE_RETENTION=long`, every named entry must publish the requested tier (`1h` on Claude Messages,
  `30m` or otherwise `24h` on OpenAI Responses). Entries with no published tier receive no retention request.

Decisions classifiers still use Pi's OpenAI handler, loaded on first classification. The next online start refreshes
model lists saved by earlier versions to pick up the new `formats` marker.

**Keeper can pin an OpenAI Responses summary.** Where a protocol-3 gateway lists `keeper_pin: ["messages",
"responses"]` on its model list, the bridge says so: `getCapabilities()` gains `keeperPinFormats` and
`keeperResponsesUrl` (`<root>/v1/provimux/keeper/responses`), and `registerKeeperFetch` accepts `"guarded_responses"`.
Such a summary is tracked like an unpinned one: it carries `X-Provimux-Protocol: 3`, and its receipt goes to Keeper
alone as a `keeper_paid` outcome. Unlike an unpinned one, it is sent once, whatever retries the caller asked for, so a
`412` refusal or a failure reaches Keeper as the gateway sent it. Ordinary `/v1/responses` turns send the same bytes
as before.

**`keeperPinFormats` replaces `keeperPinSupported`.** The array is empty without protocol 3, during key rebinding
and after disposal. If the model list omits `keeper_pin` or supplies anything other than an array of strings, Keeper
cannot pin any format, including Claude Messages.

**A left-over v2 readings copy stays.** `<agentDir>/tmp/providers-dev-readings-v2.json`, written by versions before
105.1.7, is no longer removed at the first read. Nothing reads it; it can be deleted by hand.

**A pinned Keeper send works on the Codex format too.** A `"guarded_responses"` fetch on `provimux-codex-responses`
now always goes over HTTP SSE through Keeper's fetch, once, with its JSON body uncompressed, even where
`PROVIMUX_TRANSPORT=websocket` is set; before, it could leave over a WebSocket, which never calls that fetch, or as a
zstd-compressed body Keeper cannot read. It carries the same session identity as the ordinary turns around it, and the
next ordinary turn stays on its WebSocket. Only such a fetch makes a send pinned: a caller cannot ask for it another
way. The bridge says so: `getCapabilities()` gains `keeperFetchSupportedApis`, `["provimux-codex-responses"]` under
protocol 3 where the installed Pi's Codex module could be made to send a pinned body uncompressed, else `[]` (also
while rebinding and once disposed), and each account of a model route gains `keeperPin`, the formats the gateway pins
on that account (its row's `keeper_pin`; `[]` when the row names none). Every other Codex send is unchanged: a
WebSocket where one is chosen, a zstd-compressed body over SSE.

**A model list that comes after the start's wait now brings the accounts back.** When Pi starts from the saved list
because the gateway's list takes more than three seconds, the list that comes later used to confirm protocol 3 but
leave every model without accounts until Pi restarted: Keeper could not pin or name an entry, so keep-warm, its
summaries and cached compaction stayed off and a saved `long` retention ran on 30 minutes. Now each model the late list
maps to the same accounts on the same request format as the saved list takes its live accounts, their `keeperPin`
included, and its owner, and Keeper is told. A model whose accounts or format changed, or that is gone, still shows no
accounts until a restart; a late list for a key that an `--api-key` rebind replaced, or one that does not confirm
protocol 3, hands over nothing.

## 105.1.7

**`providers.dev` API v3 only.** Readings come from `https://providers.dev/api/v3` (`/meta` and
`/readings/{provider}`, contract version 3) and, when providers.dev cannot be reached, from the gateway's mirror at
`<baseUrl>/v1/provimux/readings/v3`. No older version is read. The readings are kept in
`<agentDir>/tmp/providers-dev-readings.json` (format 2); a left-over `providers-dev-readings-v2.json` is removed at the
first read, and a model list saved from v2 readings is not reused (`VALUES_SOURCE` is now
`providers.dev readings v3, 1`). The shared `extensions/readings/` files mirror `pi-cache-keeper`'s byte for byte (new
sums in `test/readings-shared.sha256`), and `test/fixtures/examples.json` is the v3 contract's pinned set.

**Provimux bridge v4.** The bridge channel is `provimux:bridge:v4` (`PROVIMUX_BRIDGE_VERSION` 4) and the runtime symbol
`pi-provimux.runtime.v4`: it pairs only with a `pi-cache-keeper` on the same version.

**Pi warms a Messages route past 5 minutes only after a confirmed 1-hour write.** On `anthropic-messages`, where the
lifetime Pi warms on outlasts the 5-minute cache, the warm guard stops Pi's refresh unless the model's latest cache
write in the session was a whole 1-hour write that Pi's own usage split (`cacheWrite1h`) confirms, with no failed or
aborted answer since. A receipt's `write_tokens["1h"]` or `block_ttls` alone no longer counts, so an answer with no
split, or a pure read before such a write, stops the refresh. 5-minute routes, confirmed 1-hour writes and other APIs
behave as before.

**A refused Codex-protocol request names who refused it.** Through the gateway, Pi words every WebSocket error frame as
`Codex error: …` and every HTTP 429 as `You have hit your ChatGPT usage limit.`, whichever provider refused. Those two
messages now carry the provider and cause the gateway sent, as `Upstream RESOURCE_EXHAUSTED: …` or
`antigravity model_cooldown: … (resets in 30s)`; a real ChatGPT limit keeps Pi's words, and Pi retries, compacts or
stops as it did before.

**Update** with `pi update --extension npm:pi-provimux` (and `pi update --extension npm:pi-cache-keeper` to a version on
bridge v4 if installed), then restart Pi.

## 105.1.6

Maintenance release registering gateway models under their agreed `providers.dev` display names and mirroring shared `readings/` profile-evidence support. Backward-compatible with Provimux `>= 8.1.15-pmx.2` and `pi-cache-keeper >= 0.13.0`.

- **Official `providers.dev` model names for virtual and regular models (`resolvedModelName`):** registers each gateway model under the agreed `providers.dev` `reading.name` when every entry of its highest-priority accounts agrees on one model name (keeping the gateway model `id` and serving-account suffix, e.g. `sol` → `GPT-6.2 Sol · OpenAI sub`). On Pi versions that emit a `<model>` system-prompt section, virtual aliases now identify themselves by the actual underlying model rather than only the short alias; mixed-model primary routes, unmapped/unknown entries, and decisions models keep the server's name. Lower-priority fallbacks never alter the primary name.
- **Mirrored shared `readings/` evidence support (`31fc701`):** mirrors the shared `readings/profile-evidence.ts` and tolerant `hit_rate_inside` / `rely_on_checks` readers byte-for-byte with `pi-cache-keeper` (keeping `reading-schema.ts` and `examples.json` untouched).

**Update** with `pi update --extension npm:pi-provimux`, then restart Pi.

## 105.1.5

Release adding zero-config automatic Provimux v2 readings fallback (requires Provimux `>= 8.1.20-pmx.2` for the mirror endpoint; stays backward-compatible with older Provimux gateways `>= 8.1.15-pmx.2`, plain CLIProxyAPI, and `pi-cache-keeper >= 0.13.0`), aligning dev dependencies on Pi `1.9.0`, and reorganizing fork modules into focused single-responsibility files.

- **Automatic Provimux `providers.dev` v2 readings fallback:** keeps `https://providers.dev/api/v2` primary with zero new `provimux.json` keys or environment variables. When a Protocol-3 Provimux gateway has answered and direct access is unreachable, replays the whole round atomically against `GET <baseUrl>/v1/provimux/readings/v2/{meta,readings/:provider}` (preserving gateway base paths, refusing redirects, sending credentials only to the asserted gateway origin, detaching caller aborts via `raceAbort`, with `1,500 ms` TTFB / `15,000 ms` body quick direct, `3,000 ms` TTFB / `5,000 ms` total mirror, `30,000 ms` patient direct without a usable mirror, `15 min` direct cooldown, and per-`(baseUrl, apiKey)` suppression: permanent + cooldown clear on `/meta` `404` with `30,000 ms` direct on the next round, `15 min` on `503 readings_disabled` or stale/conflicting generation, `30 s` on `503 readings_unavailable` or transient mirror error). Hardens `readings/` with unsolicited HTTP `304` rejection (including empty validators), absent-shard invalidation epoch tracking, monotonic anti-downgrade commit and `latest` tracking across skew retries, and early exit on already-aborted `ensureProviders` calls. Emits at most one discreet warning per Pi session (via per-session notice bindings on `ProcessStart`, queued across startup, headless fallback to stderr) plus one stale-mirror warning per `15 min` window, and shares fallback transparently with a paired `pi-cache-keeper` over `provimux:bridge:v3`.
- **Documentation:** documents automatic fallback behavior, Home-mode readings bypass, `/provimux-refresh` vs `/cache-keeper-refresh`, and standalone proxy settings (`httpProxy`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`) in `README.md`, and notes `visibility: "hide"` registration behavior in `docs/reference.md`.
- **Pi `1.9.0` alignment & modular refactor:** locks `@earendil-works/*` dev dependencies to Pi `1.9.0` (`peerDependencies` kept `>= 1.8.0`); splits and de-golfs `extensions/readings/` into 12 shared single-responsibility modules (mirrored byte-for-byte with `pi-cache-keeper` and verified by `test/readings-shared.sha256`) plus `identity.ts` and `fallback.ts`; splits fork-owned `protocol3-transport.ts`, `bridge.ts`, `oauth.ts`, `model-formats.ts`, `runtime.ts`, and `codex-loader.ts` with zero runtime import cycles and minimal upstream-lineage wiring (`extensions/index.ts` only); and folds `test/audit-fixes-p3.test.ts` into domain suites.

**Update** with `pi update --extension npm:pi-provimux`, then restart Pi.

## 105.1.4

Maintenance release extending GPT Responses developer-prompt placement to GPT-routed virtual models and adding provider-scoped billing region resolution for `anthropic` and `openai` entries. Backward-compatible with Provimux `>= 8.1.15-pmx.2` and `pi-cache-keeper >= 0.13.0`.

- **GPT developer-prompt placement for GPT-routed aliases:** extends `moveGptInstructionsToInput(body, forceGpt = false)` with `isGptPrimaryRoute()` so renamed virtual models whose highest-priority route accounts (`forecastAccounts(route)`) are non-empty and all resolve to `gpt-*` upstream models (e.g. `sol`, `zeus`) place the base prompt as the leading developer input item when `payload.model` still matches `model.id`, keeping mixed primary tiers, unknown entries, and non-GPT routes unchanged.
- **Provider-scoped billing `region` resolution:** adds `resolveBillingRegion()` (reused by `pricesAt()`, `settleConfirmedAttempt()`, and bridge `buildSentFacts()`) so `anthropic` and `openai` entries default to `"global"` matching Provimux's first-party hosts, with explicit `region` taking precedence (trimmed lowercase; `null`, blank, or non-string fails closed to `undefined`) and `sentBody.inference_geo` applied strictly when the non-empty set of `when.region`-guarded providers is `{"anthropic"}` (absent, `undefined`, or `null` defers; empty or invalid values fail closed). `google-vertex` and other cloud-regional (or mixed) providers remain fail-closed when `region` is omitted.

**Update** with `pi update --extension npm:pi-provimux`, then restart Pi.

## 105.1.3

Maintenance release tightening virtual-model registration and cost settlement, isolating background `keeper_paid` outcomes on `provimux:bridge:v3`, finalizing `max_output_tokens` incomplete Responses turns, and hardening cache, multi-instance, and runtime hygiene. Backward-compatible with Provimux `>= 8.1.15-pmx.2` and `pi-cache-keeper >= 0.13.0`.

- **Primary-tier virtual-model registration:** scopes route evaluation, wire format selection, pricing, declared cache lifetimes, and cached repricing (`repriceAt()`) to the highest-priority account tier (`forecastAccounts(accounts)`), while keeping shard prefetch refs, fallback source labels, and stored route metadata (`kept.route`) on the full protocol-3 account list.
- **Unqualified alias upstream format resolution:** adds `uniqueExpectedModel()` so unqualified renamed virtual models resolve built-in `anthropic-messages` / `openai-responses` entries when every primary-tier account agrees on a single upstream model within allowed providers—preserving exact matches first and failing closed on vendor prefixes, mixed models, disallowed providers, or unknown entries.
- **Fail-closed `entry: null` settlement:** settles confirmed protocol-3 receipts carrying `entry: null` to `UNKNOWN_COST` (`priceUnknown: true`) instead of keeping the primary route's registered cost estimate, and zeroes total cost whenever `priceUnknown` is set.
- **Per-fetch `keeper_paid` outcomes & bridge compatibility:** keeps 1-argument `onConfirmedTurnOutcome` listeners restricted strictly to `ordinary` and `builtin_warm` operations (preventing `pi-cache-keeper` `0.13.0` from treating background `keeper_paid` sends as ordinary turns). Extends `registerKeeperFetch(fetchFn, mode, onOutcome?)` with an optional single-shot, exception-safe per-fetch callback returning frozen attributed and unattributed (`no_receipt`, `invalid_receipt`, `uncorrelated`, `protocol_unnegotiated`) outcomes, and exposes `keeperOutcomesSupported` on `GatewayCapabilities`.
- **Responses `max_output_tokens` incomplete finalization:** finalizes protocol-3 outcomes for `response.incomplete` (and `response.completed` / `response.done` with status `"incomplete"`) when there is no error and `incomplete_details.reason === "max_output_tokens"` across both `keeper_paid` and ordinary turns—preserving request IDs, provisional receipts, and WebSocket `wsResId` validation, skipping early WebSocket attempt reset only for that case, and exposing optional `stopReason` on `KeeperTurnBase`. All other incomplete payloads continue to reset attempt state.
- **Warm guard handoff scoping:** removes the blanket `keeperActive` short-circuit in `CacheLifetimes.decide()` so Pi's built-in cache warmer can run on idle periods not owned by `pi-cache-keeper`, while keeping `setKeeperActive` on `provimux:bridge:v3` for backward compatibility.
- **Codex module cache hardening:** defaults the patched Codex module cache to `<agentDir>/tmp/codex-cache` (or a UID-scoped temp directory) with `0700` non-symlink directory validation, atomic `0600` temp-file rename, and SHA-256 verification.
- **Multi-instance isolation & provider re-wrapping:** partitions `processStart` / `startRecord` by canonical `(agentDir, instanceScope)` and re-wraps native API providers when provider object identity changes after `resetApiProviders`.
- **Pi 1.8 `pi-virtual` support:** handles `pi-virtual` models in the unknown-context-window guard, proactive compaction physical lookup, and answered footer.
- **`ReadingsClient` & runtime hygiene:** flushes uncommitted disk cache entries within TTL, preserves `catalog.latest` on caller abort, fixes the dead `allNullCard` check, adds `AbortSignal` support to `waitForPauseToEnd`, and makes SSE receipt stripping `O(N)` across multi-chunk frames.
- **Strip-only TypeScript compatibility:** removes constructor parameter properties and enables `erasableSyntaxOnly` in `tsconfig.json` for native Node type stripping.

**Update** with `pi update --extension npm:pi-provimux`, then restart Pi.

## 105.1.2

**Breaking: requires Provimux `>= 8.1.15-pmx.2` for full metadata and routing, and `pi-cache-keeper >= 0.13.0` when
installed alongside it (the legacy `model-upstreams:*` bus is replaced by `provimux:bridge:v3`).** `pi-provimux` now
negotiates gateway protocol 3 (`X-Provimux-Protocol: 3`) on `GET /v1/models` and drops legacy `"contract": 2` responses
as well as `?include=accounts` and `?include=entries` query parameters. Plain CLIProxyAPI, older Provimux releases,
and HTTP `406` responses (Home mode or unsupported revision) degrade cleanly to unnegotiated model listing with unknown
limits and prices registered as `0` and `keeperPinSupported: false`.

- **`providers.dev` `/api/v2/readings/{provider}` client:** replaces legacy `/api/v1/` fetches with `GET /api/v2/meta`
  and per-provider `GET /api/v2/readings/{provider}` shards, cached atomically (`0600`) for 24 hours in
  `<agentDir>/tmp/providers-dev-readings-v2.json` with ETag/`304` validation and a single skew retry (legacy
  `providers-dev-data.json` is never read or modified). Evaluates ordered `when` rules for conditional pricing and
  cache regimes, combines multi-account routes conservatively (preserving `forecast: null` rows), and settles confirmed
  answers at `message_end` from actual `receipt.api`, `receipt.billing_mode`, observed cache controls, and Claude
  multi-bucket (`5m` / `1h`) cache write splits.
- **5-gate completion & fail-closed receipt correlation:** strips sideband `provimux.answered_attempt` /
  `provimux_answered_attempt` receipts and WebSocket `provimux_request_id` markers before Pi's SDK parsers see them.
  Discards receipts when `X-Provimux-Request-Id` (or WebSocket `response.created.provimux_request_id`, non-replayed per
  socket) is missing or mismatched, on conflicting duplicates, retries, WS-to-SSE fallbacks, aborts, SDK errors, or
  error/aborted `stopReason`s; commits attributed or unattributed ordinary outcomes only after all five completion gates
  pass.
- **Runtime `--api-key` rebinding:** captures Pi's `--api-key` override on the first `session_start`, synchronously
  clears the startup key's forecasts, and rebinds protocol-3 routes once under the active caller key (staying
  fail-closed on `406`, non-protocol-3, unreachable, or offline starts).
- **Per-instance Codex WebSocket partitioning:** partitions patched Codex WebSocket session caches, SSE fallback sets,
  debug stats, and continuations by authenticated instance key (`pmx:<instanceId>:<sha256(...)>`), so shutdown,
  compaction, and `/provimux-route release` close only that instance's sockets—even across concurrent folders sharing a
  copied `sessionId`.
- **Typed `provimux:bridge:v3` replacing `model-upstreams:*`:** single versioned `pi.events` handshake scoped by
  canonical `(agentDir, instanceScope)`, exposing `rebindPending` gating before `session_start` settles, shared-first
  cold shard coalescing with `pi-cache-keeper` (`getReadingsCatalog` / `ensureReadingsProviders` for gateway and direct
  Pi providers), post-completion `onConfirmedTurnOutcome` (`attributed` / `unattributed_ordinary`), and
  `registerKeeperFetch` bypass so guarded `/v1/provimux/keeper/messages` sends never receive `X-Provimux-Protocol: 3` or
  emit ordinary publications.
- **Multi-folder SDK isolation:** exports `createProvimuxExtension({ agentDir, instanceScope })` alongside
  `export default` from `./extensions/index.ts` so same-process Pi `>= 1.8.0` SDK hosts can isolate multiple agent
  folders without relying on process-level `getAgentDir()`.
- **Runtime consolidation & modularization:** consolidates 11 global `Symbol.for` keys into a single
  `Symbol.for("pi-provimux.runtime.v3")` registry with zero unscoped module-level mutable singletons, and splits the
  extension into 35 focused modules under `extensions/` (`extensions/index.ts` 289 LOC; every module `<= 450 LOC`).
- **Virtual-models terminology & condensed docs:** adopts `virtual models` / `provider models` and
  `models.only-virtual-models` (renamed in Provimux `8.1.15-pmx.2`), condenses `README.md`, moves protocol/maintainer
  details to `docs/reference.md`, updates `docs/logins.md` for `provimux:bridge:v3`, and adds `test/terms.test.ts`.

**Update** with `pi update --extension npm:pi-provimux` (and `pi update --extension npm:pi-cache-keeper` to `>= 0.13.0` if installed), then restart Pi.

## 105.1.1

Pi now registers gateway models marked `supports_decisions: true` as Codemode classifiers under `provimux`.
These models use Pi's `openai-decisions` handler and keep their classifier capability in the saved model list.
Fast and Ultra Fast tiers apply to chat models. Decisions requests use the gateway key selected at startup.
This follows upstream pi-cliproxyapi-provider 1.5.1 ([#60](https://github.com/router-for-me/pi-cliproxyapi-provider/pull/60)).

**Update** with `pi update npm:pi-provimux`, then restart Pi.

## 105.0.19

**Provimux models always register under `provimux` (shown as `Provimux`).** If you set a custom provider name or
ID, Pi ignores that setting and warns at startup in both the CLI and the interactive UI. The warning leaves
`auth.json` alone. Run `/login Provimux` if your gateway login is saved under the old name. You can remove the
old entry from `auth.json` yourself if needed.

**Update** with `pi update npm:pi-provimux`, then restart Pi.

## 105.0.18

**The model list loads at startup.** Pi keeps the models it registered at startup, their values, and the gateway
address and key for the life of the process. `/new`, `/resume`, `/fork`, and `/reload` reuse that registration.

- If a matching saved list exists and the gateway takes more than three seconds or fails, Pi starts with the saved
  list. A late answer saves the latest list for the next start and can fill in missing account or provider data in
  the current process.
- `/provimux-refresh` reports changes and saves the list for the next start. `/login` can register models immediately
  when the running Pi has no Provimux models yet. `/fast` and `/ultrafast` still switch the request tier immediately.

**Update** with `pi update npm:pi-provimux`, then restart Pi.

## 105.0.17

**Changing the thinking level on a Codex model keeps the cache, on Pi 1.7.0 and later.** On Pi 1.7.0 and later,
changing the thinking level mid-conversation on a Codex model through Provimux changed the conversation's base level,
so the cached prefix was lost. It no longer does: the base level stays the one the conversation started with, the
change is sent as a change, and the cache is kept. On Pi 1.6.0 nothing changes.

**Update** with `pi update --extension npm:pi-provimux`, then `/reload`.

## 105.0.16

**The default effort is the one providers.dev publishes.** pi-provimux read a model's default effort, and whether its
effort may change mid-conversation, from the providers.dev entry's full record, whose default is models.dev's. On
fourteen coding-plan models (MiniMax, Volcengine, Z.AI, Zhipu) that is `max`, which no plan states, and it was
registered as the model's default. Both now come from what providers.dev publishes for the entry (the summary's
`effort`, API 1.28.0), for the format the model is sent in: a default only where someone states it, on a plan only
that plan's own page. Where it states none, none is registered, and the request carries the level you pick, as Pi
builds it. Where several accounts serve a model, each is the one their entries all state, unknown where two differ or
one states none. A providers.dev copy from before 1.28.0 has no `effort`: both are unknown until the next read.

- **Coding-plan models with no published default:** `max` is no longer registered. A request used the registered
  default only where the effort may change mid-conversation and the first change names no effort; those fourteen
  publish no such switch, so their requests are the same as before.
- **OpenAI key models with a published `medium`, Claude logins:** as before, requests included.
- **The saved model list** is shared with 105.0.15 both ways, as before. The default effort and the switch a list
  saved by 105.0.15 holds are not taken from it: they are worked out again from providers.dev's answers held whenever
  a saved list is used, offline too.

**No effort notice at start.** "providers.dev publishes no mid-conversation effort switch or no default effort for …"
no longer appears at start: Pi behaves there as it always did, so nothing is wrong. `/provimux-refresh` lists those
models after its reload, one line per model, with what is unknown and what Pi does instead.

**Whether your server stated `adds`, for pi-cache-keeper.** Each account of `model-upstreams` now carries
`addsStated`: `true` only where the server's row states `adds` in a form read whole (`null`, or an object whose every
value is a string, `{}` included), `false` where it states none (Provimux before 8.1.8-pmx.4) or one with anything not
read (`{"cache.retention": 42}`, an array value). `adds` is given as before (`{}` where none was stated), for a reader
that does not read `addsStated`; a reader that does can tell "adds nothing" from "did not say".

**Update** with `pi update --extension npm:pi-provimux`, then `/reload`.

## 105.0.15

**Images and thinking levels on a model your server serves through several accounts.** A model behind a login with a
key as its fallback (a ChatGPT login and an OpenAI key; Claude logins and Anthropic keys) got its kinds of input and
its thinking levels only where every account's providers.dev entry stated the very same list. A Claude login's entry
states text and image, an Anthropic key's text, image and PDF: the lists differed, so the model was registered as text
only, and an image you attached was not sent. Now each is read item by item, as providers.dev's guide now says
(API 1.27.2): a kind of input is registered when every entry states it, and a thinking level is offered when every
entry lists it. PDF, which Pi has no place for, no longer counts. Nothing is offered that one of the accounts would
refuse, whichever of them the server ends up using.

- **Every Claude model with a login and a key, GPT-6.2 Sol and Astra, GPT-6.1 Terra:** an attached image is sent.
- **GPT-6.1 Terra with a ChatGPT login and an OpenAI key:** the levels low to max (it showed none). The OpenAI key's
  entry can turn thinking off, the login's cannot, so off is not offered.
- **Unchanged:** a model with one account; a model with an account that names no entry; a model where one entry
  states no list, or where the entries have no item in common. These stay as before. Where the only level every entry
  lists is `none`, the model has thinking off only, as an unknown list gives it.
- **Nothing else changes:** the window, the output limit, the price, the request format, Fast and its prices, the
  declared cache lifetime, the effort switch and the default effort providers.dev publishes, and the saved model list.
  105.0.14 and this version can share that list.
- **What comes with levels:** a model that gains levels sends the thinking level you choose, and with none chosen, Pi's
  default level. 105.0.14 sent no effort there. Where the entries say the effort may change mid-conversation
  (Terra's do), Pi's cache-keeping switch is used. Where they state no default effort, the start's notice names the
  model.
- **On Pi 1.7.0,** a model that gains levels behaves like every other model with levels there: changing the level in
  the middle of a conversation sends the whole conversation again once. That is a known fault, with its own fix coming.

**A one-shot run with `--thinking off` now stops on a model that gained levels where not every account can turn
thinking off.** `pi -p --model provimux/<model> --thinking off …` is refused before anything is sent: it exits with 1
and says the model has no level "off". With providers.dev's published entries, for a login with its key as fallback,
that is `gpt-6-luna`, `gpt-6-sol` and `gpt-6.1-terra` (a ChatGPT login and an OpenAI key), `grok-4.5` (GitHub Copilot and
xAI), and Kimi `k3` and `k3-256k` (Kimi Code Plan and Moonshot AI). The login's entry lists no "off", the key's does. On
105.0.14 these commands went through with no effort in the request. Type `--thinking low` instead (the lowest level each
of them has), or leave `--thinking` out to get Pi's default level.

**A one-shot run with a level is checked when its prompt is given.** When `pi -p` is given a level (`--thinking high`,
or `--model provimux/<model>:high`), Pi sets the session's level once, as it starts, against the model as then
registered, and keeps it when the model is registered again from your server's list. The run is now refused at its first
prompt when that level is not the one asked: nothing is sent and nothing is kept in the session; it exits with 1 and
says "Pi set this run's thinking level … from the model list it had saved … Nothing was sent." (or, where that list has
no such level, that the model has none). Before it exits, it waits a few seconds at most for the list being read to be
saved, so that running the command again sends it. If the list was not read in that time, the message names the way out:
`pi -p --no-session --model provimux/<model> /provimux-refresh` once, then the command. The check is made only then: a
model that loses the level while a command is already running (its list read again between a tool's result and the next
request) behaves as on 105.0.14, the later requests going without the level and the run exiting 0. A run with no level
asked, and every interactive session, sends exactly what it did before.

**The first run after updating.** The model list 105.0.14 saved keeps its old registration until it is read again.
- **Offline** (`--offline`), Pi uses that list as it is: those models stay text only (Pi sends its note that an image
  was omitted, not the image), Terra has no levels (`--thinking high` is refused, `--thinking off` goes through), and
  nothing changes until you start Pi online once or type `/provimux-refresh`, which reads the new list and saves it.
- **Online**, the first start reads the list again in the background. A one-shot command with a level, such as
  `pi -p --model provimux/gpt-6.1-terra --thinking high`, is refused at its prompt with a message (the old list has no
  such level, or Pi set the level from it) and waits for the new list to be saved; run it again, and it sends the level
  and the image. A run without a level is sent with the registration in force when the request is built: the old one
  if the read has not finished, the new one if it has.

**Update** with `pi update --extension npm:pi-provimux`, then `/reload`.

## 105.0.14

**A long wait on a Claude login gets the one cache refresh it needs.** Pi refreshes a prompt cache during a long wait
on the lifetime the model declares, and sends nothing where none is declared. Nobody declared one for a Provimux model,
so a 59-minute wait got no refresh; before pi-cache-keeper 0.12.0 a wrong 300 s was declared there, and Pi sent 13
refreshes an hour where one would do. pi-provimux now declares it where your server adds a cache lifetime to the
account's requests (Provimux's `adds`, the 1-hour cache on a Claude login within the plan): providers.dev's lifetime
for what it adds, the one lifetime only the gateway can know.

- **A Claude login that adds the 1-hour cache:** one refresh, 54 minutes after the request, and a wait just under an
  hour ends on a warm cache. On Claude Fable 5.2 it is 49.5 minutes: providers.dev's lifetime through Provimux there is
  3,300 s. Pi's own arithmetic allows one refresh in a run on either.
- **A name served by several accounts:** before the first answer, only where every account your server tries first
  adds the same lifetime; after an answer, the account that answered. A login first with a key as fallback gets the
  hour from the first wait. A login and a key at one priority declare nothing until the login has answered, and the
  first wait of a session gets none until two answers in a row come from one account.

**Known limit of 105.0.14: every other account through Provimux declares nothing, so Pi sends no refresh there,** as
before this release: an API key (Anthropic, OpenAI) and a Claude login on usage credits or with cloaking off (the
server adds nothing there); an account whose `adds` is null; an account the server's list does not have, and an answer
that names no account or no entry; a server without Provimux's contract 2 (plain CLIProxyAPI, Provimux before
8.1.8-pmx.4); and every model on the Codex format (a ChatGPT login, Devin, Muse, OpenRouter, a Claude name Pi's
catalog lacks, or one whose fallback names no entry). A long wait there can end on an expired cache, as it does today.

**No refresh goes out without proof, and one that fails to prove itself ends the run's warming.** Before a refresh,
pi-provimux lets Pi send it only where the request that started the run ended without an error, its own answer named
its account and its entry, that account is in the server's current list, the lifetime Pi timed the request on (as it
was sent) is the one that account's row gives now, and that answer's own report of its write does not say otherwise.
After a refresh, it must show it kept the cache: answered by the run's account, naming the run's entry, without an
error, with at least nine tenths of its prompt read from the cache. Anything else ends the run's warming and stops
refreshes on that account for the session, until an answer from it reports a whole write in the 1-hour cache. So the
most a wait can cost in refreshes is the one that showed the cache was gone. Each Pi session's guard reads only its own
requests: another session in the same process (a sub-agent, say) never stops or starts it. pi-provimux never sends a
refresh Pi would not.

**Started offline,** Pi shows the lifetime saved with the model list, but every refresh is stopped: pi-provimux reads
no list of the server's accounts then. Start Pi online for the refreshes.

**Needs** Pi 1.6.0 or later and, for the accounts, Provimux 8.1.8-pmx.4. With
[pi-cache-keeper](https://github.com/ngvoicu/pi-cache-keeper), **version 0.12.1 or later**: up to 0.11.5 it wrote
300 s into `models.json` for these models, on top of pi-provimux's value (with such a keeper every refresh on them is
stopped: nothing is spent, and nothing is protected). 0.12.0 still sends its own refresh and summary where what the
server adds is unknown, and pi-provimux cannot stop another extension's request. Update it.

`scripts/warm-records.py` counts Pi's cache refreshes in your own session files and prints numbers only (README,
[Cache refreshes during a long wait](README.md#cache-refreshes-during-a-long-wait)).

**Update** with `pi update --extension npm:pi-provimux`, then `/reload`.

## 105.0.13

- **Needs Provimux 8.1.8-pmx.4 or later.** pi-provimux now reads only Provimux's new model list; an older
  Provimux gives it no values (every price and limit is unknown, and Pi's log says so).
- **OpenAI models on an API key go through Pi's own OpenAI adapter,** so keeping the cache warm and compacting before
  it expires work as they do when Pi talks to OpenAI directly.
- **What the gateway or providers.dev doesn't know stays unknown:** no guessed price or limit. The footer shows an
  unknown window as `?/unknown`.
- **`pi --list-models` no longer fails on a model with unknown limits** (Pi 1.6.0 and 1.7.0).
- **Update** with `pi update --extension npm:pi-provimux`, then `/reload`.

**Every value Pi registers for a model now comes from providers.dev, as published.** That covers the price, the
context window, the output limit, the thinking levels and the kinds of input. Each value is read for the
providers.dev entry your server names, by providers.dev's own reading rules
([Reading the data as a client](https://providers.dev/docs/api/#reading)). Where providers.dev has no value, the
value is unknown, and Pi gets 0. Nothing is taken from the server's list, Pi's catalog or the model's name, and no
default stands in.

What you will see:

- **Context windows are providers.dev's.** On the Codex login, `gpt-6.2-sol` goes from 500,000 to 922,000 tokens and
  `gpt-6.2-astra` from 272,000 to 922,000, so compaction comes later. Those two are models.dev's figures, not measured
  yet. The GPT-6 and GPT-6.1 models measured on the login at about 921,000 go there from 272,000 or 500,000.
- **Output limits are providers.dev's.** `chat-latest` and the four healthcare models go from 16,384 to 128,000. A
  model with no published output limit gets 0 instead of 16,384, and is not sent in Claude's format, which must send
  one.
- **Ultra Fast is priced as Ultra Fast,** not as Fast. On `gpt-6.1-sol` it counts 6 times the base price (Fast is 2).
  On `gpt-6.2-*` it counts 3 times until 2027-03-01. Each tier has the price providers.dev publishes for it. A tier
  with no published price counts 0, never the base price or the other tier's. The shown cost rises; your bill does
  not.
- **Cache writes are counted at the lifetime asked for.** On Claude models with the 1-hour cache, a write is 2 times
  the input price, not 1.25.
- **A model the server names no entry for shows $0, window 0 and no thinking levels.** That covers plain
  CLIProxyAPI, and a model no answer has named yet. Pi's log says so once. When an answer names its entry, the models
  are registered again with that entry's values. Models that were priced only by their name, or by an alias such as
  `gemini-pro-agent`, lose that price.
- **Thinking levels and kinds of input are the provider listing's.** A level providers.dev does not list, or that Pi
  has no slot for (`ultra` on `gpt-6.2-*`, `default` on Groq's Qwen), is not offered.
- **A subscription is counted at the reference price providers.dev publishes in its own entry.** There are no
  guessed API twins any more.
- **Fast and Ultra Fast go only to a model whose providers.dev entry offers the tier.** An entry's
  `service_tier` control lists `priority` for Fast and `ultrafast` for Ultra Fast. The server's list no longer
  decides it, so Ultra Fast is not sent to a model whose entry offers only priority. A tier the entry offers with no
  published price counts 0, and the footer, `/fast`, `/ultrafast` and `/provimux-route` say "price unknown".
- **Changing the thinking level mid-conversation, and the effort of a request that names none, are providers.dev's.**
  They come from the entry's `effort_updates` and `capabilities.reasoning.default`. Where neither is published, Pi
  does what it does on its own: no mid-conversation switch, and the effort Pi sends. Pi's log names those models once.
  The `medium` that was put in when the first turn named no effort is gone.
- **An unknown window no longer compacts after every answer, and an unknown output limit no longer cuts answers at
  16 tokens.** In Pi 1.6.0 and 1.7.0, a window of 0 compacted a long session after each answer, and an output limit
  of 0 sent `max_output_tokens: 16`. An unknown window is still 0, which is how Pi marks one it doesn't know. The
  compaction that one check of Pi starts for it is cancelled ("Auto-compaction cancelled"). An unknown output limit is
  0 as well, with Pi's own switch that sends no output limit (`supportsMaxOutputTokens: false`), so the server's or
  the provider's own applies.
- **An unknown window or output limit is printed `0` in `pi --list-models`,** where 105.0.12 printed its guessed
  128K and 16.4K. Pi prints numbers only there, and `0` is how it prints its own models of unknown limits. Leaving
  the output limit out instead makes `pi --list-models` fail in Pi 1.6.0 and 1.7.0 ("Cannot read properties of
  undefined (reading 'toString')"). In the footer, an unknown window reads `?/unknown`, not Pi's `0.0%/0`.
- **Fast is counted once.** Pi's Codex adapter multiplied the cost of a priority answer by its own ×2 on top of the
  tier's published price. A Fast answer of 12 input and 3 output tokens on `gpt-6.1-sol` showed $0.000216 instead
  of $0.000108. In the adapter copy pi-provimux loads for its models, Pi's multiplier now applies none. Ultra Fast,
  which Pi left at ×1, was right already.
- **Each answer is counted at the entry that answered.** Once an answer names its providers.dev entry, its cost is
  settled at that entry's price, at the service tier its request actually sent, and its cache writes at the lifetime
  the request asked for: its stated ttl, else what the gateway adds, else the entry's default. The tier and the ttl
  are read from the request's final payload, after every extension's hook, not from the Fast preference. Pi's
  5-minute/1-hour split is not read, as Pi reports a missing split as all 5 minutes. A request asking for the hour
  writes 1,000 tokens on Fable 5.2 at $0.016. Pi's estimate before the answer stays only for answers that name no
  entry. A login with a cheaper key behind it no longer counts the key's answers at the login's price. Pi records the
  settled cost, as it lets an extension replace an answer at `message_end` before it is stored.
- **An answer is settled from the data already held, at once.** No providers.dev request is made while an answer
  ends, so an unreachable providers.dev no longer holds an answer for 30 seconds. An answer naming an entry the held
  data does not have is counted 0, and the footer says "price unknown"; it is not recorded again later.
- **`model-upstreams` tells each model's accounts,** with what the server expects for each (`expected`) and adds
  to its requests (`adds`, e.g. the 1-hour cache on a Claude login), as Provimux's contract 2 states them. Another
  extension, such as pi-cache-keeper, can then know the entry before a first answer, and the hour Provimux adds
  before an answer's cache write. Each row carries the account's `priority` too, where the server gives one, so a
  pool (several accounts at the top priority, taking turns) can be told from a fallback.
- **`/login` loads as the start does.** After a fresh `/login`, an alias's first answer brings its entry's values,
  and a dated price change takes effect at its instant, as after a start with a configured server.
- **Fast is not sent where an account's support is unknown.** When an account that may answer a model names no
  entry, no tier is sent to it, and `/fast` and `/ultrafast` say the mode is unavailable for that model, and why.
- **Claude-format models offer thinking off only where providers.dev lists `none`.** Elsewhere off is set
  unsupported, on Claude Opus 4.5 to 5, Sonnet 4.6 and 5, and Haiku 5.5.
- **Contract 2 only: entries need Provimux 8.1.8-pmx.4 or newer.** The gateway is asked
  `/v1/models?include=entries`, which is how Provimux serves the entry it expects for an account and what it adds to
  a request. A model no answer has named yet then has its values, and a Claude login's write is priced for the hour
  the gateway adds. A gateway whose list is not contract 2 (an older Provimux, plain CLIProxyAPI) is asked nothing
  more: it names no entry, every value is unknown, and Pi's log says so once. Its accounts are not read, so model
  names carry no `Anthropic sub`-style suffix there either.
- **An alias's first answer brings its values,** also when another model already named the same entry. The list is
  read again per model and account, not per entry.
- **A name with an account that names no entry has no values.** A named login with an API key that may answer and
  names nothing no longer shows the login's window and price: nothing is known of what the key would answer with
  (R8, as providers.dev now states it).
- **One entry on two accounts counts on each.** When two accounts name the same entry and the gateway adds something
  on one of them (the 1-hour cache on a Claude login), the model gets the smallest cache lifetime and the dearer
  write price of the two, until an answer names its account (R8).
- **An account whose additions are unknown has no cache lifetime.** Provimux lists `adds: null` for an account
  where a payload rule it is configured with can reach the request's cache fields, since the rule may change the
  lifetime the request asks for, and its write price, after Pi has set it. pi-provimux keeps that `null`: in the
  values it registers (no cache-write price, whatever lifetime Pi asks for), in `model-upstreams`' `accounts` for other
  extensions, and when it settles an answer (its cache writes count 0, and the footer says "price unknown"). With one
  entry on two accounts, one of them `null`, the model's cache lifetime and write price are unknown. `{}` still means
  nothing is added. An answer from an account the held list has no row for (or naming no account) is settled the
  same way: what is added there is unknown, not nothing.
- **Claude-format models offer only providers.dev's levels.** Fable 5.2 no longer offers `minimal`. No price is taken
  from Pi's catalog, including the $5/$25 of Pi's fallback model.
- **A dated price change takes effect at its instant.** Ultra Fast on `gpt-6.2-sol` goes from 3 to 6 times the base
  price on 2027-03-01. That happens at the change's instant, in an open session (the models are registered again
  then) and in a saved list read later, offline too.
- **An introductory price applies until its list price starts.** Before an entry's `pricing.introductory.list_from`,
  its price is the introductory one: Gemini 3.8 Flash on 2026-12-01 is $0.75 in and $3.75 out, not January's $1.50
  and $7.50. The introductory price states no cache price, so cache reads and writes count 0 (unknown) until then. An
  open session is registered again at `list_from`, as at a dated change, and each answer is settled at the price of
  its own instant.
- **No two providers.dev datasets are mixed.** When a later dataset can be read only in part, the last complete set is
  used, and Pi's log names its dataset and date. That set is kept until a newer one is complete, however many partial
  ones arrive in between.
- **OpenAI models on an API key go through Pi's own OpenAI adapter.** A model every account of which is an OpenAI API
  key (provider `codex`, kind `apikey`), and whose exact id Pi's catalog has, is registered with
  `api: "openai-responses"` at the server's `/v1`, as Claude models are put on `anthropic-messages`. Pi then sends it
  the whole conversation in one serialisation every turn, as it does to OpenAI directly. On the Codex WebSocket, a
  reconnect (Pi's 45-minute socket age limit) re-sent everything in another serialisation than the server's, and after
  about 18 idle minutes OpenAI matched only the instructions and tools: 8,431 of 64,203 tokens. pi-cache-keeper can
  keep these models warm now; it refused the Codex stream. They lose Fast and Ultra Fast (no service tier is sent)
  and the WebSocket transport, as the Claude Messages models do. ChatGPT logins, a model with any other account
  (a login and a key, another provider's key), and an id Pi's catalog lacks stay on the Codex format.
- **The first start after updating loads the model list from the server again.** A list saved by 105.0.12 or older
  is not used. Offline with only such a list, no models load until Pi is online once.
- **A saved key not bound to a gateway** (no `apiKeyFor`) is still sent nowhere. Pi now says `Your saved key is not
  bound to a gateway: run /login once to bind it`, without naming 105.0.12.

The details:

- **Removed:** the 128,000 and 16,384 defaults. Also gone: the server's windows, output limits, levels and kinds of
  input used as model values, and the whole price derivation of `prices.ts` (the shortest cache write, the Fast rule
  reader, Ultra Fast priced as Fast, the dearest of several entries, the twin by name prefix, and the name lookup with
  its aliases). Provimux's contract 1 is gone: the `include=accounts` list is no longer asked for, as a fallback or
  otherwise, and Provimux's figures are no longer read, so no values are taken from them or handed on to other
  extensions. Routes worked out from credentials, hosts, owners and Pi's catalog are gone too, and so is the match of
  Claude models to Pi's catalog by a normalised name: the id must be exact.
- **Added:** `extensions/reading.ts`, providers.dev's reference reader (R1 to R8) with its shapes, and
  `extensions/providers-dev.ts`. That reads providers.dev by provider only: `/api/v1/providers/{provider}?view=full`
  (the summaries, and the entries in full for `effort_updates` and the default effort), `/api/v1/listings/{provider}`
  and `/api/v1/meta`, never a model. Each answer is kept a day at `~/.pi/agent/tmp/providers-dev-data.json` (0600)
  with its `ETag` and its dataset. After a day it is asked again with `If-None-Match`, and a 304 keeps it. Another
  dataset version asks every answer again, and the answer of the dataset before is kept until the new one is whole.
  The copy on disk is used when providers.dev cannot be reached. An existing copy is made 0600 at start.
- **`extensions/settle.ts`:** settles each named answer's cost at `message_end`, from the entry that answered, the
  data held, and the tier and ttl its request sent.
- **`registeredValues(data, route, situation)`** (`extensions/registered.ts`) gives what pi-provimux registers for a
  route, with no side effect. The model load uses it, and providers.dev's consistency check (`npm run check:clients`)
  calls it.
- **Which entry:** for each account the server lists for a model in contract 2 (`include=entries`), in its order, the
  entries its answers named (`answered`). Where an account has none, the entry the server says it expects
  (`expected`) counts, and what the server says it adds to a request (`adds`) counts for the lifetime asked for.
  With several entries: the smallest window and output limit, and the dearest entry's whole price. An account that
  names no entry makes every value unknown.
- **Events for other extensions** carry entries only. In `model-upstreams` and `model-upstreams:answered`, an
  upstream is `{ provider, model, subscription?, entry }`, the entry split at its first slash. An answer with no
  entry is `upstreams: []`, whatever credential it names. `model-upstreams` no longer carries `figures`. It is told
  again when a list read brought by an answer changes the routes.
- **Kept, because the server decides them:** which models exist, their ids, names and request format, and the words
  in a model's name and in the footer. The server's `service_tiers` and `supports_reasoning_effort_updates` are no
  longer read. Pi's compat flags other than the effort switch, and the value Pi sends for each level of a
  Claude-format model, still come from Pi's catalog, for a model with that exact id.
- **The models' fields:** `serviceTiers` (the tiers the entry offers), `tierCosts` with `null` for an offered tier with
  no published price, `reasoningDefault` (the published default effort), `maxTokens` 0 where it is unknown (`UNKNOWN_OUTPUT`) with
  `compat.supportsMaxOutputTokens: false`,
  and `route` (the accounts as read), so that a saved list is priced at the instant it is used.
- **`openai-responses` models:** `servedByOpenAIKeysOnly`, `openaiFormatFor` and `loadBuiltinOpenAIFormatCatalog`
  (`extensions/lib.ts`) pick them, from the contract-2 rows' provider and kind. Pi's OpenAI catalog gives their compat
  switches and the value sent for each thinking level; providers.dev gives which levels, and the effort switch. The
  answered marker wraps pi-ai's `openai-responses` implementation as it wraps `anthropic-messages`, one wrap per API
  in the process. A saved list records `formats`; a list without it is read again when online (offline it is used).
- **The unknown-window guard's limit:** Pi asks extensions in the order they were loaded. Another extension's own
  threshold compaction may start before pi-provimux cancels it (README).
- **Tests:** providers.dev's 26 worked examples (`test/fixtures/reading-examples.json`) run through the reader and
  through `registeredValues`. Every test that loads models now reads providers.dev's answers from a fixture, with
  ETags and 304s. In a real Pi session, a model of window 0 starts threshold compactions that are all cancelled (and
  without the guard Pi compacts). Over the wire, window 0 with output limit 0 sends `max_output_tokens: 16`, while
  the registered form (0 and 0 with Pi's switch) sends none, through pi-provimux's Codex adapter and Pi's Responses
  adapter (`test/unknown-limits.test.ts`). Pi's own CLI, against a gateway that names no entry, lists every model
  (`0` and `0`) and sends no output limit (`test/cli.test.ts`). Pi's own footer is rendered for a window of 0. The review's cases each have a test: Fast's $0.000108, the login-plus-key answer's
  $0.000006, Fable's $0.010 write, the alias replay, the unnamed fallback, Fable's levels and fallback price, the
  Feb 28 to Mar 1 Ultra Fast change offline and in a session, the partial outage, and the data file's 0600 under
  umask 022.

## 105.0.12

- **Security:** the file that holds your key is now readable by you alone, and your key is sent only to the gateway
  it was given for.
- **After upgrading, run `/login` once** to bind your key to its gateway. Until then the key is sent nowhere, and no
  models load.
- **`pi --offline` sends nothing.**
- **Login refuses an address that doesn't answer with a model list.**
- **A new key gets its own list:** nothing of the old key's models is kept.
- **Update** with `pi update --extension npm:pi-provimux`, then `/reload`.

The details:

- **The key file is owner-only.** `provimux.json` (which holds the client key after `/login`) and the saved model
  list are written 0600, whatever the umask, through a temporary file renamed over them. An existing file readable by
  others (written 0644 by 105.0.11 or older) is made 0600 when the extension starts, and by every write.
- **A key is bound to its gateway.** `/login` saves `apiKeyFor`, the address the key is for, and a saved key is used
  only when `apiKeyFor` names the address in use. When only the address changes (`PROVIMUX_BASE_URL`, or `baseUrl`
  edited in `provimux.json`), the old key goes nowhere, not even for the model list: no models load, and Pi asks for
  `/login`. A key saved by 105.0.11 or older (no `apiKeyFor`), or written by hand without it, is unbound: no address
  is guessed from `baseUrl` or `auth.json`, and Pi says
  `pi-provimux 105.0.12: run /login once to bind your key to its gateway`. `PROVIMUX_API_KEY` still works with
  whatever address is in use, without a login.
- **`pi --offline` (or `PI_OFFLINE`) sends nothing at start or in the background**, neither to the gateway nor to
  providers.dev: the saved list for this address and key, priced for the Fast or Ultra Fast mode in use by the same
  function as a list just read, or no models with a message that says so. Commands you type and your model requests
  still reach the gateway.
- **A login checks that it read a model list:** HTTP 200 with a list whose every row has a non-empty string `id`
  (`slug` in a Codex list); an empty list still counts. Any other status, a page that is not such a list (HTML, an
  empty body, `{"data":[{"status":"healthy"}]}`, `["service ready"]`) is an error: nothing is saved, and the
  questions come back. An address Pi cannot read is asked again before the key, instead of ending the login; in
  `PROVIMUX_BASE_URL` or `provimux.json` it no longer stops the extension from loading.
- **A new key gets its own list.** A login replaces the saved list instead of merging it. The saved list records a
  fingerprint of its key (`keyId`), so another key's list is never used; a list from 105.0.11 or older (no `keyId`)
  is never used, online or offline. The start's background reload, and its retry after an outage, replace the list
  too, so with Provimux's Serve only my names `/model` shows only your names after a restart. A model missing from
  the gateway's list is kept for a while only on a reload during a session (after `/fast` or `/ultrafast`).
- **The README** gives the update command, the Pi version, `/reload` and choosing `provimux/<model>` in its first
  steps; says to type `/provimux-refresh` or `/reload` once the gateway answers after a failed first load; names
  `/provimux-route` as the one part that needs Provimux; and no longer says Pi never counts too little for a name
  with several entries (one entry's whole price can be less than another entry would cost).
- **Tests:** the CLI tests run Pi online behind a guard that refuses every connection but the fixtures' ports, and
  fail on any refused attempt; new tests cover each item above.
- **Removed:** the unreachable second implementation of `/provimux-refresh`; the maintainer document's personal
  migration notes, replaced with the update steps.

## 105.0.11

**Prices come only from providers.dev: from Provimux's figures, or providers.dev's API when the gateway gives
none. A subscription is counted at the same model's API list price. Model limits stay the gateway's own. The
models.dev catalog is no longer fetched.** The first start after upgrading fetches prices once.

- **Several entries under one name:** the dearest entry's whole price, chosen by the highest rates over the base and
  every tier, whatever order they answered in.
- **Provimux's figures off:** what the accounts answered is not used; the model is priced by its own id.
- **A named entry** is priced as that entry, never by the name the model is shown by.
- **After the upgrade:** the model list saved by 105.0.10 or older holds models.dev's prices; they are not used. Pi
  starts with those models at 0 and registers providers.dev's prices once they load. An old `models-dev-cache.json`
  is no longer read and can be deleted.

## 105.0.10

**The README and the npm description lead with your API keys.** Words only: no code, command, setting or default
changed.

- **npm description:** "Use your AI API keys in Pi through Provimux or CLIProxyAPI. With Provimux, see which service
  answered and share published prices and cache lifetimes with pi-cache-keeper when available."
- **README:** the opening says Provimux is one endpoint for your AI API keys, and the examples are keys ("Anthropic
  api, fallback OpenRouter api"). Logins get one short section near the end; how a login shows in Pi moves to
  [docs/logins.md](https://github.com/ngvoicu/pi-provimux/blob/main/docs/logins.md), linked by its GitHub URL so that
  npm's copy of the README reaches it.

## 105.0.9

**See what really answered, and move a conversation back to your first account.** With pi-cache-keeper 0.10.9, the
footer and `/cache-keeper` show the cache lifetimes and price of the account that really answered, also after a
fallback, where they said "unknown": this needs Provimux 8.1.7-pmx.5. `/provimux-route` shows which of your accounts a
conversation is on, and `/provimux-route release` moves it back to a free higher-priority one after saying what that
may cost and asking (Provimux 8.1.7-pmx.4 or newer, with session affinity on). Conversations on Claude-format models
are now named by their session id, so with session affinity on each running conversation is routed once as a new one,
at its first message on each model after the update.

- **What really answered, handed on.** After a fallback, pi-cache-keeper's footer can name the cache lifetime and price
  of what really answered, instead of "unknown". With Provimux 8.1.7-pmx.5, pi-provimux reads the providers.dev entry
  each answer names (`X-Provimux-Entry`; `provimux_entry` on the Codex WebSocket; an answer through an account
  Provimux reaches over an upstream WebSocket names none) and Provimux's prices and cache lifetimes, and hands them on
  (`model-upstreams:answered-entry`; `figures` on `model-upstreams`). The list is read at the start and on
  `/provimux-refresh`, as before. An answer that names an entry not held yet brings one more read, for the values
  only: the routes stay as they were until `/provimux-refresh`. It does not change when the cache is kept warm, and
  Pi's own total still uses the model's listed price. `/provimux-refresh`'s description says it reloads the prices and
  cache lifetimes too. With an older Provimux or CLIProxyAPI, none of this applies; the replay fix below does.
- **The attempt that answered.** After a Codex WebSocket replay (the gateway lost the previous response and Pi sent the
  conversation again), other extensions are told the attempt that answered last. pi-cache-keeper then names the account
  that answered, not the attempt that failed.
- **`/provimux-route`** shows which account this conversation is bound to (in the words of the model names) and since
  when, whether that is a fallback and from which account, whether a higher-priority route is free now or when the
  first of them is expected free, and whether the server's automatic return is on (Provimux 8.1.7-pmx.5's
  `cold-after`, as its policy). An account no longer listed, and a name routed to another model (`auto`), are said as
  such. Every call asks afresh; the check sends nothing to a model and costs nothing. It works while Pi is answering,
  and in RPC mode; it offers the release only in the TUI, where the release would go ahead.
- **`/provimux-route release`**, in Pi's interactive terminal while Pi is not answering, says what the move may cost
  (the next message may read the whole conversation once without cache: tokens, and dollars at Pi's list price for
  that size; quota on a subscription) and asks. With a yes it removes the binding the check saw (`expect`), so the
  next message goes to the first available route, and closes the conversation's Codex WebSocket where there may be
  one. When the current account is listed, it releases nothing unless a higher-priority route is free; it releases
  nothing when the conversation is already on a first route, or when the binding changed since the check (it shows the new state). In RPC, print and JSON mode it releases
  nothing and says so. A release whose answer was lost, or that the server could not confirm, is said to have an unknown outcome. It asks the server with the
  key and address the model's own turns use. A server without the paths gets a message that names the version needed.
- **Claude-format models name their conversation:** each turn now carries the Pi session's id in
  `x-session-affinity` (pi-ai's `sendSessionAffinityHeaders`), as Codex-format requests carry `session-id`, so
  Provimux binds the conversation by that id rather than by the start of its content. With session affinity on, a
  conversation running at the update is bound afresh once per model, at its next message on it, which may then go to
  another account and read the conversation once without cache. The id stays the same on a resume and a compaction
  (whose summary request is routed apart) and is new on a fork or `/clone`.
- **`model-upstreams:answered`:** an upstream named by what the proxy said, because its credential leads to a service
  not known, carries `unmapped: true`: its `provider` is the proxy's name for it, not a Pi or providers.dev id.

## 105.0.8

**Every command says what it does, and a pause shows in the footer.** Wording only, besides the footer: no command,
setting or default changed.

- **A pause shows in the footer.** While a window's request guard believes requests are paused, its footer says
  `paused · /continue` in the warning colour (`paused` under 60 columns). It shows the same state as the orange
  `paused` beside a Provimux model's name, which stays, and changes at the same moments: at the start, at once where
  you type `/pause` or `/continue`, and when the guard checks the setting (a request about to go out, or one held). An
  idle window keeps what its guard last saw until its next check: one that last saw no pause shows nothing after
  another window pauses, and one that last saw a pause keeps both signs after another window continues.
- **Descriptions in Pi** say what each command does for you: `/pause` holds each new model request Pi sends, in every
  Pi window with pi-provimux, until `/continue`; `/fast` and `/ultrafast` turn their mode on or off, saved for later
  starts, asking the server for its priority or Ultra Fast service tier; `/provimux-refresh` reloads the model list,
  with the accounts behind each model where the server lists them.
- **Messages** say what happened and what to do next. `/fast` and `/ultrafast` now always say what they turned on or
  off and which tier they ask for (before, a model that offered the mode got only the footer label); a failed price
  reload says the mode is back to what it was and whether the saved setting was put back too. `/pause` says when
  requests were already paused; `/continue` says each window holding a request checks about every 0.2 seconds and
  then lets it go, or that requests were not paused. A command given an argument says it did not run and shows its right form. A failed
  `/provimux-refresh` says what to check. The `/login Provimux` prompts ask for the server URL and the client key in
  plain words.
- **README:** one "Commands" section after the install lines: every command, what it does, when you would use it,
  an example, what it changes and for how long, and what it does not do; and the difference between
  `/provimux-refresh` and pi-cache-keeper's `/cache-keeper-refresh`.

## 105.0.7

**Every name is `provimux` now, with no fallback to the old `cliproxyapi` ones**, and less code for what no longer
exists. Do the steps below before the first start of 105.0.7.

- **The settings file is `~/.pi/agent/provimux.json`** (was `cliproxyapi.json`, which is no longer read). Rename it:
  `mv ~/.pi/agent/cliproxyapi.json ~/.pi/agent/provimux.json`. `/login` writes the new file.
- **The models cache is `~/.pi/agent/provimux-models.json`** (was `cliproxyapi-models.json`, no longer read). It is
  built again at the first start; the old file can be deleted.
- **The environment variables are `PROVIMUX_*`**: `PROVIMUX_API_KEY`, `PROVIMUX_BASE_URL`, `PROVIMUX_PROVIDER_ID`,
  `PROVIMUX_PROVIDER_NAME`, `PROVIMUX_FAST`, `PROVIMUX_CLAUDE_MESSAGES`, `PROVIMUX_TRANSPORT`,
  `PROVIMUX_WS_IDLE_TTL_MS`. The `CLIPROXYAPI_*` ones are no longer read.
- **The Codex-format API id is `provimux-codex-responses`** (was `cliproxyapi-codex-responses`). A session saved
  before keeps the old id on its earlier answers; when it is resumed pi reads those as another API's, so their
  reasoning is not sent back and the first request rebuilds the prompt cache. New answers carry the new id.
- `provimux.example.json` replaces `cliproxyapi.example.json`, without `providerId`/`providerName`. Internal names
  (global keys, temporary files, a status key) are renamed the same way.
- **`answered:` in the footer needs Provimux 8.1.1-pmx.1 or newer**, which names the provider with the kind. An answer
  that gives only the kind now names nobody (`answered: unknown`, `upstreams: []`); the guess from the credential
  list for it is gone. Plain CLIProxyAPI works as before (the footer shows nothing).
- **Removed, as unused by pi 1.6.0:** support for Oh My Pi (its plugin paths and key-based settings API, a context's
  `sessionId`), the `~/.pi/runtime` and `~/.pi/bin/pi` layouts and a flat `dist/openai-codex-responses.js`, and the
  checks for pi APIs 1.6.0 always has (`getPackageDir`, `closeOpenAICodexWebSocketSessions`, `theme.getColorMode`,
  `getBuiltinModels`, pi's model resolvers, the registry's `getAvailable` and `hasConfiguredAuth`).
- The README no longer has "Migration from static models.json".

## 105.0.6

**Needs pi 1.6.0 or newer** (was 0.99.0), and reads no value of its own older versions.

- **pi 1.6.0 or newer.** `peerDependencies` say `>=1.6.0`, and every check runs on pi 1.6.0. The code for older pi is
  gone: the mid-conversation thinking level patch for pi 1.3 to 1.5 (pi 1.6.0 carries those changes itself; the
  provider still moves them to the place OpenAI documents), the classic-context path for pi before 0.86, and the move
  of the top-level `instructions` older pi built. On pi 1.6.0 requests are unchanged.
- **`"providerId": "cliproxyapi"` in `cliproxyapi.json` is no longer read as `provimux`**, nor
  `"providerName": "CLIProxyAPI"` as `Provimux`. A value in the file is used as written, as any other id or name
  always was. A setup whose `/login` ran before 105.0.5 holds those values: change them in `~/.pi/agent/cliproxyapi.json`
  to `"providerId": "provimux"` and `"providerName": "Provimux"` (or remove both lines) **before** updating, or its
  models move back to `cliproxyapi/<id>`.
- **A models cache whose `claudeMessages` is a boolean** (written by the first versions with the Claude Messages
  format) is read as `"off"`: one with `true` is fetched again once instead of read as `"on"`. `true` and `false`
  in `cliproxyapi.json` keep their meaning.
- The README no longer explains moving from pi-cliproxyapi-provider, from the provider id `cliproxyapi` or from a git
  install.

## 105.0.5

Two changes: Provimux's models now go by the provider id `provimux`, and the footer names the route that answered.

- **The provider id is `provimux`** (was `cliproxyapi`). pi's `/model` shows `[provimux]`, and the models are
  `provimux/<id>`. One provider is registered, under that id. The old id is not registered next to it, sessions are
  not moved, and its `auth.json` entry is not read.
- **A setup made by an earlier `/login` keeps working from `cliproxyapi.json`.** That `/login` wrote
  `"providerId": "cliproxyapi"` without anyone choosing it, so the value now reads as the default, `provimux`, as
  `"providerName": "CLIProxyAPI"` already does. The file's `apiKey` and `baseUrl` are used as before, with no new
  `/login`. Any other id in the file is kept. So is any value of `CLIPROXYAPI_PROVIDER_ID`, `cliproxyapi`
  included.
- **What an existing setup must do:**
  - pick the models again as `provimux/<id>`. In `settings.json`, `"defaultProvider": "cliproxyapi"` silently starts
    pi on another model: set `"defaultProvider": "provimux"` with `"defaultModel": "<id>"`, or highlight the model in
    `/model` and press Ctrl+S (Enter only switches the live model). An `enabledModels` entry `"cliproxyapi/<id>"`
    matches nothing: change it to `"provimux/<id>"` by hand. `--model cliproxyapi/<id>` must become
    `--model provimux/<id>` or `--provider provimux --model <id>`;
  - rename a `providers.cliproxyapi` block in `models.json` (headers, `modelOverrides` such as thinking levels,
    windows, prices) to `providers.provimux`; under the old name it applies to nothing. pi-cache-keeper moves its
    own values there by itself at its next start and leaves only fields you set by hand under the old id;
  - log in with the account login, not the API-key login (see below). A setup whose key is only in `auth.json`
    under `cliproxyapi` (no `apiKey` in `cliproxyapi.json`, no `CLIPROXYAPI_API_KEY`) needs one `/login provimux`;
  - an old session recorded on `cliproxyapi/<id>` does not get its model back when resumed. pi warns
    `Could not restore model cliproxyapi/<id>. Using …` and goes on with the model it would start with. Pick
    `provimux/<id>` with `/model`;
  - `CLIPROXYAPI_PROVIDER_ID=cliproxyapi` keeps the old id for anyone who wants it, with its stored login.
- **Logins work as in 105.0.4.** Use `/login provimux` with **Sign in with an account**, or `apiKey` and
  `baseUrl` in `cliproxyapi.json`. pi's **Sign in with an API key**, offered when the file or
  `CLIPROXYAPI_API_KEY` already holds a key, still does not survive a restart (`Provider is not configured`), as in
  105.0.4. A key in `cliproxyapi.json` (or `CLIPROXYAPI_API_KEY`) wins over a key saved by a later `/login` that
  does not rewrite the file; the account login rewrites it.
- **The footer says which route answered.** After each answer on a Provimux model, the footer shows `answered:
  Anthropic sub`, `answered: Devin sub`, `answered: Anthropic api`, `answered: OpenRouter api` …, in the words of the
  model names. It only ever shows the route that produced the answer you see: it is read from the answer's
  `X-CPA-AUTH-*` headers (on the Codex WebSocket, the `cpa_auth_*` fields of its `response.created`), from the attempt
  that answered when pi tried again (an attempt that names nobody is unnamed), and only a turn that completed with
  something in it changes it (a failed, aborted or empty one leaves it as it was). It needs no other extension; the
  credential list and its priorities play no part, so any install's routes, in any order, are named as they answer.
  Only the session's own turns count: pi's cache warmer and other extensions' requests never change it. An answer a
  proxy that lists its credentials would not name shows `answered: unknown`, from the first turn on (a failed lookup
  of that list changes nothing); plain CLIProxyAPI shows nothing, and so does a model of another provider. On by
  default; `"answered": false` in `cliproxyapi.json` turns it off.
- **Unchanged:** the files `cliproxyapi.json` and `cliproxyapi-models.json`, the `CLIPROXYAPI_*` environment
  variables, the internal API name `cliproxyapi-codex-responses`, and `/provimux-refresh`.

## 105.0.4

- **`/cliproxyapi-refresh` is gone.** Only `/provimux-refresh` reloads the model list; pi no longer shows two
  refresh commands. Everything else of 105.0.3 stays: the provider id `cliproxyapi`, the `CLIPROXYAPI_*`
  environment variables, `cliproxyapi.json` and `cliproxyapi-models.json`, `/login cliproxyapi` (and
  `/login CLIProxyAPI`, the same id), and a stored `"providerName": "CLIProxyAPI"` read as Provimux.

## 105.0.3

The command and the login now say Provimux. The old names keep working.

- **`/provimux-refresh`** reloads the model list. `/cliproxyapi-refresh`, its name in the original extension, stays
  as an alias, and its description says it is the old name of `/provimux-refresh`.
- **The login is shown as Provimux** in `/login`'s list, its prompts and the extension's messages (was
  CLIProxyAPI). `/login Provimux` and `/login cliproxyapi` work; so does `/login CLIProxyAPI`, which pi matches,
  ignoring case, to the provider id. A `cliproxyapi.json` written by an earlier `/login` holds
  `"providerName": "CLIProxyAPI"`: that value now reads as the default, Provimux. Another name in the file, or any
  name in `CLIPROXYAPI_PROVIDER_NAME`, is kept.
- **Unchanged:** the provider id `cliproxyapi` (`cliproxyapi/<model>` in settings and sessions), the
  `CLIPROXYAPI_*` environment variables, `cliproxyapi.json`, `cliproxyapi-models.json`, and the internal API name
  `cliproxyapi-codex-responses`.

## 105.0.2

The extension is the same as in 105.0.1; what changes is how pi-provimux is released.

- **Published from GitHub, with provenance.** npm versions are published by the repository's `publish.yml` through
  npm trusted publishing: no token, and each version on npm names the workflow run and the commit it was built
  from. A version is published when `main` names one that npm does not have; its tag `v<version>` and GitHub release
  are made by the same run.
- **Following the original.** A workflow takes each new release of
  [pi-cliproxyapi-provider](https://github.com/router-for-me/pi-cliproxyapi-provider) once it has been public for
  24 hours. When it merges cleanly, passes a guard and passes every check, it is merged into `main` and released as
  the next version (`105.1.1` for the original's 1.5.1). Anything else lands nothing and is reported in an issue.
  Until it is switched on, it runs as a dry run: everything is checked, and it only says what it would land.
  How it works, and what it accepts: [docs/FOLLOWING.md](docs/FOLLOWING.md).
- **Checked on pi 1.3.0 and pi 1.6.0** before anything lands and before anything is published, with the packed
  package loaded by pi's own loader on both. The archive published to npm is that tested archive, byte for byte.

## 105.0.1 - 2026-11-22

The extension is now **pi-provimux**, Provimux's pi extension, a fork of
[router-for-me/pi-cliproxyapi-provider](https://github.com/router-for-me/pi-cliproxyapi-provider). It works with
plain CLIProxyAPI too.

### The name

- The package is `pi-provimux` (was `@router-for-me/pi-cliproxyapi-provider`): `pi install npm:pi-provimux`, or
  from git, `pi install git:github.com/ngvoicu/pi-provimux`.
- Nothing your setup names changes: the provider id `cliproxyapi` (`cliproxyapi/<model>`), `/login CLIProxyAPI`, the
  commands, the `CLIPROXYAPI_*` environment variables, `cliproxyapi.json`, `cliproxyapi-models.json` and the
  `model-upstreams` events stay as they were. Remove the old package before installing this one, so that only one
  registers the provider.
- Log lines start with `[pi-provimux]`.
- The README describes the extension as Provimux's, with credits to router-for-me. The LICENSE keeps
  router-for-me's notice.

### Changed

- **What answered names the credential, not only its kind.** `model-upstreams:answered` reports the one credential
  Provimux names in `X-CPA-AUTH-PROVIDER` and `X-CPA-AUTH-HOST` (`cpa_auth_provider`, `cpa_auth_host` on the Codex
  WebSocket's `response.created`), read from the response alone: a Claude login and a Devin login serving one model
  are told apart, and a service not known is named by its host or provider. At most one report per answer, sent when
  its headers or first event arrive, while the request is out, for the model the request was sent to (a virtual
  model's routed one). Over HTTP and SSE only the headers count; over the WebSocket only `response.created`.
- **Each request is reported on its own.** Overlapping requests (pi's cache warmer next to the turn it warms, an
  extension's own request with the session's callbacks, two requests to one model, a WebSocket turn next to an SSE
  request) each report their own credential, once: a request's headers and its one report are kept by that request
  alone, never in a slot shared with other requests.
- **`upstreams: []` for an answer that names nobody.** When Provimux leaves an answer without a name (plugin code
  took part in it), the report says `upstreams: []`: answered, by something the proxy would not name, read as
  "route not known". It is sent only once the proxy is known to name answers: such an answer is not reported while
  the credential list is still loading (or could not be read) and nothing was named before in the session. Plain
  CLIProxyAPI, which names no answer, still gets no report. Only the kind, from an older Provimux: the guess from the
  credential list, as before, so such an answer is not reported until the list has loaded; it still shows that the
  proxy names answers, so the next answer that names nobody is reported as `[]`.
  [pi-cache-keeper](https://github.com/ngvoicu/pi-cache-keeper) reads `[]` as "route not known" from its next
  release, 0.7.0, on; older versions ignore it.
- **More credentials map to pi's providers:** the kimi.com login to `kimi-coding`, xAI to `xai`, Vertex to
  `google-vertex`, and API keys by host to `xai`, `meta`, `kimi-coding`, `moonshotai`, `moonshotai-cn`, `deepseek`,
  `mistral`, `groq`, `cerebras`, `fireworks`, `together`, `nvidia` and `xiaomi`. A host or provider such as
  `constructor` is named as given. The model id is the provider's own, as pi's catalog has it, in the routes and in
  what answered: a prefix (the proxy's, or a configured one) is left out unless what is left is not in the catalog
  and the id with it is (`openai/gpt-oss-120b` at Groq stays as it is; `openai/llama-3.3-70b-versatile` there is
  `llama-3.3-70b-versatile`).
- **Needs pi 0.99.0 or newer** (was 0.82.0). On older pi, `model-upstreams:answered` was never sent for Codex
  WebSocket turns, as pi only passes their events to extensions (`provider_stream_event`) from 0.99.0.
- **A hook's removal of the GPT system prompt is honoured, on pi before 1.6.0.** When an extension's
  `before_provider_request` hook deletes `instructions` (or sets them to `undefined`), the base prompt is no longer
  put back as the first developer message: the request goes as the hook left it, for example with only the hook's
  own replacement. A hook that changes `instructions` still has its text moved, and without a hook the caching fix
  from 1.5.0 is unchanged. On pi 1.6.0 there are no `instructions` to remove: pi puts the system prompt in the first
  input item itself, before the hook runs, so a hook that wants it gone has to remove that item.
- **Claude Messages models keep their standard price under `/fast` and `/ultrafast`.** They are sent to
  `/v1/messages` without a speed tier, so the Fast price from models.dev no longer applies to them.
- **A thinking level the model doesn't have is refused in `pi -p`, never changed silently.** `pi -p --thinking low`
  (or `--model cliproxyapi/<model>:low`, `--models cliproxyapi/<model>:low`, or `--mode json`) on a model whose
  levels don't include `low` now stops before sending anything, says which levels the model has, and exits with 1;
  pi used to move it to the nearest level without a word. The model flags are read as pi reads them: a `:high` that
  is part of a model's id (`--model cliproxyapi/local-assistant:high`) asks for no level, and a `--models` level counts
  only where pi takes it (a new session, no `--model`). Interactive and RPC sessions keep pi's own move, and a
  Codex-format request, an extension's own included, now names the level pi moves to, never one the model lacks, so
  the proxy never picks a variant itself. That holds for a resumed conversation too: the first turn's level, which
  the request keeps from the history, and later turns' levels are moved the same way when a catalog refresh took
  them away.
- **A route lookup still out when its session ends is dropped.** On quit, `/reload` or a session change, the
  `model-upstreams` lookup in flight is aborted and a late answer is ignored; nothing is emitted through a disposed
  extension, so `pi -p` no longer exits with 1 after its answer, nor `/reload` ends the new session.

### From pi-cliproxyapi-provider 1.5.0 (merged)

- **Ultra Fast mode**: `/ultrafast` sends `service_tier: "ultrafast"` on models that offer it. `/fast` and
  `/ultrafast` exclude each other, and `fast` in `cliproxyapi.json` may now also be `"ultrafast"`.
- **GPT Responses prompt caching kept**: for `gpt-` models the base prompt is sent as the first `developer` input
  message instead of top-level `instructions`, so the prompt cache keeps being read. This is for pi before 1.6.0;
  pi 1.6.0 does it itself, for every model, and its request is sent as pi built it.

### Already in this fork before 105.0.1

- Claude models in Claude's own Messages format, automatically where safe (`claudeMessages`).
- Where each model comes from, at the end of its name, from Provimux's model list.
- Where each model comes from and which kind of credential answered, for other extensions (`model-upstreams`,
  `model-upstreams:request`, `model-upstreams:answered`), including over the Codex WebSocket.
- The package listed once in pi.
