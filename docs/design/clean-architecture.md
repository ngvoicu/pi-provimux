# `pi-provimux` Clean Architecture: `/api/v2/readings`, Gateway Protocol 3, and Typed Bridge v3

This document specifies the clean cutover architecture for `pi-provimux` on Pi `>=1.8.0` (`@earendil-works/pi-ai >=1.8.0`, `@earendil-works/pi-coding-agent >=1.8.0`), paired with `providers.dev` API v2 (`contract_version: 2`), `provimux` gateway protocol 3 (`X-Provimux-Protocol: 3`), and the upcoming `pi-cache-keeper` v2 cutover.

The dev packages are tested on Pi `1.11.0`. The Pi behaviors cited below as verified on `1.8.0` were re-checked unchanged on `1.11.0`: `provider-composer.js:464` (`oauth.modifyModels`), `resource-loader.js:268` (shared `EventBus`), `createExtensionAPI(extension, runtime, cwd, eventBus)` without `agentDir`, `agent-session-services.js:55` (`agentDir` resolution), `anthropic-messages.js:440` (SSE event filter), and Codex `options.headers` on the WebSocket handshake (now `openai-codex-responses.js:191`).

## Verified Baselines and Design Principles

| Component | Verified Commit / Release | Authoritative Contract Surface |
|---|---|---|
| `pi-provimux` baseline | `v105.1.1` (`669916d6cc6e0cf877a4b3dd4a8537561e1029fe`) | 25 files in `extensions/` (**10,110 LOC**), `README.md` (**1,053 LOC**), 11 `Symbol.for` keys, 2 module-level mutable singletons + 1 shared patched Codex module socket cache. |
| `providers.dev` (`site`) | `b0b3656e23a5` (live dataset `9f4c2363eb5bd5b7`) | `docs/design/clean-api-contract.md`, `src/core/v2/{contract,rules,readings,entries,wire-facts,claude,routes}.ts`. |
| Shared offline oracle | `data/examples/examples.json` at `b0b3656e23a5` | **7,964,738 bytes**, SHA-256 `1dd9f9abdd5982848c42a9da0c39e0ea74bf5631688770bef1063aafdfc4c4a1`, dataset `e055e6d6ed7313ee` (`2026-12-05T00:00:00.000Z`), 45 providers, **346 cases**, **585 expected fields**. |
| `provimux` gateway | `v8.1.15-pmx.2` (`7028edbb1f33d98394f0c8939a80b8e8f6892be7`) | `.github/provimux/design/{provimux-clean,keeper-pin}.md`, `internal/provimux/readings/claude.go`, `sdk/api/handlers/{handlers_provimux_protocol,handlers_provimux_answered,handlers_provimux_keeper}.go`, `sdk/api/handlers/claude/{provimux_sse,provimux_keeper_messages}.go`, `sdk/api/handlers/openai/{openai_models_accounts,openai_models_entries,openai_responses_handlers,openai_responses_websocket_provimux,openai_responses_websocket_forward}.go`. |
| `pi-cache-keeper` | `v0.12.4` (`f48448ccf31b4375ed02133fafbca947d89ce5c8`) | `index.ts`, `model-data.ts`, `dispatch.ts`, `reading.ts`, `shown.ts`, `stop-record.ts`. |
| Virtual-models terminology | `site` `33349e6:docs/design/virtual-models.md` (§2.6 / `X1`) | "virtual model" / "provider model" for gateway-configured names; "router model" for external Pi routing extensions; retire "pool"; retain `X1`'s single prescribed historical switch-name parenthetical. |

**Non-negotiable invariants:**
1. **Clean cutover, zero permanent legacy compatibility:** Remove all legacy gateway `"contract": 2`, `?include=accounts`, `?include=entries`, percent-encoded `X-Provimux-Entry`/`X-Provimux-Account`/`provimux_entry`/`provimux_account` (on ordinary answers), `providers.dev` `/api/v1/*` URLs, `nextPriceChange`/`105.0.15` effort migration shims, and all four `model-upstreams:*` string events.
2. **Immutable load-at-start & true per-SDK-instance folder isolation:** Keep startup pinning of models, gateway URL/key (`oauth.getApiKey()`, omitted `oauth.modifyModels`, `withStartConnection`, `modelBindingKey` key binding, Codemode `openai-decisions` classifier pinned to startup key including `--api-key` runtime capture with caller-scoped forecast rebinding/invalidation), zero extension writes to `auth.json` (measured separately from Pi 1.8.0's own creation of an empty `auth.json`), fixed `PROVIDER_ID = "provimux"` / `PROVIDER_NAME = "Provimux"`, instance-owned `agentDir` binding (`createProvimuxExtension({ agentDir, instanceScope })`), and authenticated per-instance Codex WebSocket socket isolation.
3. **Byte-identical ordinary inference:** Ordinary request bodies and unnegotiated wire traffic stay byte-identical to `v105.1.1`. Protocol-3 negotiation is header-only (`X-Provimux-Protocol: 3`), sent only to gateways verified as protocol 3, stripped by `provimux` at ingress, and never attached to guarded Keeper `POST /v1/provimux/keeper/messages` sends.
4. **Zero new runtime dependencies:** Keep `package.json` free of third-party runtime dependencies (Node `>=22.19.0` built-ins and Pi 1.8.0+ peer packages only).

---

## 1. Thin `/api/v2/readings/{provider}` TypeScript Client (`extensions/readings/`)

Replaces `extensions/reading.ts` (**668 LOC**) and `extensions/providers-dev.ts` (**353 LOC**) — **1,021 LOC total** — with three small, zero-dependency modules under `extensions/readings/` within the reconciled **~500–600 LOC** budget (target **~570 LOC** total — cutting the baseline roughly in half while delivering full 346/346 oracle parity, strict runtime validation, Claude multi-bucket write settlement, ETag/`304`/skew-retry, cold-read coalescing, and atomic `0600` persistence):

- `extensions/readings/types.ts` (~140 LOC): TypeScript types and strict runtime validators for the consumed `/api/v2/` projection and shared protocol-3 DTO shapes (`AccountForecast` and `AnsweredAttempt` with opaque non-empty `account` strings matching `site/src/core/v2/contract.ts:136–140`).
- `extensions/readings/select.ts` (~240 LOC): Ordered `When` selector, representative enumeration, `evaluateReading`, `observeCacheBody`, Claude write-bucket helpers (`captureBlockTtls`, `forecastClaudeBlock`, `observeClaudeAnswer`, `settleClaudeWrite`), `registration`/`piInput`, and conservative multi-account `combineRoute`.
- `extensions/readings/cache.ts` (~190 LOC): HTTP client for `GET /api/v2/meta` and `GET /api/v2/readings/{provider}`, ETag/`304` handling, snapshot consistency & single skew retry, per-`(agentDir, generation)` in-flight shard coalescing, atomic `0600` disk cache under `agentDir`, and immutable `ReadingsCatalog`.

These three modules were later split into one file per responsibility, with behaviour unchanged. §4.6 lists today's files. The section headings below keep the original three names.

### 1.1 Wire Projection and Strict Validation (`extensions/readings/types.ts`)

Consumes **only** two endpoints under `https://providers.dev/api/v2`:
- `GET /api/v2/meta` → direct `Meta` object (`{ contract_version: 2, dataset_version, generated_at, directory: { providers, pi_routes }, ... }`).
- `GET /api/v2/readings/{provider}` → `{ meta: Snapshot, data: ProviderReadings }`.

```ts
export type Ref = `${string}/${string}`;
export type Instant = string; // RFC 3339 UTC ending in "Z" with explicit seconds
export type Access = "api" | "subscription" | null;
export type Billing = "per_use" | "included" | null;
export type ClaudeTtl = "5m" | "1h";
export type RequestOption = "caching:auto" | "caching:other" | "cache:explicit" | "cache:implicit";

export interface Snapshot {
  readonly contract_version: 2;
  readonly dataset_version: string;
  readonly generated_at: Instant;
}

export interface PiWay {
  readonly pi_provider: string;
  readonly api_key: readonly string[] | null;
  readonly login: readonly string[] | null;
}

export interface Directory {
  readonly providers: readonly string[];
  readonly pi_routes: readonly PiWay[];
}

export interface Meta extends Snapshot {
  readonly directory: Directory;
}

export interface One<T> {
  readonly meta: Snapshot;
  readonly data: T;
}

export interface DateRange {
  readonly from: string | null;  // YYYY-MM-DD
  readonly until: string | null; // YYYY-MM-DD
}

export interface UtcWindow {
  readonly days: readonly number[]; // unique ISO weekdays 1..7, nonempty
  readonly start: number;           // integer 0..1439
  readonly end: number;             // integer 1..1440, start < end
}

export interface When {
  readonly billing_mode?: string;
  readonly api?: string;
  readonly service_tier?: string;
  readonly batch?: boolean;
  readonly context_tokens_gt?: number;
  readonly region?: string;
  readonly cache_hint?: string;
  readonly request_option?: RequestOption;
  readonly utc_window?: UtcWindow;
  readonly date_range?: DateRange;
}

export interface RequestFacts {
  readonly billing_mode?: string;
  readonly api?: string;
  readonly service_tier?: string;
  readonly batch?: boolean;
  readonly region?: string;
  readonly cache_hint?: string;
  readonly request_option?: RequestOption;
  readonly input_tokens?: number;
  readonly at?: Instant;
}

export interface Rule<T> { readonly when: When; readonly value: T; }
export type Table<T> = readonly Rule<T>[];

export interface Card {
  readonly input: number | null;
  readonly output: number | null;
  readonly cache_read: number | null;
  readonly cache_write: Readonly<Record<string, number | null>>;
}

export interface Meter {
  readonly meter: string;
  readonly currency: string | null;
  readonly unit: string | null;
  readonly per: number | null;
  readonly rates: Table<number | null>;
}

export interface Withheld {
  readonly meter: string;
  readonly when: When;
  readonly reason: "unsupported_condition";
  readonly fields: readonly string[];
}

export interface Rates {
  readonly text: Table<Card | null>;
  readonly other: readonly Meter[];
  readonly withheld: readonly Withheld[];
}

export type Reference =
  | { readonly status: "known"; readonly ref: Ref; readonly rates?: Rates }
  | { readonly status: "unknown"; readonly ref: null; readonly reason: "not_listed" | "no_api_model" | "not_established" | "unpriced" };

export interface Pricing {
  readonly rates: Rates;
  readonly billing: Table<Billing>;
  readonly reference: Reference | null;
  readonly stamp: { readonly source: string | null; readonly date: string | null };
  readonly conditions: readonly string[];
}

export interface CacheProfile {
  readonly retention_s: number | null;
  readonly rely_on_s: number | null;
  readonly through: Readonly<Record<string, number>>;
}

export interface Cache {
  readonly support: "yes" | "no" | "unknown";
  readonly short_profile: string | null;
  readonly long_profile: string | null;
  readonly profiles: Readonly<Record<string, CacheProfile>>;
  readonly regimes: Table<string | null>;
}

export interface ApiSpec {
  readonly effort_default: string | null;
  readonly effort_updates: boolean | null;
  readonly effort_levels: readonly string[] | null;
  readonly cache: {
    readonly implicit: CacheMode;
    readonly explicit: CacheMode;
  };
}

export interface CacheMode {
  readonly supported: boolean | null;
  readonly min_tokens: number | null;
  readonly max_breakpoints: number | null;
  readonly targets: readonly string[] | null;
}

export interface ControlSetting {
  readonly location: "header" | "body" | "query";
  readonly path: string;
  readonly scope: "request" | "content_block";
  readonly value: unknown;
}

export interface ControlOption {
  readonly value: string;
  readonly when: When;
  readonly settings: readonly ControlSetting[];
  readonly profile: string | null;
}

export interface Control {
  readonly support: "supported" | "unsupported" | "unknown";
  readonly default: Table<string | null>;
  readonly options: readonly ControlOption[] | null;
}

export interface Offer {
  readonly id: string;
  readonly entry: { readonly provider: string; readonly model: string } | null;
  readonly position: number;
  readonly name: string | null;
  readonly aliases: readonly string[];
  readonly variants: readonly string[];
  readonly input_modalities: readonly string[] | null;
  readonly output_modalities: readonly string[] | null;
  readonly reasoning: { readonly supported: boolean | null; readonly levels: readonly string[] | null } | null;
}

export interface Reading {
  readonly provider: string;
  readonly model: string;
  readonly name: string;
  readonly access: Access;
  readonly canonical_id: string | null;
  readonly entry: boolean;
  readonly offers: readonly Offer[];
  readonly pi: readonly { readonly provider: string; readonly sign_in: "api_key" | "login"; readonly model: string }[];
  readonly limits: {
    readonly context: number | null;
    readonly input_cap: number | null;
    readonly input_window: number | null;
    readonly max_output: number | null;
  };
  readonly limit_notes: {
    readonly input_window: { readonly source: string | null; readonly date: string | null; readonly at_least: boolean; readonly reason: string | null };
    readonly max_output: { readonly source: string | null; readonly date: string | null; readonly at_least: boolean; readonly reason: string | null };
  };
  readonly modalities: { readonly input: readonly string[] | null; readonly output: readonly string[] | null };
  readonly recommended_api: string | null;
  readonly apis: Readonly<Record<string, ApiSpec>>;
  readonly controls: {
    readonly "cache.retention": Control;
    readonly service_tier: Control;
  };
  readonly cache: Cache;
  readonly pricing: Pricing;
}

export interface ProviderReadings {
  readonly provider: string;
  readonly listing: { readonly basis: string; readonly listed_at: string | null } | null;
  readonly readings: readonly Reading[];
}

export interface AccountForecast {
  readonly gateway_protocol: 3;
  readonly account: string;
  readonly model: string;
  readonly answered: readonly Ref[];
  readonly expected: Ref | null;
  readonly adds: { readonly "cache.retention"?: ClaudeTtl } | null;
  readonly billing_mode: string | null;
}

export interface AnsweredAttempt {
  readonly gateway_protocol: 3;
  readonly request_id: string;
  readonly attempt_id: string;
  readonly account: string;
  readonly entry: Ref | null;
  readonly api: string | null;
  readonly billing_mode: string | null;
  readonly block_ttls: readonly (ClaudeTtl | null)[] | null;
  readonly write_tokens: { readonly "5m": number | null; readonly "1h": number | null } | null;
}
```

**Decode-time validation rules (matching `provimux-clean.md:83` and `site/src/core/v2/contract.ts`):**
- Reject missing required nullable fields (explicit `null` required; never coerce missing booleans/arrays to defaults).
- Reject non-finite, negative, or non-integer counts/limits (`limits.*` positive integer or `null`; `per` positive finite or `null`; rates finite nonnegative or `null`).
- Validate `When` keys strictly against the 10 executable keys (`billing_mode`, `api`, `service_tier`, `batch`, `context_tokens_gt`, `region`, `cache_hint`, `request_option`, `utc_window`, `date_range`), `utc_window` unique weekdays `1..7` and `0 <= start < end <= 1440`, `date_range` non-empty with `from < until` when both present, no duplicate predicates in a table, unconditional `{}` only last, and **no mutually exhaustive `batch` partition** (reject any table with both `batch: true` and `batch: false` sharing the same remaining scope without a scoped fallback, per `site/src/core/v2/contract.ts:61–65`).
- Validate `Reference` discriminated union (`known` requires `Ref`; `unknown` requires `ref: null` and enumerated `reason`), no dangling `cache.regimes` profile targets, unique `(provider, model)` refs per shard, exact `data.provider === requestedProvider`, and complete unique `0..N-1` `offers[].position` across the provider shard.
- **Ref splitting:** Always split a `Ref` (`provider/model`) on the **first** `/` only (model IDs can contain `/`, e.g. `openrouter/anthropic/claude-...`).
- **Shared DTO vs live gateway marker boundary:** The shared `AccountForecast` and `AnsweredAttempt` validators in `extensions/readings/types.ts` require `account` to be **any non-empty string** (matching `site/src/core/v2/contract.ts:136–140`, so opaque identifiers such as `"claude-account"` in `examples.json` decode directly without rewriting fixture values). Stricter live installation-marker validation (`/^[as]\.[a-z2-7]{20}$/`) is enforced **only at live gateway ingress and Keeper-pin boundaries** (§2.1, §2.2, §3.2).
- Display-only extra fields on `Meta` or `Reading` (e.g. `comparison`, `source_conflicts`, `client_drift`) are preserved untouched in the raw disk envelope and ignored by execution.

### 1.2 Ordered `When` Semantics, Evaluation, and Route Combination (`extensions/readings/select.ts`)

Ported directly from `site/src/core/v2/{rules,readings,entries,wire-facts,claude}.ts` (omitting publisher-only `compileTable`/`pruneDate`/`normalizeBatch`):

1. **Fact normalization (`normalizeFacts`):** Drop explicit `null`/`undefined` and invalid fact values to absent; preserve observed `false`, `0`, and `"none"`. Validate `at` as UTC RFC 3339 ending in `Z` with explicit seconds (`value[16] === ":"` per `site/src/core/v2/contract.ts:10`).
2. **Instant comparison (`instantKey`):** Split UTC instant at `.` and strip trailing fractional zeroes so arbitrary fractional precision compares lexicographically without millisecond/nanosecond truncation (`price()` returns `null` whenever `facts.at` is missing or `instantKey(facts.at) < instantKey(generatedAt)`). Never read `Date.now()` inside the selector.
3. **Ordered selection (`select`, `selectFrom`, `match`, `representatives`):**
   - Walk rows in wire order. A known-false conjunct immediately skips the row even if another conjunct is unknown.
   - If a reachable row has unknown conjuncts, select the first unknown fact in `RequestFacts` schema order (`billing_mode`, `api`, `service_tier`, `batch`, `region`, `cache_hint`, `request_option`, `input_tokens`, `at`), enumerate minimal representatives for the remaining suffix `table.slice(i)` (open strings: tested literals + one fresh `"_"` string; `request_option`: tested + one valid untested enum member; `batch`: `[false, true]`; `input_tokens`: `0` + each `context_tokens_gt + 1` preserving the `n < Number.MAX_SAFE_INTEGER` guard at `site/src/core/v2/rules.ts:84–85`; `at` in non-price selections: date intervals split at finite bounds × up to 7 days × minute `0` and window starts/ends `< 1440`), recurse with structural equality (`structuralKey`), and return `null` immediately on the first disagreeing outcome.
4. **Final wire-body fact normalization (`observeCacheBody`, matching `site/src/core/v2/wire-facts.ts:15–30`):**
   - When the final sent body is unavailable or non-object, return `{}` (leave facts absent).
   - For `reading.provider === "vercel"`: emit `{ request_option: body.caching === "auto" ? "caching:auto" : "caching:other", cache_hint: typeof body.cache_ttl === "string" && body.cache_ttl !== "" ? body.cache_ttl : "none" }`.
   - For `reading.provider === "openai" && facts.api === "responses"`: check block JSON pointer `/prompt_cache_breakpoint/ttl` before request JSON pointer `/prompt_cache_options/ttl`, emitting `{ cache_hint: nonEmptyString ?? "none" }`.
   - For all other providers: evaluate `reading.controls["cache.retention"].options ?? []` sorted by `settings.length` descending, matching the first option with `settings.length > 0`, `match(option.when, facts) === true`, and every `location === "body"` JSON-pointer setting strictly equal on `body` (`scope === "request"`) or `block` (`scope === "content_block"`), returning `{ cache_hint: observed?.value ?? "none" }`.
5. **Single-reading evaluation (`evaluateReading`):**
   - `profileId = unknownRewrite ? null : select(reading.cache.regimes, facts)`.
   - Four independent nullable USD/MTok text prices: `[input, output, cache_read, selected_write]`. Write rate looks up `card.cache_write[profileId]` when `profileId !== null`, falling back to `card.cache_write["*"]` **only when `profileId` is not an own key** (explicit `null` is decisive!); when `profileId === null`, only `card.cache_write["*"]` applies unless `unknownRewrite` is `true` (which forces `null`).
   - `rely_on_s`: `client !== null && Object.hasOwn(profile.through, client) ? profile.through[client] : profile.rely_on_s` (preserving `0` as a valid safe value; for Provimux routes `client = "agent+cliproxyapi"`).
   - `registration`: match lowest-`position` offer with `offer.entry === { provider, model }`, else lowest-`position` offer with `offer.id === model`. `input_kinds = offer?.input_modalities ?? reading.modalities.input`. `effort_levels = reading.apis[api]?.effort_levels ?? (offer?.reasoning?.supported === false ? [] : offer?.reasoning?.levels ?? null)`. `effort_default` and `effort_updates` come strictly from `reading.apis[api]` (`null` when `api` is absent/unknown).
6. **Claude write-bucket forecast precedence (`forecastClaudeBlock`, matching `site/src/core/v2/claude.ts:25–35` & `provimux/internal/provimux/readings/claude.go:44–63`):**
   - **Rule 1 (preserved explicit TTL wins first):** If `block.ttl` (`"5m"` or `"1h"`) is present **and** `block.preserved === true`, return `{ cache_hint: block.ttl, unknown_rewrite: false }` immediately — **even when `forecast.adds === null`!** A preserved explicit `5m` (or `1h`) TTL is NEVER discarded when `adds` is `null`.
   - **Rule 2 (unpreserved block or unknown gateway additions):** Else if `!block.preserved || forecast.adds === null`, return `{ unknown_rewrite: true }` (withholding forecast write price & lifetime).
   - **Rule 3 (gateway addition eligibility):** Let `addition = forecast.adds["cache.retention"]`. If `addition` is set and `block.eligible === null`, return `{ unknown_rewrite: true }`.
   - **Rule 4 (effective hint):** Return `{ cache_hint: addition && block.eligible ? addition : (block.client_default ?? "none"), unknown_rewrite: false }`.
7. **Conservative multi-account combination (`combineRoute`, per `provimux-clean.md:157` & `clean-api-contract.md:476–478`):**
   - Resolve candidates per gateway account row in priority order:
     - If `account.forecast === null` (undisclosed identity): push **one unknown candidate** (never drop the row!).
     - Else if `forecast.answered.length > 0`: evaluate each unique ref in `forecast.answered` (newest first) with that account's `adds` and `billing_mode`.
     - Else if `forecast.expected !== null`: evaluate `[forecast.expected]` with that account's `adds` and `billing_mode`.
     - Else: push **one unknown candidate**.
   - Two accounts resolving the same `Ref` remain two distinct candidates (because `adds` or `billing_mode` may differ).
   - For each candidate on Claude Messages (`api === "messages"`), evaluate the block via `forecastClaudeBlock(account.forecast, block)` using the exact 4-step precedence in item 6 above.
   - Combine across all candidates:
     - **Limits & lifetime (`input_window`, `max_output`, `rely_on_s`, `retention_s`):** minimum known value; `null` if any candidate is `null`.
     - **Capability lists (`effort_levels`, `input_kinds`):** intersect in first-candidate order; all explicitly `[]` → `[]`; any `null` or disjoint intersection → `null`. Project `input_kinds` down to `["text" | "image"]` (default `["text"]` if empty) **only at Pi model registration** via `piInput()` after candidate intersection.
     - **Price (whole-card comparison):** if any candidate has `price[0] === null` (`input`), route price is `[null, null, null, null]`. Otherwise sort candidates by: (1) `input` descending, (2) `output` descending (`null` last), (3) `ref` ascending by **true Unicode code point** (`compareCodePoints(a, b)` iterating code points via `codePointAt` / `[...str]`, NEVER UTF-16 `<`/`>` which orders `U+10000` before `U+E000`), (4) `cache_write` descending with `null` (unknown) **first** on tied ref, (5) candidate order. Keep the winning card and its `reference`; set pre-dispatch `billing` to the agreed value if all candidates share the same `billing`, else `null` (differing charge bases leave advance billing unknown).
     - **Scalars (`access`, `effort_updates`, `effort_default`, `service_tiers`):** require exact structural agreement across all candidates; any missing or differing value → `null`.
   - **Static Pi size thresholds (`priceSizeThresholds`):** collect all distinct `context_tokens_gt` values from `reading.pricing.rates.text` across reached entries, sorted ascending, for building Pi's static `cost.tiers[]`.

### 1.3 Offline Oracle Conformance Contract (`test/readings-oracle.test.ts`)

Pin `test/fixtures/examples.json` (raw 7,964,738 bytes; excluded from npm tarball via `package.json` `"files"`):
- Assert raw file SHA-256 equals `1dd9f9abdd5982848c42a9da0c39e0ea74bf5631688770bef1063aafdfc4c4a1` before parsing.
- Assert `contract_version === 2`, 45 providers matching `directory.providers`, **346** unique case IDs, and **585** total expected fields across all 21 `expect` keys (`access`, `billing`, `block_ttls`, `cache_read`, `cache_write`, `conditions`, `input`, `limits`, `output`, `output_kinds`, `price`, `recommended_api`, `reference`, `reference_ref`, `registration`, `rely_on_s`, `retention_s`, `settled_mode`, `withheld`, `write_tokens`, `write_usd`).
- Resolve the 4 inline alternate `snapshot` cases and 10 `snapshot_case` references using each alternate snapshot's exact `meta.generated_at` and provider shard.
- Feed every provider shard and all 8 fixture forecasts / 6 answering observations (keeping `"claude-account"` unmodified!) through the production decoder and `ReadingsCatalog` builder; exercise `observeCacheBody`, `forecastClaudeBlock`, `observeClaudeAnswer`, `settleClaudeWrite`, and `evaluateReading` directly.
- Assert cohort inventories: 167 `withheld-*`, 45 `included-*`, 36 `vercel-matrix-*` (`3600: 1`, `300: 28`, `null: 7`), all 6 answering observation cases.
- **Direct unit tests beyond the single-route corpus:** Add explicit tests for (a) `forecastClaudeBlock` with preserved explicit `"5m"` TTL + `adds: null` (must keep `cache_hint: "5m"`, `unknown_rewrite: false`, 300s retention, $10/MTok write rate on Fable), (b) `combineRoute` with `forecast: null` (undisclosed candidate), repeated refs across multiple accounts with distinct `adds`/`billing_mode`, tied cards with Unicode code-point `ref` comparison (`U+E000` vs `U+10000`) and unknown `cache_write` ranking first, and (c) `Ref` with embedded `/` in the model ID and `offers(provider)` distinguishing absent listing (`undefined`) from present empty listing (`[]`).
- **Hard gates:** zero skipped cases, zero unrecognized `expect` keys, zero injection of `expect` values into missing inputs, zero rewriting of fixture identifiers.

### 1.4 HTTP Client, ETag/304, Atomic Disk Cache, and Shared-First Coalescing (`extensions/readings/cache.ts`)

- **Cache path:** `<agentDir>/tmp/providers-dev-readings-v2.json` (dedicated v2 namespace — never reads or mutates legacy `providers-dev-data.json`, preserving rollback safety). Written atomically (`0700` parent dir, temp file `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`, `mode: 0o600`, `flag: "wx"`, `chmod(0o600)`, `renameSync`, unlink on error).
- **Single-generation disk format (`format: 1`):**
  ```ts
  export interface ReadingsDiskCache {
    readonly format: 1;
    readonly checked_at: Instant;
    readonly snapshot: Snapshot;
    readonly meta: { readonly etag: string | null; readonly body: Meta };
    readonly providers: Readonly<Record<string, { readonly etag: string | null; readonly body: One<ProviderReadings> }>>;
  }
  ```
- **`ReadingsCatalog` read-only interface:**
  - `readonly snapshot: Snapshot | null`
  - `readonly meta: Meta | null`
  - `readonly latest: boolean`
  - `hasProvider(provider: string): boolean` (true iff shard is loaded in this snapshot)
  - `isListedProvider(provider: string): boolean` (true iff `meta.directory.providers` includes `provider`)
  - `lookup(ref: Ref): Reading | undefined` (splits strictly on **first** `/`)
  - `offers(provider: string): readonly Offer[] | undefined` (returns `undefined` when provider/listing is absent vs `[]` when a listing is present with zero offers)
  - `piLookup(piProvider: string, signIn: "api_key" | "login", piModel: string): readonly Reading[]`
- **Refresh & coalescing lifecycle (`ReadingsClient`, one authoritative instance per canonical `agentDir`):**
  1. **Offline (`isPiOffline()`):** load validated disk cache once; return immutable `ReadingsCatalog` (empty catalog with `snapshot: null` on cold offline start). Zero HTTP requests.
  2. **Freshness check:** if a validated disk cache exists, `now - Date.parse(checked_at) < 24h` (skipped on explicit `/provimux-refresh`), and every requested provider present in `meta.directory.providers` is already in `cache.providers`, return the held `ReadingsCatalog` immediately (0 HTTP requests).
  3. **In-flight coalescing per `(canonicalAgentDir, generation)`:**
     - `ReadingsClient` maintains a single active `metaRound` promise and a `Map<string, Promise<One<ProviderReadings>>>` of in-flight shard fetches scoped to the active `generation = `${dataset_version}@${generated_at}``.
     - Concurrent callers (e.g. `pi-provimux` startup discovery and `pi-cache-keeper`'s `ensureReadingsProviders(["openai", "google"])`) awaiting the same `/api/v2/meta` round or the same `(generation, provider)` shard share the **exact same HTTP request Promise** — guaranteeing **at most 1 `GET /api/v2/meta` and 1 `GET /api/v2/readings/{provider}`** per generation across both extensions.
     - Incremental shard addition (`ensureProviders(extraProviders, { signal })`): when `meta` is already fresh for this generation and only new shards (e.g. direct Pi provider `google`) are missing from `cache.providers`, fetch **only** the missing shards listed in `meta.directory.providers` (0 duplicate `/meta` requests!), merge them atomically into the same-generation `ReadingsDiskCache` via the single serialized writer, and publish the new frozen `ReadingsCatalog`.
  4. **Conditional round:**
     - `GET /api/v2/meta` with `If-None-Match` when `meta.etag` is present (30s timeout, 16 MiB body cap). Reject non-2 contract versions, older `generated_at`, `generated_at > now + 24h`, or conflicting `dataset_version` at identical `generated_at`.
     - Compute `needed = (requestedProviders ∩ meta.directory.providers)` (verify each provider ID matches `/^[a-z0-9][a-z0-9._-]*$/` before encoding URL). Providers absent from `directory.providers` are known absent (zero 404 fetches).
     - If `/meta` returned `304` (same snapshot): fetch only missing providers in `needed` (keeping all already-cached same-generation providers in `cache.providers`).
     - If `/meta` returned a **new** `(dataset_version, generated_at)`: fetch all `needed` providers unconditionally (or with per-URL ETag only when generation matches). Do not retain stale shards from the previous generation in the new file!
     - **Generation skew retry:** if any shard returns a different `(dataset_version, generated_at)` than `/meta`, clear in-flight shard promises for the old generation and restart the round **once** from `/api/v2/meta` unconditionally.
     - **Atomic failure fallback:** if a promised provider returns 404/503/timeout/malformed JSON or skew persists after retry, keep the complete previous `ReadingsDiskCache` untouched, mark `latest: false` when `/meta` advertised a newer generation, and log one startup warning. Never mix two snapshots!
     - **Commit guard:** serialize disk writes per `canonicalAgentDir` and persist only if `!signal?.aborted && shouldCommit()`. If disk write fails, keep the previous file on disk and serve the valid in-memory `ReadingsCatalog` for this process.
- **Shared-first ownership with `pi-cache-keeper`:** When both `pi-provimux` and `pi-cache-keeper` run in the same `agentDir`, `pi-provimux`'s `ReadingsClient` is the **single shared readings owner** for BOTH gateway routes and direct Pi routes (`ProvimuxBridgeV3.getReadingsCatalog()` + `ensureReadingsProviders()`). Overlapping shards (such as `openai` used by both a Provimux model and a direct Pi OpenAI model) are resolved shared-first and coalesced on cold start in **either extension load order** (§3.2). Standalone `pi-cache-keeper` (when `pi-provimux` is absent) uses its own independent `ReadingsClient` and disk namespace (`<agentDir>/tmp/cache-keeper-readings-v2.json`).

---

## 2. Gateway Protocol 3 Client (`X-Provimux-Protocol: 3`) & Pi Completion Rule

### 2.1 Negotiated Model Discovery & `--api-key` Rebinding (`extensions/gateway.ts`)

At startup, `/login`, and `/provimux-refresh`, `loadMappedModels` runs two parallel requests against the gateway:
1. `GET {root}/v1/models?client_version=pi` (unnegotiated — returns Codex client metadata including `supports_decisions`, `visibility`, `display_name`).
2. `GET {root}/v1/models` with header **`X-Provimux-Protocol: 3`** (no `?include=accounts` or `?include=entries` query params):

| Gateway Response | Classification (`GatewayProtocolStatus`) | Behavior |
|---|---|---|
| HTTP `200` with `object === "list"`, `gateway_protocol === 3`, valid `data[]` | `{ supported: true, version: 3 }` | Strictly parse `accounts[]`: `{ provider, kind ("oauth"\|"apikey"\|"unknown"), priority (int), host (string\|null), forecast (AccountForecast\|null) }`. Preserve `forecast: null` rows in priority order so undisclosed routes remain ambiguous. Enable protocol-3 inference header & receipt stripping. |
| HTTP `406 Not Acceptable` | `{ supported: false, reason: "http_406" }` | Home mode or unsupported revision. Do **not** fail `/login` or startup; issue one unnegotiated `GET {root}/v1/models` for `owned_by` only (ignoring any `accounts`). Emit explicit startup warning; disable protocol-3 inference header; signal `keeperPinSupported: false` on bridge so Keeper withholds paid actions. |
| HTTP `200` without `gateway_protocol === 3` | `{ supported: false, reason: "not_protocol_3" }` | Plain CLIProxyAPI or older Provimux (`< v8.1.15-pmx.2`). Read `owned_by` only; ignore/discard any `accounts` (no contract-2 fallback!). Emit explicit startup warning; disable protocol-3 inference header; signal `keeperPinSupported: false` on bridge. |
| Network error / 5xx | `{ supported: false, reason: "unreachable" }` | Preserve existing fallback/error behavior (401 propagates via `fetchCodexModels`). |

**Two-tier DTO validation (resolving fixture vs live boundary):**
- **Shared DTO schema (`extensions/readings/types.ts`):**
  - `AccountForecast`: exact required keys `gateway_protocol: 3`, `account` non-empty string, `model` non-empty string, `answered: Ref[]`, `expected: Ref | null`, `adds: { "cache.retention"?: "5m" | "1h" } | null`, `billing_mode: string | null`.
  - `AnsweredAttempt`: exact required keys `gateway_protocol: 3`, `request_id` non-empty string, `attempt_id` non-empty string, `account` non-empty string, `entry: Ref | null`, `api: string | null`, `billing_mode: string | null`, `block_ttls: Array<"5m" | "1h" | null> | null`, `write_tokens: { "5m": number | null, "1h": number | null } | null`.
- **Live gateway & Keeper-pin boundary enforcement (`extensions/gateway.ts`, `extensions/protocol3-transport.ts`, `extensions/bridge.ts`):**
  - In addition to the shared DTO schema, live gateway ingress (`GET /v1/models` `accounts[].forecast.account`, live HTTP/SSE/WS `AnsweredAttempt.account`) and Keeper pin construction enforce the installation-marker format **`/^[as]\.[a-z2-7]{20}$/`** (matching shipped Go `sdk/cliproxy/auth/provimux_account_marker.go:71–81`). A live gateway forecast or receipt with a malformed account marker is rejected at the live boundary (never trusted for routing or pinning).

**Runtime `--api-key` capture & caller-specific forecast rebinding:**
- Pi applies CLI `--api-key` after extension factories finish loading and before `session_start`. Because protocol-3 `GET /v1/models` scopes `accounts[].forecast.answered[]` (and potentially capability access) to the authenticated caller key (`provimux/sdk/api/handlers/openai/openai_models_entries.go:53,76`), startup discovery performed under the configured/saved `initialKey` is **not valid for a different caller key**.
- On `session_start`, `pi-provimux` checks `ctx.modelRegistry.getProviderAuthStatus(PROVIDER_ID)` once per `ProcessStart` (coalesced on `startState.requestKeyReady`):
  1. If `status.source === "runtime"` and `runtimeKey` resolves to a non-empty key different from `initialKey`:
     - Immediately update `startState.record.connection.apiKey = runtimeKey` (applied identically to chat adapters, `oauth.getApiKey()`, Codemode `openai-decisions` classifier, and `bridge.getCapabilities().getAuthHeaders()`).
     - **Fail-closed invalidation first:** synchronously clear `initialKey`-scoped `sources`/`modelRoutes` (`answered[]`, `expected`, `adds`, `billing_mode`) and set `protocol = { supported: false, reason: "rebind_pending" }` (`keeperPinSupported = false`) so no caller or bridge consumer can observe `initialKey`'s `answered[]` under `runtimeKey`.
     - If `!offline`: issue **one** bounded protocol-3 `GET {root}/v1/models` with `X-Provimux-Protocol: 3` and `Authorization: Bearer ${runtimeKey}` (reusing the held `ReadingsCatalog` without re-fetching `providers.dev`; if the rebound response introduces a new provider shard not yet in `ReadingsCatalog`, fetch only that missing shard via `ReadingsClient.ensureProviders`).
       - On valid HTTP `200` + `gateway_protocol: 3`: install the `runtimeKey`-scoped `sources`, `modelRoutes`, and `protocol = { supported: true, version: 3 }`, refresh `warm-guard`/`settle`/`bridge` views, and notify `bridge.onStartupUpdate()` listeners (registered Pi chat models remain load-at-start stable; `provimux.json` and `auth.json` are untouched).
       - On HTTP `406`, non-protocol-3, `401`/network error, or `offline === true`: **stay fail-closed** — keep `initialKey` forecasts cleared, set `protocol = { supported: false, reason: "http_406" | "not_protocol_3" | "unreachable" | "offline_key_changed" }`, disable `X-Provimux-Protocol: 3` on inference requests, set `keeperPinSupported = false`, and notify `bridge.onStartupUpdate()`.
  2. `session_start` awaits `startState.requestKeyReady` before returning so the first turn and any Keeper action always observe the rebound (or fail-closed invalidated) caller state.

### 2.2 Inference Transport, Keeper-Pin Ownership, Fail-Closed Correlation & Scoped Codex Sockets (`extensions/protocol3-transport.ts`, `extensions/codex-stream.ts`)

Verified directly against `@earendil-works/pi-ai@1.8.0`:
- `anthropic-messages.js:440` drops any SSE event whose `event:` is not in `ANTHROPIC_MESSAGE_EVENTS`, so `event: provimux.answered_attempt` **cannot** be observed via `onProviderStreamEvent` — it must be intercepted at the HTTP `options.fetch` boundary.
- All three HTTP adapters (`anthropic-messages`, `openai-responses`, `openai-codex-responses` SSE fallback) honor `options.fetch` and `options.headers`, and `openai-codex-responses.js:192` passes `options.headers` onto the WebSocket upgrade handshake.

**Transport rules:**
1. **Explicit Keeper-pin fetch ownership & wrapper order (checked BEFORE `createProtocol3Fetch`):**
   - Because `pi-cache-keeper` constructs `X-Provimux-Keeper-Pin` and rewrites the target URL to `/v1/provimux/keeper/messages` inside its own **inner** final-fetch gate (`pi-cache-keeper/index.ts:2356,2899,3060`, `keeper-pin.md:97–100`), an outer protocol-3 wrapper inspecting headers before calling Keeper's inner fetch would misclassify the send, inject `X-Provimux-Protocol: 3`, and cause Go (`provimux_keeper_messages.go:130,180–185`) to emit an ordinary sideband receipt on a guarded call!
   - **Primary ownership boundary (`runtime.apiWraps` ↔ `bridge.registerKeeperFetch`):**
     - `ProvimuxBridgeV3` exposes `registerKeeperFetch(fetchFn, mode)` where `mode` is `"guarded_messages"` (for Claude `/v1/provimux/keeper/messages` + `X-Provimux-Keeper-Pin`) or `"unpinned_responses"` (for eligible HTTP `openai-responses` warming per `keeper-pin.md:95`). Registrations live in an instance-scoped `WeakMap<typeof fetch, KeeperFetchMode>` owned by the bridge (zero globals).
     - At `runtime.apiWraps` entry (BEFORE constructing an `AttemptTracker` or calling `createProtocol3Fetch`):
       - If `options?.fetch` is registered as `"guarded_messages"` **OR** `model.baseUrl` targets `endpoints.keeperMessagesUrl`: **completely bypass** `createProtocol3Fetch`, `AttemptTracker`, `settle.ts`, `warm-guard.ts`, `answered-footer.ts`, and `onConfirmedTurnOutcome`. Apply only the startup-pinned `apiKey` (unless Keeper already attached `getAuthHeaders()`) and forward directly to Pi's adapter with Keeper's `options.fetch` intact. Keeper owns the **single physical POST** (`maxRetries: 0`, redirect refusal, local `412` + reserved JSON refusal inspection, and native `message_stop` / non-stream `provimux_account` verification via `onProviderStreamEvent` / parsed Message) with **zero** `X-Provimux-Protocol: 3` header and **zero** ordinary receipt publications!
       - If `options?.fetch` is registered as `"unpinned_responses"` (eligible HTTP `openai-responses` warming): run `createProtocol3Fetch` only when `protocol.supported === true` so sideband receipts strip cleanly before Pi's SDK parser sees them, tag the tracker internally as `"keeper_paid"` (emits **zero** `onConfirmedTurnOutcome` events of either `"ordinary"` or `"builtin_warm"` kind so a paid action can never overwrite or invalidate Keeper's last ordinary answer), and preserve Keeper's inner final-fetch gate.
       - Direct non-Provimux providers lack `model[runtime.modelBindingKey]` and pass straight through `runtime.apiWraps` untouched.
   - **Defense-in-depth inside `createProtocol3Fetch`:** even for unregistered fetches, if the outbound URL pathname ends with `/v1/provimux/keeper/messages` or headers carry `X-Provimux-Keeper-Pin`, `createProtocol3Fetch` passes directly through without adding `X-Provimux-Protocol: 3` and marks the tracker bypassed (zero ordinary publications).
2. **Outbound negotiation for ordinary & built-in warm traffic (`protocol.supported === true`):**
   - HTTP adapters: `createProtocol3Fetch(options?.fetch, tracker)` clones outbound `Headers` and sets `X-Provimux-Protocol: 3` (leaving caller request body bytes completely untouched).
   - WebSocket (`provimux-codex-responses`): add `X-Provimux-Protocol: 3` to `options.headers` so it rides on the WebSocket upgrade handshake and any SSE fallback.
   - Classify each invocation's `TurnOperationKind` at dispatch: Pi's built-in cache warmer (`maxTokens === 1 && disableContinuation === true`) is `"builtin_warm"`; all other user/agent turns are `"ordinary"`.
3. **HTTP SSE stripping (`createSseReceiptStripper`):**
   - On HTTP 2xx `text/event-stream` responses, pipe `response.body` through a `TransformStream<Uint8Array, Uint8Array>` that buffers raw bytes up to each SSE event delimiter (`\n\n` or `\r\n\r\n`).
   - When an event has `event: provimux.answered_attempt`: join `data:` lines, validate `AnsweredAttempt` + live marker regex, pass it to `tracker.onProvisionalReceipt(receipt)`, and **drop the frame completely** before Pi's SDK SSE parser sees it.
   - Forward every other SSE frame **byte-for-byte unchanged**. On EOF without delimiter, flush remaining non-receipt bytes untouched without fabricating completion.
   - Construct the wrapped `Response` with cloned headers minus `content-length` and `content-encoding` (since Node `fetch` already decompressed `response.body`).
4. **Non-stream JSON stripping:**
   - On HTTP 2xx `application/json` responses, read body text. Fast-path: if `provimux_answered_attempt` is absent, pass original text untouched. Otherwise parse JSON, validate & extract `obj.provimux_answered_attempt` into `tracker.onProvisionalReceipt(receipt)`, delete only `provimux_answered_attempt`, mark `tracker.onNonStreamJsonBodyComplete()`, and return a clean `Response` (cloned headers minus `content-length`/`content-encoding`).
5. **WebSocket stripping & authenticated per-instance socket isolation (`codex-stream.ts` + `codex-loader.ts`):**
   - **Per-instance socket partition key (resolving cross-folder socket reuse):**
     - Keep `extractAccountId(token)` returning the JWT `chatgpt_account_id` (or `""` for plain gateway API keys) **only** for the optional `chatgpt-account-id` wire header (preserving byte-identical wire headers: plain API keys still omit `chatgpt-account-id`, and wire `session-id` / `x-client-request-id` / `prompt_cache_key` remain the untouched saved `codexSessionId`).
     - Compute a non-empty authenticated internal partition key for every Codex invocation:
       ```ts
       partitionKey = `pmx:${instanceId}:${sha256(JSON.stringify([canonicalAgentDir, resolveCodexWebSocketUrl(model.baseUrl), effectiveApiKey, jwtAccountId])).slice(0, 32)}`;
       scopedSessionKey = cacheSessionId ? `${partitionKey}\0${cacheSessionId}` : undefined;
       ```
     - Patch `openai-codex-responses.js` so ALL THREE module-level state structures (`websocketSessionCache`, `websocketSseFallbackSessions`, `websocketDebugStats`) — plus `entry.continuation` (`previous_response_id`, `lastRequestBody`, `lastResponseItems`) — key strictly by `scopedSessionKey` / `partitionKey`, NEVER bare `(cacheSessionId, "")`!
     - **Strictly scoped shutdown & close:** Expose `closeScopedCodexWebSocketSessions(instancePrefix, sessionId?)` closing and deleting **only** entries whose key matches `pmx:${instanceId}:` (and matching `\0${sessionId}` when `sessionId` is supplied).
       - `session_shutdown` of instance A calls `closeScopedCodexWebSocketSessions(instanceA.id)` — **never** closing instance B's live sockets!
       - `/provimux-route release` and `auto-compact.ts` call `closeScopedCodexWebSocketSessions(instanceA.id, sessionId)` — leaving instance B's socket with an identical copied `sessionId` open and reusable!
       - Omit/remove the generated module's call to Pi's process-global `registerSessionResourceCleanup(closeOpenAICodexWebSocketSessions)` (`openai-codex-responses.js:732`) so global session cleanup by bare `sessionId` cannot evict another folder's socket; each instance cleans up its own partition deterministically on `session_shutdown`.
   - **WS protocol-3 framing (`patchCodexSource`):**
     - Pass a per-invocation internal hook callback into the patched `parseWebSocket` (zero `Symbol.for` / `globalThis` needed).
     - Immediately after `JSON.parse(text)`:
       - If `parsed.type === "provimux.answered_attempt"`: pass `parsed.data` to `tracker.onProvisionalReceipt(parsed.data)` and **return without pushing to `queue`** (never reaches `mapCodexEvents`, `onProviderStreamEvent`, or `processResponsesStream`).
       - If `parsed.type === "response.created"`: call `tracker.onWsTurnStart({ requestId: parsed.provimux_request_id, authHeader: extractWsAuth(parsed) })` (which atomically resets prior-turn state and rejects any `requestId` previously seen on this socket), then **`delete parsed.provimux_request_id`** before pushing the clean native frame to `queue`.
       - On `response.failed`, `response.incomplete`, `error`, WS close prior to `response.completed`/`response.done`, or WS→SSE fallback: call `tracker.onAttemptReset()` so any provisional receipt and turn ID from the failed WS attempt are cleared before any retry or SSE fallback starts.
6. **Fail-closed concurrent turn & multi-session correlation:**
   - Each adapter invocation creates a dedicated `AttemptTracker` bound to `(instanceId, canonicalAgentDir, sessionId, modelId, operation)`.
   - On every physical attempt start (`onHttpAttemptStart` on each HTTP response, or `onWsTurnStart` / WS→SSE fallback), atomically reset `{ currentRequestId: null, provisional: null, provisionalConflicted: false, terminalSeen: false, authHeader: null }` together so state from any prior retry or failed WS turn can never leak into a successor attempt.
   - Bind `currentRequestId` ONLY to a present, trimmed non-empty string (`response.headers.get("x-provimux-request-id")?.trim() || null` on HTTP; `typeof parsed.provimux_request_id === "string" ? parsed.provimux_request_id.trim() || null : null` on WS `response.created`). On a persistent WS socket, track `seenTurnRequestIds: Set<string>` per socket so a later turn cannot replay an earlier turn's `request_id`. If a second conflicting `response.created.provimux_request_id` arrives on the same attempt, invalidate (`currentRequestId = null; provisional = null; provisionalConflicted = true`).
   - **`tracker.onProvisionalReceipt(raw)` fails strictly CLOSED:**
     - Validate `raw` against the closed `AnsweredAttempt` schema **and** live installation-marker regex `/^[as]\.[a-z2-7]{20}$/` for `receipt.account`.
     - **REQUIRE `currentRequestId !== null && currentRequestId.length > 0 && receipt.request_id === currentRequestId`.**
     - Missing/empty `currentRequestId` (e.g., stripped HTTP `X-Provimux-Request-Id` header or WS turn lacking a usable `response.created.provimux_request_id`) OR mismatched `receipt.request_id !== currentRequestId` **MUST discard the receipt immediately** (`invalidReason = "uncorrelated"`).
     - **Duplicate receipts on the same attempt:** exact structural equality to the existing `provisional` is an idempotent no-op; any differing duplicate sets `provisionalConflicted = true; provisional = null` (fail closed for the attempt, `invalidReason = "invalid_receipt"`).

### 2.3 The Pi Completion Rule (`provimux-clean.md:167`)

Every sideband `AnsweredAttempt` receipt is strictly **provisional** until the originating Pi adapter invocation finishes cleanly.

```mermaid
stateDiagram-v2
    [*] --> Dispatched: onAttemptStart (reset requestId/provisional/terminal)
    Dispatched --> Correlated: Present non-empty X-Provimux-Request-Id or WS response.created.provimux_request_id
    Correlated --> Provisional: Valid provimux.answered_attempt matching currentRequestId (live marker valid)
    Provisional --> TerminalSeen: Matching native terminal event (message_stop / response.completed / JSON complete)
    Dispatched --> TerminalUnattributed: Native terminal without correlated receipt
    Correlated --> TerminalUnattributed: Native terminal without valid matching receipt
    TerminalSeen --> CommittedAttributed: stream.result() resolves, !aborted, stopReason not error/aborted (COMMIT ONCE)
    TerminalUnattributed --> CommittedUnattributed: stream.result() resolves, !aborted, stopReason not error/aborted (ordinary -> INVALIDATE A)
    Correlated --> Dispatched: Retry or WS->SSE fallback (full reset!)
    Provisional --> Dispatched: Retry or WS->SSE fallback (clears provisional!)
    Provisional --> Discarded: SSE EOF / WS close before terminal / abort / SDK error / conflicting duplicate
    TerminalSeen --> Discarded: SDK error after terminal callback / abort / error stopReason
    TerminalUnattributed --> Discarded: SDK error / abort / error stopReason
    CommittedAttributed --> [*]
    CommittedUnattributed --> [*]
    Discarded --> [*]
```

**Five mandatory gates before emitting a confirmed attributed receipt (`committed = true`):**
1. Validated `provisional: AnsweredAttempt` present, bound to a **present, non-empty, matching** server `currentRequestId`, live account marker valid, and `provisionalConflicted === false`.
2. Matching successful native terminal event observed on **this same attempt**:
   - Anthropic Messages SSE: `event.type === "message_stop"` via chained `onProviderStreamEvent`.
   - OpenAI Responses SSE / Codex WS & SSE: `event.type === "response.completed"` (or `"response.done"`) with `response.status` not `"failed"`, `"incomplete"`, or `"cancelled"`.
   - Non-stream JSON: complete parsed JSON body returned cleanly from `fetch`.
3. `options?.signal?.aborted !== true`.
4. Pi adapter `stream.result()` (or non-stream promise) resolved without throwing (catches `ProviderStreamEventCallbackError` or any SDK post-terminal exception).
5. Resolved `AssistantMessage.stopReason` is neither `"error"` nor `"aborted"`.

**Three mutually exclusive completion outcomes (exact-once per non-bypassed invocation):**
1. **Attributed commit (gates 1–5 all pass):**
   - Attach `ConfirmedAttempt` to the resolved `AssistantMessage` under a non-global instance-local `Symbol` (survives `{ ...message }` shallow copies in `message_end`, omitted by `JSON.stringify`).
   - Deliver synchronously/once to `settle.ts`, `warm-guard.ts`, `answered-footer.ts`, and `bridge.ts` (`onConfirmedTurnOutcome` with `{ kind: "attributed", operation, receipt, settlement, ... }`).
2. **Unattributed ordinary completion (gates 2–5 pass, gate 1 fails, `operation === "ordinary"`):**
   - Emit `{ kind: "unattributed_ordinary", operation: "ordinary", reason: "no_receipt" | "uncorrelated" | "invalid_receipt" | "protocol_unnegotiated", ... }` once to `bridge.ts` (and mark `settle.ts` / `answered-footer.ts` as unattributed).
   - Keeper **immediately clears any prior proven ordinary answer A's pin eligibility** (never borrowing an older answer, per `keeper-pin.md:97,110`) **without advancing its cache clock**.
   - Never fires for `operation === "builtin_warm"`, `operation === "keeper_paid"`, or bypassed guarded Keeper sends!
3. **Discard (any of gates 2–5 fails — SSE EOF without terminal, WS disconnect after sideband, post-terminal SDK throw, abort, or error `stopReason`):**
   - Drop `provisional`. Emit **zero** `onConfirmedTurnOutcome` events of either kind (Keeper never advances its cache clock or accepts a cached summary), never mark `warm-guard` as proven, keep Pi's reported usage or unknown cost.

### 2.4 Model Registration, Regime `settle.ts`, `thinking-levels.ts`, and `warm-guard.ts`

1. **Model Registration (`extensions/model-map.ts`):**
   - Uses `combineRoute()` over protocol-3 `accounts[]` and startup `ReadingsCatalog` at startup UTC `now`.
   - Maps `limits.input_window` → `contextWindow` (`0` when `null`), `limits.max_output` → `maxTokens` (`0` + `compat.supportsMaxOutputTokens: false` when `null`). Never clamps `maxTokens` to `contextWindow`.
   - Intersects `input_kinds` across candidates first, then projects via `piInput()` to `Array<"text" | "image">` (default `["text"]`).
   - Maps `effort_levels` (API-specific with matching-offer `reasoning` fallback), `effort_default` → `reasoningDefault`, `effort_updates` → `compat.supportsMidConvoEffort`, and `controls.service_tier` → `serviceTiers` (`"priority" | "ultrafast"`).
   - Builds Pi static `cost` and `cost.tiers[]` from `priceSizeThresholds` (`context_tokens_gt`), evaluating standard and each supported service tier. Drops legacy `nextPriceChange` and `105.0.15` effort migration code.
   - **Startup pinning (verified against `2ac8f39` and `669916d`):**
     - `oauth.getApiKey()` returns `startRecord(canonicalAgentDir)?.connection?.apiKey ?? ""`.
     - `oauth.modifyModels` remains **omitted** (as established in `2ac8f39` and verified against `@earendil-works/pi-coding-agent@1.8.0` `provider-composer.js:359` so a second `/login` never re-projects a new URL onto in-memory models; startup `baseUrl`s are baked into each registered model and reinforced by `withStartConnection`).
     - Codemode `openai-decisions` classifier wraps `builtinProviders().find("openai").classify` with `requestKey()` pinned to `startRecord(canonicalAgentDir)?.connection?.apiKey` (including `--api-key` captured once on `session_start`).
     - **Zero extension writes to `auth.json`:** `pi-provimux` never reads or writes `auth.json` (measured separately from Pi 1.8.0's own creation of an empty `{}` `auth.json` in a cold folder, verified on a seeded `auth.json` via unchanged bytes/mtime/inode).
2. **Regime-Aware Cost Settlement (`extensions/settle.ts`):**
   - Runs in `message_end` when `ConfirmedAttempt` is attached (strictly post-completion!).
   - Constructs actual `RequestFacts` strictly from observed/confirmed evidence `(receipt, sentBody, sentBlock, dispatchAt, usage)` — never fabricating unproven defaults:
     - `at: dispatchAt` (UTC; priced only when `instantKey(dispatchAt) >= instantKey(snapshot.generated_at)`).
     - `api: receipt.api ?? undefined` (uses the receipt's actual upstream backend API **only** — matching `site/src/core/v2/claude.ts:57–61` and `provimux-clean.md:157`; never backfills a null `receipt.api` from an inferred frontend API!).
     - `billing_mode: receipt.billing_mode ?? undefined` (never falls back to forecast mode when receipt `billing_mode` is `null`!).
     - `service_tier`: confirmed/sent effective tier (`"standard"` when standard request was confirmed/sent without a tier override; `"priority"` / `"ultrafast"` when confirmed; unknown/auto left `undefined`).
     - `batch: false` (interactive non-batch Pi inference).
     - `region`: **set only when established/observed; absent or unknown `region` MUST remain `undefined`** (NEVER coerced to `"global"`, so Vertex regional/global/unknown cases stay accurately unknown!).
     - `cache_hint` & `request_option`: normalized from the actual final sent request body/block via `observeCacheBody(reading, baseFacts, sentBody, sentBlock)` (matching `site/src/core/v2/wire-facts.ts:15–30`, including Vercel `caching`/`cache_ttl`, OpenAI Responses `/prompt_cache_breakpoint/ttl` before `/prompt_cache_options/ttl`, and provider `controls["cache.retention"].options` JSON-pointer rules — never reading a fabricated `sentPayload.request_option` field).
     - `input_tokens: usage.input + usage.cacheRead + usage.cacheWrite` (counted once — selects `>272K` / `>200K` / `>100K` / `>32K` brackets via `When.context_tokens_gt`, UTC peak/off-peak windows via `When.utc_window`, dated transitions via `When.date_range`).
   - **Claude multi-bucket cache writes:** uses `settleClaudeWrite` over `receipt.block_ttls`, `receipt.write_tokens`, and `usage.cacheWrite`:
     - Single all-equal non-null TTL + known total materializes `{ "5m": total, "1h": 0 }` (or vice versa) when consistent with any reported split.
     - Mixed or unknown `block_ttls` without a valid split marks `writeUnknown = true` (`cacheWrite` cost `0`, footer warns `"price unknown"`).
     - Prices each nonzero bucket independently at its TTL rate and sums.
   - **Billing vs reference valuation:** `pricing.rates.text` already holds charged tariffs for `per_use` (API keys, Claude `usage_credits`, Devin/Copilot own tariffs) and materialized API-equivalent tariffs for `included` with a known `reference` (keeping Pi's session cost display consistent with API list comparison while surfacing exact `billing: "included" | "per_use" | null` and `reference` on the bridge for `pi-cache-keeper`!). Unpriced `included` (45 `included-*` models with unknown reference) or missing/null `receipt.entry` yields `ZERO_COST` and `priceUnknown = true`.
3. **`thinking-levels.ts` and `codex-stream.ts`:**
   - Preserve CLI `--thinking` / `--model:level` / `--models` refusal guard, `withSupportedLevel`, `withSupportedEfforts`, and Codex WS `reshapeConfigurationUpdates` effort-carry with unchanged ordinary request bodies.
4. **`warm-guard.ts` and `lifetimes.ts`:**
   - `lifetimes.ts` evaluates `cache.regimes` + `through["agent+cliproxyapi"] ?? rely_on_s` via `evaluateReading` and `forecastClaudeBlock`.
   - `warm-guard.ts` consumes confirmed `ConfirmedAttempt` (both ordinary turns and Pi's `maxTokens: 1, disableContinuation: true` refreshes), using `receipt.account`, `receipt.entry`, `receipt.write_tokens`, and `receipt.block_ttls` directly — removing all raw SSE `message_start`/`message_delta` split scraping and `OBSERVERS_KEY` global tracking.

---

## 3. Single Versioned Typed Bridge Contract (`extensions/bridge.ts`)

### 3.1 Audit of Retired Channels (`669916d` ↔ `pi-cache-keeper` `f48448c`)

| Legacy Channel / Hook | Producers / Consumers Today | Defect Eliminated |
|---|---|---|
| `model-upstreams:request` | Keeper `index.ts:2711,3546` → `upstreams.ts:767` | Replaced by single handshake channel. |
| `model-upstreams` | `upstreams.ts:854` → Keeper `index.ts:2820` | Carried contract-2 `AccountRow` (`addsStated`, no `billing_mode`, no `ReadingsCatalog`); forced Keeper to duplicate `providers.dev` fetches and disk writes. |
| `model-upstreams:answered-entry` | `upstreams.ts:796` → Keeper `index.ts:2845` | Fragile two-event ordering via mutable `namedNext` variable; raced under concurrent turns. |
| `model-upstreams:answered` | `upstreams.ts:800` → Keeper `index.ts:2849` | Fired on **first stream event** (`provider_stream_event`) before completion — violated Pi completion rule! |

### 3.2 `provimux:bridge:v3` Contract (`extensions/bridge.ts`)

**One** versioned `pi.events` channel (`"provimux:bridge:v3"`), **zero** `globalThis` registry for the bridge itself.

**Shared-bus safety (verified against Pi 1.8.0 `resource-loader.js:262`):**
Because `DefaultResourceLoader` permits callers to supply a **shared** `EventBus` across multiple SDK instances (`options.eventBus`), `pi-provimux` NEVER assumes `pi.events` is private. Every handshake message (`discover` and `ready`) carries both canonicalized `agentDir` and optional `instanceScope` (`ProvimuxExtensionOptions.instanceScope`). `pi-provimux` replies ONLY when `msg.agentDir === this.agentDir` AND `(msg.instanceScope ?? undefined) === (this.instanceScope ?? undefined)` — preventing capability/auth-header leakage even on a shared bus.

**Order-independent handshake + shared-first cold-read coalescing (zero duplicate fetches in either load order):**
- **`pi-provimux` loads first:** immediately subscribes to `pi.events.on("provimux:bridge:v3", ...)` and emits `{ kind: "ready", version: 3, agentDir, instanceScope, bridge }` as soon as `startState.starting` is claimed (before cold `providers.dev` HTTP completes!). When `pi-cache-keeper` emits `discover`, `pi-provimux` synchronously calls `reply(bridge)`.
- **`pi-cache-keeper` loads first:** emits `discover` (no reply yet), subscribes to `pi.events.on("provimux:bridge:v3", ...)`, and **defers any cold network `providers.dev` fetch until `session_start`** (after Pi 1.8.0 finishes running all extension factories in `resourceLoader.reload()`). When `pi-provimux` loads next, its `"ready"` delivery hands Keeper the live `ProvimuxBridgeV3` before Keeper's first `session_start` lookup!
- **Shared-first lookup & coalesced cold reads (gateway + direct Pi providers):**
  - Whenever `bridge` is attached, `pi-cache-keeper` resolves **every** needed provider shard — both Provimux gateway routes AND direct Pi routes (e.g. direct `openai`, `anthropic`, `google`) — through `bridge.getReadingsCatalog()` first.
  - Overlapping shards (e.g. `openai` needed by both a Provimux model and a direct Pi OpenAI model) hit the already-loaded or in-flight `(canonicalAgentDir, generation)` promise inside `pi-provimux`'s `ReadingsClient` — **1 `GET /api/v2/meta`, 1 `GET /api/v2/readings/openai`, 1 atomic disk write (`providers-dev-readings-v2.json`), 0 duplicate fetches** in either load order!
  - Uncovered direct-only shards (e.g. `google`) are requested through `bridge.ensureReadingsProviders(missingProviders, { signal })`, which fetches **only** the missing shards into the same generation-consistent `ReadingsCatalog` without re-fetching `/api/v2/meta`.
  - If a custom harness delivers `"ready"` late while standalone Keeper already started a cold fetch, Keeper aborts/replaces its standalone fetch and switches to `bridge.ensureReadingsProviders(...)`.
- **Standalone `pi-cache-keeper` (without `pi-provimux`):** neither reply nor `"ready"` arrives before `session_start`; Keeper runs standalone using its own `ReadingsClient` and `<agentDir>/tmp/cache-keeper-readings-v2.json` with zero runtime dependency on `pi-provimux`.
- **Shutdown / `/reload`:** `pi-provimux` disposes the bridge on `session_shutdown` (clearing listeners, unregistering Keeper fetches, and ignoring late calls so disposed `pi` instances never throw).

```ts
export const PROVIMUX_BRIDGE_CHANNEL = "provimux:bridge:v3" as const;
export const PROVIMUX_BRIDGE_VERSION = 3 as const;

export type GatewayProtocolStatus =
  | { readonly supported: true; readonly version: 3 }
  | {
      readonly supported: false;
      readonly reason:
        | "http_406"
        | "not_protocol_3"
        | "offline_no_protocol_3"
        | "offline_key_changed"
        | "rebind_pending"
        | "unreachable"
        | "not_configured";
    };

export interface GatewayAccountView {
  readonly provider: string;
  readonly kind: "oauth" | "apikey" | "unknown";
  readonly priority: number;
  readonly host: string | null;
  /** Closed AccountForecast DTO (live marker validated), or null when disclosure is withheld (never dropped). */
  readonly forecast: AccountForecast | null;
}

export interface ModelRouteView {
  readonly modelId: string;
  readonly ownedBy: string | null;
  readonly accounts: readonly GatewayAccountView[];
  readonly registeredApi: string;
}

export interface GatewayCapabilities {
  readonly protocol: GatewayProtocolStatus;
  /** True only when protocol 3 succeeded for the effective caller key on a local-account gateway. */
  readonly keeperPinSupported: boolean;
  readonly sessionRouteSupported: boolean;
  readonly endpoints: {
    readonly rootOrigin: string;
    readonly messagesBaseUrl: string;
    readonly responsesBaseUrl: string;
    readonly inferenceBaseUrl: string;
    readonly keeperMessagesUrl: string;
  } | null;
  /** Startup-pinned (or --api-key rebound) Authorization header for this agentDir only. */
  getAuthHeaders(): { readonly Authorization: string } | null;
}

export type TurnOperationKind = "ordinary" | "builtin_warm";
export type KeeperFetchMode = "guarded_messages" | "unpinned_responses";

export interface ConfirmedTurnBase {
  readonly version: 3;
  readonly agentDir: string;
  readonly instanceScope?: string;
  readonly sessionId: string | undefined;
  readonly providerId: "provimux";
  readonly modelId: string;
  readonly registeredApi: string;
  readonly operation: TurnOperationKind;
  readonly dispatchAt: Instant;
  readonly completedAt: Instant;
  readonly sentFacts: Readonly<Partial<RequestFacts>>;
  readonly usage: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
  };
}

export type ConfirmedTurnOutcomeEvent =
  | (ConfirmedTurnBase & {
      readonly kind: "attributed";
      /** Strictly post-completion closed AnsweredAttempt DTO (Pi completion rule + fail-closed turn correlation). */
      readonly receipt: AnsweredAttempt;
      readonly settlement: {
        readonly billing: Billing;
        readonly reference: Reference | null;
        readonly writeUsd: number | null;
        readonly totalUsd: number | null;
        readonly priceUnknown: boolean;
      };
    })
  | (ConfirmedTurnBase & {
      readonly kind: "unattributed_ordinary";
      readonly operation: "ordinary";
      /** Completed ordinary turn without a valid correlated receipt: Keeper MUST clear prior proven answer A without advancing clock. */
      readonly reason: "no_receipt" | "uncorrelated" | "invalid_receipt" | "protocol_unnegotiated";
    });

export interface WarmGuardView {
  isAccountMarkedAgainst(account: string): boolean;
  getDeclaredLifetimes(modelId: string): DeclaredLifetimes | undefined;
  /** Allows pi-cache-keeper to coordinate paid-action ownership with built-in Pi warm-guard. */
  setKeeperActive(active: boolean): void;
}

export interface ProvimuxBridgeV3 {
  readonly version: 3;
  readonly providerId: "provimux";
  readonly agentDir: string;
  readonly instanceScope?: string;
  getReadingsCatalog(): ReadingsCatalog;
  /** Shared-first & cold-read coalesced shard loader for gateway + direct Pi providers in this agentDir. */
  ensureReadingsProviders(
    providers: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadingsCatalog>;
  getCapabilities(): GatewayCapabilities;
  getModelRoute(modelId: string): ModelRouteView | undefined;
  getAllModelRoutes(): ReadonlyMap<string, ModelRouteView>;
  /**
   * Registers Keeper's final-fetch gate before calling Pi adapters:
   * - "guarded_messages": bypasses createProtocol3Fetch / AttemptTracker / ordinary publications completely.
   * - "unpinned_responses": allows protocol-3 stripping on eligible HTTP Responses while never publishing as ordinary.
   */
  registerKeeperFetch(fetchFn: typeof fetch, mode: KeeperFetchMode): () => void;
  onStartupUpdate(listener: () => void): () => void;
  /** Fires ONCE per completed turn strictly after Pi completion rule passes — NEVER provisional, NEVER for guarded Keeper sends! */
  onConfirmedTurnOutcome(listener: (event: ConfirmedTurnOutcomeEvent) => void): () => void;
  readonly warmGuard: WarmGuardView;
}

export type ProvimuxBridgeMessage =
  | {
      readonly kind: "discover";
      readonly version: 3;
      readonly agentDir: string;
      readonly instanceScope?: string;
      readonly reply: (bridge: ProvimuxBridgeV3) => void;
    }
  | {
      readonly kind: "ready";
      readonly version: 3;
      readonly agentDir: string;
      readonly instanceScope?: string;
      readonly bridge: ProvimuxBridgeV3;
    };
```

---

## 4. Per-SDK-Instance Isolation, Global Hygiene, Module Map, Terminology, and `README.md`

### 4.1 True Per-SDK-Instance Folder Isolation on Pi 1.8.0 (`extensions/runtime.ts`, `extensions/index.ts`)

**Verified Pi 1.8.0 runtime behavior (`@earendil-works/pi-coding-agent@1.8.0`):**
- `dist/core/agent-session-services.js:53–69` resolves `agentDir = options.agentDir ? resolvePath(options.agentDir) : getAgentDir()`, constructs `ModelRuntime` and `SettingsManager` for that folder, and passes `agentDir` to `new DefaultResourceLoader({ ...(options.resourceLoaderOptions ?? {}), cwd, agentDir, settingsManager })`.
- However, `dist/core/resource-loader.js:551` and `dist/core/extensions/loader.js:197,536–572` call `createExtensionAPI(extension, runtime, cwd, eventBus)` and invoke `await factory(load.api)` **without passing `agentDir` on `ExtensionAPI`**, while `dist/config.js:510–516` (`getAgentDir()`) reads only process-level `process.env.PI_CODING_AGENT_DIR` / `homedir()`.
- Therefore, calling `getAgentDir()` inside the extension factory causes two concurrent `createAgentSessionServices({ agentDir: dirA })` and `createAgentSessionServices({ agentDir: dirB })` inside the same Node process with a fixed environment to resolve to **one shared `ProcessStart` record** — even after `realpathSync` normalization!

**Instance-owned `agentDir` & runtime scope design:**
1. Export a parameterized extension factory alongside the default CLI export from `extensions/index.ts`:
   ```ts
   export interface ProvimuxExtensionOptions {
     /** Explicit per-instance agent directory for same-process multi-folder SDK hosts. */
     readonly agentDir?: string;
     /** Optional opaque host-supplied scope token when two instances share an EventBus. */
     readonly instanceScope?: string;
   }
   export function createProvimuxExtension(options?: ProvimuxExtensionOptions): ExtensionFactory;
   export default createProvimuxExtension();
   ```
2. **Deterministic per-instance `agentDir` resolution (evaluated ONCE at factory entry; `getAgentDir()` is NEVER called again afterward):**
   1. Explicit `options?.agentDir` (injected by multi-folder SDK hosts via Pi 1.8.0's documented `createAgentSessionServices({ cwd, agentDir: dirA, resourceLoaderOptions: { extensionFactories: [{ name: "pi-provimux", factory: createProvimuxExtension({ agentDir: dirA }) }] } })`).
   2. Future Pi `ExtensionAPI` property if exposed by a newer Pi release (`(pi as { agentDir?: string }).agentDir`).
   3. Process fallback `getAgentDir()` for standard CLI / single-folder invocations.
3. **Canonical path normalization (`canonicalAgentDir`):** Resolve symlinks via `realpathSync.native(resolve(rawDir))` when the directory exists (or `realpathSync.native` of the nearest existing ancestor joined with remaining segments when not yet created).
4. **Instance-owned `InstanceScope`:** Each factory invocation allocates a unique `instanceId = randomUUID()` and holds immutable references to `{ instanceId, agentDir: canonicalDir, instanceScope, startState, pauseController, fastMode, bridgeHost, codexCloseScope }`. Every model registered by this instance carries `model[runtime.modelBindingKey]`, binding all API wraps, compat dispatch, footer patches, Codex socket partitions, `warm-guard`, `settle`, and bridge events strictly to that instance — never reading process env or LIFO stacks.
5. **Symmetric `pi-cache-keeper` pattern:** `pi-cache-keeper` exposes the matching `createCacheKeeperExtension({ agentDir, instanceScope })` so concurrent same-process SDK pairs bind both extensions to exact `(agentDir, instanceScope)` scopes even with a fixed process environment or shared `EventBus`.

### 4.2 Complete `globalThis`, `Symbol.for` & Module-State Audit (`669916d` → Target)

Measured at `669916d6cc6e`: **11 `Symbol.for` keys** (10 static + 1 dynamic per-API template; 5 executing `globalThis` expressions + 1 comment), **2 module-level cross-folder mutable singletons**, plus **1 shared module-owned Codex WebSocket cache** inside the dynamically imported patched `openai-codex-responses` module.

| # | Current Location (`669916d`) | Current Global / Module State | Defect Today | Target Fate |
|---|---|---|---|---|
| 1 | `extensions/start.ts:58` | `Symbol.for("pi-provimux.process-starts")` | Uses raw `getAgentDir()` (symlink aliases & same-process SDK folders collide). | **Consolidated into 1 key:** `Symbol.for("pi-provimux.runtime.v3")` (`starts: Map<canonicalAgentDir, ProcessStart>`), populated from instance-owned `agentDir`. |
| 2 | `extensions/index.ts:169` | `Symbol.for("pi-provimux.compat-coordinator")` | LIFO `stack.at(-1)` mixes concurrent SDK sessions across `agentDir`s. | **Eliminated** → `runtime.compat`, dispatching strictly by `model[runtime.modelBindingKey]`. |
| 3 | `extensions/upstreams.ts:288` | `Symbol.for("pi-provimux.answered-statements")` | Global `WeakMap` bouncing through `provider_stream_event`. | **Deleted completely** (replaced by invocation-local `AttemptTracker`). |
| 4 | `extensions/upstreams.ts:308` | `Symbol.for("pi-provimux.answer")` | Global symbol on `AssistantMessage`. | **Replaced** by non-global `Symbol("pi-provimux.confirmed-attempt")` inside the binding's own extension instance. |
| 5 | `extensions/upstreams.ts:489` | `Symbol.for("pi-provimux.native-request-key")` | Separate symbol carrying key thunk only. | **Subsumed** into `runtime.modelBindingKey` (one non-global symbol stored on `runtime`, surviving `{ ...model }` copies, carrying `{ agentDir, instanceId, getConnection, protocol3Enabled, createTracker, isKeeperFetch }`). |
| 6 | `extensions/upstreams.ts:502` | `Symbol.for("pi-provimux.claude-messages-scope.v2")` | Separate global scope keyed by `providerId` only (mixes `agentDir`s). | **Consolidated** into `runtime.apiWraps: Map<string, ApiWrap>`, dispatching strictly via `model[runtime.modelBindingKey]`. |
| 7 | `extensions/upstreams.ts:509` | `Symbol.for("pi-provimux.answered-scope.${api}.v1")` | Dynamic global symbol per API. | **Deleted** → entry in `runtime.apiWraps`. |
| 8 | `extensions/upstreams.ts:557` | `Symbol.for("pi-provimux.request")` | Second global symbol on `AssistantMessage`. | **Deleted** (subsumed by `ConfirmedAttempt`). |
| 9 | `extensions/upstreams.ts:558` | `Symbol.for("pi-provimux.request-observers.v1")` | Global `Set` matching on `(providerId, sessionId)` **without `agentDir`** — leaks across folders when a session ID is copied! | **Deleted completely** (`warm-guard.ts` observes only its own `instanceId` via `modelBindingKey` + `sessionId`). |
| 10 | `extensions/fast-footer.ts:7` | `Symbol.for("pi-provimux/fast-footer-patch")` | First-match controller lookup on `FooterComponent.prototype` ignores folder/instance. | **Consolidated** into `runtime.footerPatch`, matching by controller/model binding (`model[runtime.modelBindingKey]?.instanceId`). |
| 11 | `extensions/pause-footer.ts:23` | `Symbol.for("pi-provimux/pause-set-enabled-followers")` | Monkey-patches `PauseController.prototype`/`setEnabled`. | **Deleted** → native `PauseController.subscribe(fn): () => void`. |
| M1 | `extensions/index.ts:345` | Module-level `let registeredModels = new Map()` | Overwrites across concurrent SDK sessions in different `agentDir`s. | **Deleted** → immutable `StartRecord.modelsById` per `canonicalAgentDir`. |
| M2 | `extensions/pause.ts:44` | Module-level `export const pauseController` singleton | Shares pause state across concurrent SDK sessions in different `agentDir`s. | **Scoped per instance/`agentDir`** on `ProcessStart.pauseController` (injected into `tps.ts`, `fast-footer.ts`, `pause-footer.ts`, `commands.ts`). |
| M3 | `extensions/codex-stream.ts:160,938` + `index.ts:945` | Patched module's `websocketSessionCache`, `websocketSseFallbackSessions`, `websocketDebugStats` | Shared ESM module maps plain gateway keys to `""`, letting Folder B reuse Folder A's idle socket/continuation on copied `sessionId`, and `session_shutdown` closes every folder's sockets. | **Strictly partitioned** by `pmx:${instanceId}:${sha256(canonicalAgentDir, wsUrl, apiKey, jwtAccountId)}` with scoped `closeScopedCodexWebSocketSessions(instanceId, sessionId?)` and removed process-global session-cleanup hook (§2.2 item 5). |

**Summary:** **`Symbol.for` keys in `extensions/`: 11 → 1** (`Symbol.for("pi-provimux.runtime.v3")` in `extensions/runtime.ts`), **unscoped module-level mutable singletons: 2 → 0**, and **Codex generated-module socket state strictly partitioned per authenticated instance**. All literal `grep` hygiene gates apply strictly to live production sources (`extensions/`), not test harnesses or historical changelogs.

### 4.3 Complete File-by-File Inventory (`extensions/` at `669916d` → Target Map)

Every file in the target layout stays **`<= 450 LOC`**, with `extensions/index.ts <= 300 LOC`, and `extensions/readings/{types,select,cache}.ts` within the reconciled **~500–600 LOC** budget. This table is the `PPX-05` target. §4.6 shows the layout after the later single-responsibility splits.

| # | Current File (`669916d`) | Measured LOC | Disposition | Target Module(s) | Est. Target LOC |
|---|---|---:|---|---|---:|
| 1 | `extensions/answered-footer.ts` | 131 | Update | `extensions/answered-footer.ts` (reads `ConfirmedAttempt`) | ~110 |
| 2 | `extensions/auto-compact.ts` | 243 | Update | `extensions/auto-compact.ts` (uses instance-scoped WS close) | ~240 |
| 3 | `extensions/codex-stream.ts` | 1,010 | Split (3) | `extensions/codex-stream.ts` (~350, WS protocol-3 hook + partitioned sockets + re-exports), `extensions/codex-effort.ts` (~250), `extensions/codex-loader.ts` (~350) | ~950 |
| 4 | `extensions/effort-notes.ts` | 35 | Merge & Delete | Absorbed into `extensions/commands.ts` | (in `commands.ts`) |
| 5 | `extensions/fast-footer.ts` | 241 | Update | `extensions/fast-footer.ts` (uses `runtime.footerPatch` & per-instance `PauseController`) | ~220 |
| 6 | `extensions/fast.ts` | 96 | Keep | `extensions/fast.ts` | ~95 |
| 7 | `extensions/gateway-list.ts` | 217 | Delete | Subsumed by `extensions/gateway.ts` (no `decodeWireValue`, no mid-session re-read) | (in `gateway.ts`) |
| 8 | `extensions/index.ts` | 1,317 | Split (4) | `extensions/index.ts` (**~250**, exports `createProvimuxExtension` + `default`), `extensions/runtime.ts` (~120), `extensions/oauth.ts` (~190), `extensions/commands.ts` (~220) + startup funcs to `start.ts` | ~780 |
| 9 | `extensions/lib.ts` | 1,701 | Dissolve (4) | `extensions/config.ts` (~330), `extensions/gateway.ts` (~270), `extensions/model-map.ts` (~350), `extensions/models-cache.ts` (~230) | ~1,180 |
| 10 | `extensions/lifetimes.ts` | 163 | Rewrite | `extensions/lifetimes.ts` (uses `readings/select.ts` + `forecastClaudeBlock`) | ~120 |
| 11 | `extensions/offline.ts` | 8 | Merge & Delete | Absorbed into `extensions/config.ts` | (in `config.ts`) |
| 12 | `extensions/pause-footer.ts` | 110 | Simplify | `extensions/pause-footer.ts` (uses native `PauseController.subscribe`) | ~75 |
| 13 | `extensions/pause.ts` | 65 | Update | `extensions/pause.ts` (adds `subscribe()`, per-instance instantiation, removes singleton) | ~75 |
| 14 | `extensions/providers-dev.ts` | 353 | Delete | Replaced by `extensions/readings/cache.ts` (~190, with coalescing) | ~190 |
| 15 | `extensions/reading.ts` | 668 | Delete | Replaced by `extensions/readings/types.ts` (~140) + `extensions/readings/select.ts` (~240) | ~380 |
| 16 | `extensions/registered.ts` | 211 | Delete | Subsumed by `extensions/readings/select.ts` (`combineRoute`) + `extensions/model-map.ts` | (in `select.ts`/`model-map.ts`) |
| 17 | `extensions/retry.ts` | 35 | Keep | `extensions/retry.ts` | ~35 |
| 18 | `extensions/route.ts` | 667 | Split (2) | `extensions/route.ts` (~270, command & HTTP) + `extensions/route-format.ts` (~310, parsers & text) | ~580 |
| 19 | `extensions/settle.ts` | 168 | Rewrite | `extensions/settle.ts` (regime-aware protocol-3 settlement + Claude multi-bucket writes) | ~190 |
| 20 | `extensions/sources.ts` | 247 | Delete | Subsumed by `extensions/gateway.ts` | (in `gateway.ts`) |
| 21 | `extensions/start.ts` | 258 | Expand | `extensions/start.ts` (absorbs `loadStart`, `readCatalog`, `finishLateRead`, `ListReadCoordinator`, `--api-key` rebind) | ~360 |
| 22 | `extensions/thinking-levels.ts` | 490 | Trim | `extensions/thinking-levels.ts` (drop obsolete pre-1.8 comments/fallbacks) | ~430 |
| 23 | `extensions/tps.ts` | 174 | Update | `extensions/tps.ts` (takes per-instance `PauseController` parameter) | ~170 |
| 24 | `extensions/upstreams.ts` | 896 | Delete | Replaced by `extensions/protocol3-transport.ts` (~340) + `extensions/bridge.ts` (~220) | ~560 |
| 25 | `extensions/warm-guard.ts` | 606 | Simplify | `extensions/warm-guard.ts` (consumes `ConfirmedAttempt`, drops raw SSE scraping) | ~360 |
| **Total** | **25 files** | **10,110** | | **31 focused files (max ~430 LOC, `index.ts` ~250 LOC, `readings/` ~570 LOC)** | **~7,100 (est. 6,700–7,400)** |

**Estimated production delta:** **−2,700 to −3,400 net LOC** (~30% reduction), with `extensions/index.ts` reduced by **~81%** (1,317 → ~250 LOC), `extensions/readings/` cut nearly in half (1,021 → ~570 LOC within the 500–600 LOC budget), and `extensions/lib.ts` (1,701 LOC) completely dissolved.

### 4.4 Virtual-Models Terminology Alignment (`X1` from `virtual-models.md`)

Verified occurrences at `669916d6cc6e` to update:
- `README.md:8`: `"Serve only my names"` + `#serve-only-my-names` → `"Serve only virtual models"` + `#serve-only-virtual-models`, including `X1`'s single prescribed historical switch-name parenthetical (`"(called Serve only my names before Provimux 8.1.8-pmx.5)"`, verbatim per `site 33349e6:docs/design/virtual-models.md:365`), describing `"your virtual models"` and `"provider models"`.
- `README.md:964`: remove `"(a pool)"` (retire `"pool"` from all user-facing copy).
- `README.md:984`, `extensions/upstreams.ts:772` (moved to `bridge.ts`), `test/answered-wire.test.ts:18,177-178`, `test/upstreams.test.ts:273,802` (migrated to `test/bridge.test.ts`), `test/warming.test.ts:791`: rename external routing-extension references from `"virtual model"` to `"router model"` (preserving Pi's own API identifier references only where naming Pi's code).
- `CHANGELOG.md`: keep all historical entries verbatim; add a new release entry for the cutover and terminology update (included in `PPX-06`'s file list per `virtual-models.md:370`).
- `test/terms.test.ts`: explicitly allows **only** `X1`'s single prescribed historical parenthetical (`"(called Serve only my names before Provimux 8.1.8-pmx.5)"`) in `README.md` (stripping that exact single literal before checking), and asserts zero remaining occurrences of `"only my names"`, `"only-my-names"`, `"(a pool)"`, or `"virtual model"` in the external-router sense across `README.md` and `extensions/`.

### 4.5 `README.md` Condensation Plan

Condense `README.md` from **1,053 LOC** to **~280–340 LOC**:
- **Keep concise user guide:** What it does (with `Pi >=1.8.0` and `Provimux >=v8.1.15-pmx.2` requirements), Install, `/login Provimux`, Commands summary table (`/login`, `/provimux-refresh`, `/fast`, `/ultrafast`, `/pause`, `/continue`, `/provimux-route [release]`), Non-interactive config (`provimux.json` + `PROVIMUX_*` env vars + baseUrl normalization + offline mode), Key behaviors at a glance (load-at-start pinning, virtual models & provider models with `X1` historical switch note, request formats, footer indicators, `pi-cache-keeper` integration), Credits, License.
- **Move internal/maintainer prose out:** Internal pricing rules, cache-warming state machine details, protocol-3 framing, and bridge schemas live in `docs/design/clean-architecture.md` (not duplicated in `README.md`).

### 4.6 Module Map After the Single-Responsibility Splits

After `PPX-05`, the larger modules were split so that each file has one responsibility. Behaviour did not change. Every new module lives under `extensions/`, the only folder that ships (`.github/follow/follow.sh`). Line counts are as of the splits.

The upstream-lineage files are merged from the original with `.github/follow/follow.sh`: `extensions/{auto-compact,codex-stream,fast-footer,fast,index,pause,retry,tps}.ts`. None of them was restructured. When one of them imports a symbol that moved, the old module keeps a re-export of that symbol. Fork-owned modules and tests import each name from the module that defines it.

**`extensions/`**

| Module | Responsibility | Lines | Split from |
|---|---|---:|---|
| `protocol3-transport.ts` | The fetch and stream wrappers that negotiate protocol 3, the Keeper-pin guards, and `classifyOperation`. | 212 | |
| `attempt-tracker.ts` | The `AttemptTracker` state machine, and the confirmed and sent attempt symbols it attaches to messages. | 347 | `protocol3-transport.ts` |
| `sse-receipt-stripper.ts` | Removes `provimux.answered_attempt` receipts from SSE answers before Pi sees them. | 127 | `protocol3-transport.ts` |
| `bridge.ts` | `ProvimuxBridgeHost`: the handshake, the shared readings, and the turn outcomes on `provimux:bridge:v3`. | 420 | |
| `bridge-contract.ts` | The `provimux:bridge:v3` channel, its version, and the contract types. | 166 | `bridge.ts` |
| `oauth.ts` | `/login`, provider and classifier registration, and `readAndSaveList`. | 294 | |
| `instance-transport.ts` | `createInstanceTransport`, `setupCodexTransport`, and `setupNativeApiWraps`. | 202 | `oauth.ts` |
| `model-formats.ts` | The built-in Claude Messages and OpenAI Responses format catalogs, and the `/v1/models` fetch. | 267 | |
| `model-prices.ts` | Pi cost per service tier, the billing region, and the fast-mode cost. | 210 | `model-formats.ts` |
| `runtime.ts` | The process registry (`Symbol.for("pi-provimux.runtime.v3")`), model bindings, Codex compat dispatch, and the footer patch. | 288 | |
| `native-api-wrap.ts` | Wraps Pi's native `anthropic-messages` and `openai-responses` providers once per process, and dispatches each call to the instance that registered the model. | 168 | `runtime.ts` |
| `codex-loader.ts` | Import rewriting, the patched-module cache path, the secure module cache, and the WebSocket transport patch. | 257 | |
| `codex-module-path.ts` | Finds the `openai-codex-responses.js` that Pi runs. | 218 | `codex-loader.ts` |

`warm-guard.ts`, `config.ts`, and `start.ts` stay whole: each has one subject. `test/warming.test.ts` also reads `warm-guard.ts` by name.

Three old modules keep re-exports, each for an upstream-lineage file:

- `oauth.ts` re-exports `createInstanceTransport`, `setupCodexTransport`, and `setupNativeApiWraps`, because `index.ts` calls them as `oauth.*`.
- `model-formats.ts` re-exports the `model-prices.ts` names. `model-map.ts` re-exports `model-formats.ts` with `export *`, so it still offers every name it offered before the split. The original's tests import through `model-map.ts`.
- `codex-loader.ts` re-exports `resolveCodexModuleFromNodeEntry`, `resolveOriginalCodexModulePath`, `wellKnownCodexModuleCandidates`, and `ResolveOriginalCodexModulePathOptions`, because `codex-stream.ts` imports them from there and re-exports them.

`protocol3-transport.ts`, `bridge.ts`, and `runtime.ts` keep no re-exports. `runtime.ts` cannot re-export the native API wrap: `native-api-wrap.ts` reads the registry from `runtime.ts`, so the re-export would create an import cycle at load time.

**`extensions/readings/`**

`pi-cache-keeper` holds the same files. `test/readings-shared.sha256` pins the shared files byte for byte, and `test/readings-shared-sync.test.ts` checks them.

| Module | Responsibility |
|---|---|
| `index.ts` | The public surface. Modules not named there are internal to `readings/`. |
| `types.ts` | The v2 wire and catalog types. |
| `guards.ts` | The primitive guards and the named schema combinators (`nullable`, `arrayOf`, `recordOf`, `oneOf`, `shape`, `openShape`). |
| `reading-schema.ts` | The schema of one reading, `isValidReading`, and `parseWhen`. |
| `validate.ts` | The envelope schemas and the `parse*` entry points. It re-exports the guards that other modules imported from it before the split. |
| `select.ts` | From request facts to the matching rows to `price`. |
| `evaluate.ts` | A reading as Pi registration values (`evaluateReading`, `priceSizeThresholds`). |
| `observe.ts` | What a request and its answer say about the cache, from `observeCacheBody` to `settleClaudeWrite`. |
| `combine-route.ts` | `combineRoute`: one answer from the readings of several accounts. |
| `cache.ts` | The held cache: its path, parsing, atomic write, signature, and catalog view. |
| `source.ts` | `ReadingsSource`: one origin, its bounded JSON GET with ETag, and its in-flight requests. |
| `client.ts` | `ReadingsClient`: freshness, the refresh round, commit, and the disk flush. |
| `identity.ts` | The cache file name and temp prefix of this package. It is the only file that differs from `pi-cache-keeper`. |

---

## 5. Buildable Phased Implementation & Verification Plan (`PPX-03` → `PPX-07`)

Every phase tip MUST compile cleanly and pass `npm run check` (`tsc --noEmit && biome check . && vitest run`) on `@earendil-works/pi-ai >=1.8.0` and `@earendil-works/pi-coding-agent >=1.8.0` with **zero dangling imports** and **zero retained legacy network shims**. Phase numbers align 1-to-1 with `.specs/pi-provimux-clean/SPEC.md:58–65`.

| Phase | Exact File Scope | Completion & Verification Gate |
|---|---|---|
| **`PPX-03`** Standalone `/api/v2/readings` client + 346-case oracle | **Add:** `extensions/readings/{types,select,cache}.ts`, `test/fixtures/examples.json`, `test/readings-oracle.test.ts`, `test/readings-cache.test.ts`. **Update/Delete:** none (all 25 baseline files stay untouched!). | Raw `examples.json` SHA-256 `1dd9f9ab...`; **346/346 cases & 585/585 expected fields** pass through production `extensions/readings/` (zero skips, `"claude-account"` unmodified, 4 inline snapshots + 10 `snapshot_case` refs, 167 `withheld-*`, 45 `included-*`, 36 `vercel-matrix-*`, 6 answering observations) + direct tests for preserved `5m` + `adds: null`, `combineRoute` multi-account/null/code-point ties, first-slash `Ref` split, and absent vs empty `offers()`. Cache tests cover ETag/304, generation skew single retry, in-flight shard coalescing, 404/503/malformed rollback, `0600` atomic write, offline warm/cold start. Reconciled LOC budget: `extensions/readings/` **~500–600 LOC**. `npm run check` green. |
| **`PPX-04`** Protocol-3 discovery, transport, model mapping, `settle.ts`, `thinking-levels.ts`, `warm-guard.ts`, `codex-stream.ts` isolation & full cutover off legacy reading/source modules | **Add:** `extensions/{gateway,protocol3-transport}.ts`, `test/protocol3-transport.test.ts`. **Update (all 11 callers before deletion):** `extensions/{lib,lifetimes,start,codex-stream,settle,thinking-levels,warm-guard,answered-footer,route,upstreams,index}.ts` + affected tests (including `upstreams.ts` stripping all legacy `fetchListedRows`/`decodeWireValue`/`parseAccounts` wire code and delegating strictly to `gateway.ts` + `protocol3-transport.ts` until `PPX-05` replaces it with `bridge.ts`). **Delete (0 dangling imports):** `extensions/{reading,providers-dev,gateway-list,registered,sources}.ts` and legacy v1/contract-2 fixtures (`reading-examples.json`, `providers-dev-cache-entries.json`, `provimux-contract-2.json`). | `GET /v1/models` sends `X-Provimux-Protocol: 3` (zero `?include=accounts`, `?include=entries`, `"contract": 2`, `/api/v1/` anywhere in `extensions/`). Strict `AccountForecast`/`AnsweredAttempt` decode + live marker validation at gateway boundary; `forecast: null` preserved; HTTP `406` & non-protocol-3 degrade cleanly; `--api-key` rebinding/invalidation verified. JSON/SSE/WS `provimux.answered_attempt` stripping before SDK; fail-closed `X-Provimux-Request-Id` / WS `provimux_request_id` correlation; all Pi completion discard cases commit **0** times; Codex WS authenticated partition key & scoped close verified; regime `settle.ts` uses `receipt.api`, keeps unknown `region` as `undefined`, and normalizes bodies via `observeCacheBody`. **0 dangling imports.** `npm run check` green. |
| **`PPX-05`** Modularize `lib.ts`, `index.ts` (`<= 300 LOC`), `codex-stream.ts` & `route.ts`; collapse globals (`1` `Symbol.for`, `0` singletons) + per-SDK-instance isolation; replace `upstreams.ts` with `bridge.ts` (`provimux:bridge:v3`) | **Add:** `extensions/{runtime,config,model-map,models-cache,oauth,commands,bridge,codex-effort,codex-loader,route-format}.ts`, `test/bridge.test.ts`. **Update (every caller of `lib.ts`, `offline.ts`, `effort-notes.ts`, `upstreams.ts`, `pause.ts` singleton):** `extensions/{index,start,gateway,protocol3-transport,codex-stream,pause,pause-footer,fast-footer,tps,route,auto-compact}.ts` + migrated tests. **Delete (0 dangling imports):** `extensions/{lib,offline,effort-notes,upstreams}.ts`, legacy `model-upstreams:*` tests. | `createProvimuxExtension({ agentDir, instanceScope })` + `default` passes same-process fixed-env multi-folder SDK test; `provimux:bridge:v3` works in both load orders & standalone with shared-first `openai` shard coalescing (`1` `/meta`, `1` `/readings/openai`, `1` disk write), `unattributed_ordinary` invalidation, and Keeper-pin guarded fetch bypass (1 physical POST, local `412`, `message_stop` `provimux_account`, 0 ordinary publications); `grep` on `extensions/` verifies **exactly 1 `Symbol.for`** (`pi-provimux.runtime.v3`), **0** `model-upstreams:*` / `include=accounts` / `include=entries` / `/api/v1/` strings; `extensions/index.ts <= 300 LOC`, every module `<= 450 LOC`. `npm run check` green. |
| **`PPX-06`** Virtual-models `X1` terminology, condensed `README.md`, `CHANGELOG.md` entry & stale docs/env cleanup | **Add:** `test/terms.test.ts`. **Update:** `README.md` (~280–340 LOC), `CHANGELOG.md` (new release entry; historical entries untouched), remaining comments/tests (`extensions/bridge.ts`, `test/{answered-wire,bridge,warming}.test.ts`), trim stale docs/env clutter. | `test/terms.test.ts` passes (allowing `X1`'s single prescribed historical switch-name parenthetical in `README.md` while banning all other legacy terms across `README.md` and `extensions/`); `README.md` ~280–340 LOC. `npm run check` green. |
| **`PPX-07`** Multi-folder isolation, Pi 1.8.0+ offline/upgrade, Keeper interop & release verification | **Add/run:** `test/isolation-and-lifecycle.test.ts` + isolated Pi `1.8.0+` CLI/SDK verification harness using scratch `HOME` and `PI_CODING_AGENT_DIR` (never touching real user directories or ports 8317/8787; zero live model calls). | All acceptance matrix gates (§5.2) pass cleanly; differential byte check of ordinary requests against `v105.1.1`; ready for Spec 5 (`pi-cache-keeper`). |

### 5.1 Audited Deletion-Boundary Import Matrix (Zero Dangling Imports Guarantee)

Every module deleted in `PPX-04` or `PPX-05` has **100% of its production importers** migrated in the same phase before deletion:

| Deleted Module | Deletion Phase | Every Baseline Importer in `extensions/` (`669916d`) | Migration in Same Phase |
|---|---|---|---|
| `extensions/reading.ts` | `PPX-04` | `providers-dev.ts`, `registered.ts`, `lifetimes.ts`, `lib.ts`, `settle.ts`, `warm-guard.ts` | `providers-dev.ts` & `registered.ts` deleted in `PPX-04`; `lifetimes.ts`, `lib.ts`, `settle.ts`, `warm-guard.ts` migrated to `readings/{types,select}.ts` in `PPX-04`. |
| `extensions/providers-dev.ts` | `PPX-04` | `start.ts`, `index.ts` | Both migrated to `readings/cache.ts` in `PPX-04`. |
| `extensions/gateway-list.ts` | `PPX-04` | `lib.ts`, `start.ts`, `upstreams.ts`, `index.ts` | All 4 migrated to `gateway.ts` in `PPX-04`. |
| `extensions/registered.ts` | `PPX-04` | `lifetimes.ts`, `settle.ts`, `warm-guard.ts` | All 3 migrated to `readings/select.ts` + `lib.ts` in `PPX-04`. |
| `extensions/sources.ts` | `PPX-04` | `gateway-list.ts`, `registered.ts`, `lifetimes.ts`, `lib.ts`, `upstreams.ts`, `answered-footer.ts`, `route.ts`, `settle.ts`, `warm-guard.ts` | `gateway-list.ts` & `registered.ts` deleted in `PPX-04`; all 7 remaining importers migrated to `gateway.ts` in `PPX-04`. |
| `extensions/lib.ts` | `PPX-05` | `pause.ts`, `fast-footer.ts`, `start.ts`, `route.ts`, `upstreams.ts`, `effort-notes.ts`, `index.ts` | `upstreams.ts` & `effort-notes.ts` deleted in `PPX-05`; `pause.ts`, `fast-footer.ts`, `start.ts`, `route.ts`, `index.ts` migrated to `config.ts`/`model-map.ts`/`models-cache.ts` in `PPX-05`. |
| `extensions/offline.ts` | `PPX-05` | `lib.ts` (`providers-dev.ts` already deleted in `PPX-04`) | Absorbed into `config.ts` in `PPX-05`. |
| `extensions/effort-notes.ts` | `PPX-05` | `index.ts` | Absorbed into `commands.ts` in `PPX-05`. |
| `extensions/upstreams.ts` | `PPX-05` | `answered-footer.ts`, `settle.ts`, `warm-guard.ts`, `index.ts` | `answered-footer.ts`, `settle.ts`, `warm-guard.ts` already moved to `protocol3-transport.ts` in `PPX-04`; `index.ts` switches to `bridge.ts` in `PPX-05`. |

### 5.2 Mandatory Acceptance Matrix (`PPX-07` Release Gate)

1. **Oracle parity & readings edge cases:**
   - 346/346 cases and 585/585 fields against SHA-256 `1dd9f9ab...`, zero skips, zero injected inputs, `"claude-account"` decoded unmodified through the shared DTO validator.
   - Direct unit tests: `forecastClaudeBlock` with preserved explicit `"5m"` TTL + `adds: null` (300s / $10/MTok preserved); `combineRoute` with `forecast: null`, duplicate refs across accounts, Unicode code-point `ref` ordering (`U+E000` < `U+10000`), and unknown `cache_write` ranking first; first-slash `Ref` split; absent vs empty `offers()`.
   - Reconciled LOC gate: `extensions/readings/{types,select,cache}.ts` within **~500–600 LOC**; `extensions/index.ts <= 300 LOC`; every module in `extensions/` `<= 450 LOC`.
2. **Protocol-3 transports, fail-closed correlation & Pi completion rule:**
   - JSON, Anthropic SSE, Responses SSE, Codex SSE fallback, and persistent Codex WS across multiple turns; native SDK never sees `provimux.answered_attempt`, `provimux_answered_attempt`, or `provimux_request_id`.
   - **Fail-closed correlation cases (all commit `0` times):** missing HTTP `X-Provimux-Request-Id`, missing WS `response.created.provimux_request_id`, mismatched `receipt.request_id`, conflicting duplicate receipt on same attempt (while identical duplicate commits `1` time), WS→SSE fallback after provisional WS receipt, and later-turn replay of a previous turn's `request_id` on a persistent WS socket.
   - **Pi completion discard cases (all commit `0` times):** SSE EOF without terminal event, WS disconnect between sideband and completion frame, post-terminal SDK error, and user abort / error `stopReason`.
3. **True per-SDK-instance multi-folder isolation & Codex socket scoping:**
   - **Same-process fixed-env SDK test:** Concurrently create `createAgentSessionServices({ cwd, agentDir: dirA, resourceLoaderOptions: { extensionFactories: [createProvimuxExtension({ agentDir: dirA })] } })` and `createAgentSessionServices({ cwd, agentDir: dirB, resourceLoaderOptions: { extensionFactories: [createProvimuxExtension({ agentDir: dirB })] } })` inside the **same Node process** with a **single fixed `PI_CODING_AGENT_DIR` (`env-profile`)** → assert TWO distinct startup records, configs, models, auth headers, `ReadingsCatalog`s, `PauseController`s, and bridges, with zero reads/writes against `env-profile`.
   - **Shared `EventBus` test:** Two concurrent instances explicitly sharing one `EventBus` with distinct `(agentDir, instanceScope)` never receive each other's bridge or auth headers.
   - **Copied `sessionId` & Codex WS socket isolation test:** Alternating Codex WS turns between Folder A (`keyA`) and Folder B (`keyB`) on the **same gateway URL** with identical copied `sessionId` after A's socket becomes idle → B opens its own authenticated WS handshake with `keyB` (never reusing A's idle socket or continuation); A's subsequent turn reuses A's socket; SSE fallback in A does not disable WS in B; shutting down A (or running `/provimux-route release` in A) closes **only** A's socket while B's socket stays open and reusable.
4. **Session lifecycle, startup pinning, `--api-key` rebinding & `auth.json` separation:**
   - Second `/login` to a different URL/key while session is running → saves to disk for next start; in-memory models, `oauth.getApiKey()`, chat adapters, and Codemode `openai-decisions` classifier remain pinned to startup URL/key.
   - **Zero extension `auth.json` writes (measured separately from Pi 1.8.0):** (a) in a cold folder, if Pi itself creates `auth.json`, assert its contents are `{}`; (b) in a folder with a pre-seeded `auth.json`, assert exact bytes, size, and `mtimeMs`/inode are **unchanged** across startup, `/login`, `/provimux-refresh`, and `--api-key` capture.
   - `/reload` during an in-flight late startup refresh → fetch survives `/reload` and updates listeners cleanly; explicit `/provimux-refresh` or `/login` supersedes it via `saves` counter; `quit` aborts it when last listener unsubscribes.
   - **`--api-key` runtime override rebinding:** Startup configured with `keyA` (`answered: ["claude-subscription/model-a"]`) launched with `--api-key keyB` (`answered: ["claude-subscription/model-b"]`) → chat adapters, `openai-decisions` classifier, and `bridge.getCapabilities().getAuthHeaders()` all use `keyB`, and `bridge.getModelRoute()` serves `keyB`'s `answered[]` (never `keyA`'s). When `keyB` receives `406` or runs offline, `keyA`'s forecasts are cleared and `keeperPinSupported` becomes `false` (fail closed).
5. **Keeper safety signals, guarded send ownership & shared-first shard coalescing:**
   - **Ordinary invalidation:** Proven ordinary answer A → successful ordinary answer B without a valid receipt → emits `{ kind: "unattributed_ordinary", operation: "ordinary" }`, clears A's pin eligibility in Keeper without advancing the cache clock. Built-in Pi warm-guard refreshes (`operation: "builtin_warm"`) never overwrite the last ordinary answer.
   - **Guarded Keeper send (`POST /v1/provimux/keeper/messages` + `X-Provimux-Keeper-Pin`):** Verify **1 physical POST** reaches the server (including under thread recovery / strict-tools 400), **zero** `X-Provimux-Protocol: 3` header attached, local `412` + reserved JSON refusal inspected before SDK consumption (vs uncertain send on generic 404/drop), `message_stop` `provimux_account` delivered intact via `onProviderStreamEvent` (and non-streaming Message), one consumed reservation, and **zero** ordinary `onConfirmedTurnOutcome` publications. Direct providers and eligible HTTP `openai-responses` warming retain their paths.
   - **Shared-first overlapping shards & cold-read coalescing:** Cold `agentDir` with both `pi-provimux` and `pi-cache-keeper` where a gateway route and a direct Pi route both need `openai`, tested in **both load orders** (`[pi-provimux, pi-cache-keeper]` and `[pi-cache-keeper, pi-provimux]`): assert `GET /api/v2/meta` === **1**, `GET /api/v2/readings/openai` === **1**, disk cache writes === **1** (`providers-dev-readings-v2.json` only; zero `cache-keeper-readings-v2.json` created); requesting an extra direct-only shard (`google`) issues only `GET /api/v2/readings/google` (count === 1, zero extra `/meta`). Standalone `pi-cache-keeper` (without `pi-provimux`) fetches cleanly into `cache-keeper-readings-v2.json` (`0600`).
6. **Regime settlement, ordinary wire parity & Pi 1.8.0+ offline/upgrade:**
   - `200,000` vs `200,001` and `272,000` vs `272,001` context tiers; Claude `included` vs `usage_credits` vs `null` (forecast mode never backfills null receipt mode); actual `receipt.api` used without frontend API fallback; unknown `region` left `undefined` on Vertex cases (never coerced to `"global"`); `observeCacheBody` for Vercel `caching` and OpenAI Responses breakpoint precedence; mixed `1h`/`5m` unsplit write → unknown; single-TTL unsplit write → settled; UTC peak/off-peak windows; Fast/Priority and UltraFast tiers.
   - Byte-identical ordinary request bodies (Claude Messages, OpenAI Responses, Codex WS/SSE with and without `configuration_update` effort-carry, unnegotiated plain CLIProxyAPI) compared against `v105.1.1`.
   - Upgrade from a scratch `v105.1.1` `agentDir` (`provimux.json`, legacy `providers-dev-data.json`, legacy `provimux-models.json`): existing `provimux.json` and legacy `providers-dev-data.json` preserved untouched, clean `providers-dev-readings-v2.json` written with `0600`, legacy provider-rename warning preserved when set.
   - Offline warm start (`PI_OFFLINE=1`) registers saved models with zero network calls; offline cold start fails gracefully with `OfflineNoCacheError` and zero network calls.
   - `test/terms.test.ts` green (allowing `X1`'s single prescribed historical switch-name note in `README.md`).

---

## 6. Settled Architectural Decisions & Trade-Offs

1. **`oauth.modifyModels` stays omitted (matching `v105.1.1` / `2ac8f39`):** Pi 1.8.0's `provider-composer.js:359` invokes `oauth.modifyModels(models, extensionOAuthCredential)` whenever OAuth credentials update. Keeping `modifyModels` omitted — while baking pinned startup `baseUrl`s into every registered model and returning `startRecord(canonicalAgentDir)?.connection?.apiKey ?? ""` from `oauth.getApiKey()` — prevents a second `/login` from rewriting live models' URLs.
2. **Shared-first `ReadingsCatalog` & single `agentDir` writer when paired; standalone namespace when Keeper runs alone:** When both `pi-provimux` and `pi-cache-keeper` run in the same `agentDir`, `pi-provimux`'s `ReadingsClient` owns `<agentDir>/tmp/providers-dev-readings-v2.json` and serves BOTH gateway routes and direct Pi routes via `getReadingsCatalog()` + `ensureReadingsProviders()`, coalescing overlapping cold reads (such as `openai`) in either extension load order to **1 `/meta`, 1 `/readings/{provider}`, and 1 atomic write**. Standalone `pi-cache-keeper` (without `pi-provimux`) retains its own `ReadingsClient` and `<agentDir>/tmp/cache-keeper-readings-v2.json` with zero runtime dependency on `pi-provimux`.
3. **Explicit SDK host factory injection (`createProvimuxExtension({ agentDir, instanceScope })`):** Because Pi 1.8.0's `DefaultResourceLoader` does not pass `options.agentDir` onto `ExtensionAPI`, exporting a parameterized factory alongside the default CLI export provides true same-process multi-folder isolation under a fixed process environment without touching undocumented Pi internals.
4. **Reconciled readings client LOC budget (~500–600 LOC) & `X1` note exception (settled by Chief):** Accepting ~500–600 LOC across `extensions/readings/{types,select,cache}.ts` preserves full 346/346 `examples.json` parity, strict runtime validation, Claude write buckets, ETag/304/skew-retry, coalescing, and atomic `0600` persistence while cutting the baseline 1,021 LOC roughly in half. `test/terms.test.ts` explicitly permits `X1`'s single prescribed historical switch-name parenthetical in `README.md`, and startup `auth.json` verification separates zero extension writes from Pi 1.8.0's own creation of an empty `auth.json`.
5. **Splitting `codex-stream.ts` (1,010 LOC) and `route.ts` (667 LOC) in `PPX-05`:** Splitting `codex-stream.ts` into `codex-stream.ts` + `codex-effort.ts` + `codex-loader.ts` (keeping re-exports in `codex-stream.ts`) and `route.ts` into `route.ts` + `route-format.ts` guarantees every module in `extensions/` stays `<= 450 LOC`.
6. **Protocol-3 inference header gating & Keeper fetch bypass:** Sending `X-Provimux-Protocol: 3` on ordinary/warm inference requests only when startup (or `--api-key` rebound) discovery verified `gateway_protocol === 3` ensures plain CLIProxyAPI and older Provimux gateways never forward an unrecognized header upstream, while bypassing `createProtocol3Fetch` entirely for Keeper's guarded `POST /v1/provimux/keeper/messages` preserves Keeper's single-POST pin, `412`, and `message_stop` `provimux_account` guarantees.
