# pi-provimux

**Provimux's extension for [Pi](https://pi.dev).** It registers your self-hosted [Provimux](https://github.com/ngvoicu/provimux)
gateway (or plain [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)) as the `provimux` provider in Pi.

Every model your server serves appears in `/model` under `provimux/<model>`. With Provimux's
[Serve only virtual models](https://github.com/ngvoicu/provimux/blob/main/.github/README.md#serve-only-virtual-models)
(`models.only-virtual-models`) enabled (called Serve only my names before Provimux 8.1.15-pmx.2), `/model` shows only
your configured virtual models instead of every provider model exposed by your accounts.

With Provimux `>= 8.1.15-pmx.2`, model names show which accounts serve them (`Anthropic api, fallback OpenRouter api`),
the footer shows which route answered (`answered: OpenRouter api`), model metadata and prices come from
[providers.dev](https://providers.dev) API v3, and [pi-cache-keeper](https://github.com/ngvoicu/pi-cache-keeper) `>= 0.13.0`
shares the same live catalog and post-completion turn outcomes over `provimux:bridge:v4`. With plain CLIProxyAPI (or older
Provimux), the extension falls back to unnegotiated model listing: limits and prices register as `0` (unknown),
Provimux-only footers stay quiet, and `/provimux-route` is unavailable on plain CLIProxyAPI.

## Requirements

- **Pi** `>= 1.8.0` (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`; tested on `1.9.0`)
- **Node.js** `>= 22.19.0`
- **Provimux** `>= 8.1.15-pmx.2` (supports `X-Provimux-Protocol: 3`), or plain CLIProxyAPI with a client key for Pi
- **Optional — cache keeper:** [pi-cache-keeper](https://github.com/ngvoicu/pi-cache-keeper) `>= 0.13.0` (paired on `provimux:bridge:v4`)

## Install & update

```bash
# Install from npm (recommended)
pi install npm:pi-provimux

# Or from GitHub / local checkout / single run
pi install git:github.com/ngvoicu/pi-provimux
pi install /absolute/path/to/pi-provimux
pi -e /absolute/path/to/pi-provimux
```

To update later, run the update command and **restart** every open Pi window (`/reload` is not enough because models
and connection settings stay pinned to what the process started with; a bare `pi update` updates Pi itself):

```bash
pi update --extension npm:pi-provimux
# Or for a Git install:
pi update --extension git:github.com/ngvoicu/pi-provimux
```

Versions encode the upstream `pi-cliproxyapi-provider` base plus the fork count:
`<major × 100 + minor>.<patch>.<n>` (for example, `105.1.1` is the first release on upstream `1.5.1`).

## Quick start

1. **Log in interactively:** start Pi (or run `/reload` right after installing) and run:
   ```text
   /login Provimux
   ```
   (`/login provimux` works identically). If Pi asks how to sign in, choose **Sign in with an account** so it opens the
   multi-field URL + key prompt. Enter your server address (e.g. `http://127.0.0.1:8317`) and client key.
   - Validation fetches `{root}/v1/models?client_version=pi` (empty lists are accepted). Nothing is saved on failure.
   - A first login (when Pi has no Provimux models yet) registers models into `/model` immediately; re-running `/login`
     saves the new address, key, and model list for the next restart.
   - Settings are saved owner-only (`0600`) to `~/.pi/agent/provimux.json` with `apiKeyFor` bound to the gateway URL.
     `pi-provimux` never writes `auth.json` itself; Pi stores the returned OAuth credential there, and `/logout` removes
     only the `auth.json` entry (not `provimux.json`).
2. **Or configure with environment variables:**
   ```bash
   export PROVIMUX_BASE_URL=http://127.0.0.1:8317
   export PROVIMUX_API_KEY=your-client-key
   ```
3. **One-run `--api-key` override:** passing Pi's `--api-key` overrides the request key for that process (chat adapters,
   Codemode classifiers, and bridge auth headers). On the first `session_start`, `pi-provimux` synchronously clears the
   startup key's forecasts and rebinds protocol-3 model routes once under the runtime key—staying fail-closed if the
   server returns `406`, is non-protocol-3, is unreachable, or Pi is offline.
4. **Offline mode (`pi --offline` or `PI_OFFLINE=1`):** sends zero startup or background HTTP requests and registers the
   matching saved `provimux-models.json` with on-disk `providers.dev` v3 readings. Commands you explicitly invoke
   (`/login`, `/provimux-refresh`, `/provimux-route`) and your prompts still contact the server.

## Slash commands & UI footers

| Command | Description |
| --- | --- |
| `/login Provimux` | Prompts for server URL and client key, verifies `/v1/models?client_version=pi`, and saves to `provimux.json` + `provimux-models.json`. Registers immediately only when no Provimux models are loaded yet. |
| `/provimux-refresh` | Fetches the live model list, protocol-3 accounts, and `providers.dev` v3 readings, saves them for the next start, reports added/removed/changed values, and lists thinking models missing published effort defaults or switches. Does not mutate live models. |
| `/fast` | Toggles Fast mode (`service_tier: "priority"`, persisted as `fast: true`). Applies immediately to Codex-format models whose `providers.dev` entry offers `priority` across every candidate account. |
| `/ultrafast` | Toggles Ultra Fast mode (`service_tier: "ultrafast"`, persisted as `fast: "ultrafast"`). Mutually exclusive with `/fast`. |
| `/pause` | Holds every new model request through Pi's request hook (any provider) across all Pi windows sharing `<agentDir>` until `/continue`. Does not cancel an active stream; polls `provimux.json` every 200 ms. |
| `/continue` | Clears the pause and lets held requests proceed. |
| `/provimux-route` | Queries Provimux session affinity for the current model (`POST /v1/provimux/session-route`): shows bound account, fallback origin, when a higher-priority route is free, and whether server automatic return (`cold-after`) is active. Sends nothing to a model. |
| `/provimux-route release` | Interactive TUI only, while idle. Prints an estimated uncached-read cost and asks for confirmation before releasing the binding and closing this instance's Codex WebSocket for the session. |

Notes:
- `/provimux-refresh` is separate from `pi-cache-keeper`'s `/cache-keeper-refresh`: neither changes which upstream
  account your server chooses.
- `/provimux-route` needs Provimux `>= 8.1.7-pmx.4` with `routing.session-affinity: true` (automatic return `cold-after`
  requires `>= 8.1.7-pmx.5`). Conversations are identified by Pi's session ID (`x-session-affinity` on Claude Messages;
  `session-id` on Responses and Codex): resume and compaction keep the ID, while `/new` and `/fork` start a new binding.
  RPC mode supports read-only `/provimux-route` checks; print and JSON modes send nothing.
- `/fast` and `/ultrafast` apply only to Codex-format models (not Claude Messages, OpenAI Responses, or Codemode
  classifiers). Toggling updates requests immediately without re-registering models; settled answers use the tier sent.
- **Load-at-start pinning:** models, routes, and gateway credentials load **once per Pi process** (`/new`, `/resume`,
  `/fork`, and `/reload` reuse that registration). When a matching `provimux-models.json` exists, startup waits up to
  3 seconds for the live list before serving the cache; a late response saves to disk for the next start, can fill in
  entirely missing accounts or readings once, and notifies you what changed (`Restart Pi to use them`). On a slow start
  (`> 3 s`) that falls back to a saved list with routes, Protocol 3 and turn attribution recover once that late read
  completes, and so do the gateway accounts `pi-cache-keeper` reads, for each model whose accounts and request format
  the late read left as saved. A model the late read changed or dropped shows no accounts until Pi restarts.

```text
# Example /provimux-route output on a fallback route
• Now on: OpenRouter api, since 09:35 (40 minutes ago).
• A fallback: it was on Anthropic api until 09:35.
• A higher-priority route is free now: Anthropic api.
• Automatic return: off on this server.
```

### Footer indicators

- **Model name suffix (in `/model`):** appends serving accounts ordered by priority, e.g.
  `Claude Opus 5.5 · Anthropic api, fallback OpenRouter api` (`api` = API key, `sub` = subscription login; searchable via
  `--model` patterns). The name before `·` is the `providers.dev` name every highest-priority account's entry agrees on,
  so a virtual model keeps its id but shows what it routes to (`sol` → `GPT-6.2 Sol · OpenAI sub`); when those entries
  are unknown or name different models (and on decisions models), it is the server's own name.
- **Answered route:** `answered: OpenRouter api` (or `answered: unknown` when a Provimux server leaves a turn unnamed)
  after each completed non-empty turn on a Provimux model. Disable with `"answered": false`.
- **Speed & pricing badges:** `fast`, `Ultra Fast`, and `price unknown` (warning color) beside the model name when a
  service tier is active or `providers.dev` publishes no price for the sent tier or answering regime, and
  `input price missing`, `output price missing` or `input and output prices missing` when it publishes only part of
  the sent tier's price (Pi shows 0 for a missing price, and an answer that uses one has an unknown total).
- **Unknown context window:** replaces Pi's `0.0%/0` with `?/unknown` (`?/?` in tight layouts).
- **Pause state:** `paused · /continue` (`paused` under 60 columns) in the footer status line, plus orange `paused`
  beside a Provimux model name.
- **Elapsed time & TPS:** live `Elapsed …` counter during runs and a summary toast with approximate TPS and token counts
  on settlement, active only in the primary interactive TUI (`ctx.hasUI && ctx.mode === "tui"`). Disable with
  `"tps": false`.

## Configuration & environment variables

Configuration lives in `~/.pi/agent/provimux.json` (mode `0600`, written atomically; existing files are tightened at
startup). Models always register under `provimux` (`Provimux`)—custom provider names were removed.

```json
{
  "baseUrl": "http://127.0.0.1:8317",
  "apiKey": "your-client-key",
  "apiKeyFor": "http://127.0.0.1:8317",
  "fast": false,
  "pause": false
}
```

### `provimux.json` fields

| Field | Default | Description |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:8317` | Provimux or CLIProxyAPI address (`host:port` recommended). |
| `apiKey` | _(none)_ | Client API key (bearer token). Required unless supplied by `/login` or `PROVIMUX_API_KEY`. |
| `apiKeyFor` | _(none)_ | Normalized server URL that `apiKey` is bound to (written by `/login`). If missing or mismatched against the active `baseUrl`, the saved key is sent nowhere. |
| `fast` | `false` | Speed tier preference: `false`, `true` (Fast / `priority`), or `"ultrafast"`. |
| `pause` | `false` | Persisted cross-window request pause flag. |
| `tps` | `true` | Enable TUI elapsed timer and TPS summary toast (next start or `/reload`). |
| `answered` | `true` | Enable `answered: …` footer indicator (next start or `/reload`). |
| `claudeMessages` | `"auto"` | Send eligible Claude models via `/v1/messages`: `"auto"`, `true`, or `false`. |

### Environment variables

Resolution order for connection settings is **environment variables → `provimux.json` (with matching `apiKeyFor`) →
`http://127.0.0.1:8317`**.

| Variable | Effect |
| --- | --- |
| `PROVIMUX_BASE_URL` | Overrides `baseUrl`. |
| `PROVIMUX_API_KEY` | Overrides `apiKey` (applies directly to the active `baseUrl`). |
| `PROVIMUX_FAST` | Overrides `fast` at startup (`true`/`false`/`1`/`0`/`yes`/`no`/`on`/`off`; does not accept `ultrafast`). |
| `PROVIMUX_CLAUDE_MESSAGES` | Overrides `claudeMessages` (`auto`, or the same boolean tokens as `PROVIMUX_FAST`). |
| `PROVIMUX_TRANSPORT` | Optional Codex adapter transport override (`auto` default, e.g. `sse` or `websocket`). A pinned Keeper send always uses `sse`. |
| `PROVIMUX_WS_IDLE_TTL_MS` | Optional Codex idle WebSocket cache TTL in ms (`1..2147483647`, default `1800000` / 30 min). |
| `PI_OFFLINE` | When `1`, `true`, or `yes` (also set by `pi --offline`), skips startup and background network requests. |
| `PI_CACHE_RETENTION` | Set to `long` to request longer prompt cache TTLs (`1h` on Claude Messages; `24h`/`30m` on OpenAI Responses where supported). |

### `baseUrl` normalization

| Input | Codex inference base URL | Models list URL |
| --- | --- | --- |
| `http://127.0.0.1:8317` | `http://127.0.0.1:8317/backend-api/` | `http://127.0.0.1:8317/v1/models?client_version=pi` |
| `http://127.0.0.1:8317/backend-api` | `http://127.0.0.1:8317/backend-api/` | same |
| `http://127.0.0.1:8317/v1` | `http://127.0.0.1:8317/backend-api/` | same |
| `127.0.0.1:8317` | `http://127.0.0.1:8317/backend-api/` | same |

Claude Messages models target `{root}/v1/messages`, OpenAI Responses models target `{root}/v1/responses`, Codex chat
models target `{root}/backend-api/codex/responses`, and Codemode classifier models (`supports_decisions: true`) use
Pi's `openai-decisions` handler.

## How `providers.dev` `/api/v3/` readings & pricing work

Every registered model's context window, output limit, pricing, input kinds, thinking levels, effort switches, and cache
regimes come strictly from [providers.dev](https://providers.dev) API v3 (`GET /api/v3/meta` and per-provider
`GET /api/v3/readings/{provider}`—no request ever names a model). Values are never guessed from model names or
multiplied by fallback constants.

- **Single-generation disk cache:** cached atomically (`0600`) for 24 hours at
  `<agentDir>/tmp/providers-dev-readings.json` with ETag/`304` validation and a single skew retry if a dataset rolls
  mid-fetch. Two snapshots are never mixed, and legacy `providers-dev-data.json` is never read or modified.
- **Conditional pricing & cache regimes:** rules evaluate ordered `when` predicates—prompt size brackets
  (`context_tokens_gt`), UTC windows, dated price transitions, service tiers (`priority`, `ultrafast`), billing modes
  (`per_use` vs `included` with optional API-equivalent `reference`), and observed request cache options.
- **Conservative multi-account startup mapping:** when several accounts back a virtual or provider model, startup picks
  the smallest known window/output limit, intersects input modalities and thinking levels across every candidate, keeps
  the dearest whole price card, and preserves undisclosed rows (`forecast: null`) as unknown so ambiguous routes stay
  conservative. Unknown limits register as `0` (with `compat.supportsMaxOutputTokens: false` for unknown output limits,
  and cancelled threshold auto-compaction for unknown windows).
- **Post-completion settlement:** once a turn passes all five completion gates (including fail-closed request-ID
  correlation), `message_end` settles its cost from the actual answering entry, backend API, billing mode, and Claude
  multi-bucket (`5m` / `1h`) write split using the held catalog. Prices are published list prices, not your gateway's or
  subscription's bill.
- **Shared coalescing with `pi-cache-keeper`:** over the typed `provimux:bridge:v4` event-bus contract, paired
  `pi-cache-keeper` instances resolve both gateway and direct Pi provider shards through `pi-provimux`'s
  `ReadingsClient` (`getReadingsCatalog()` / `ensureReadingsProviders()`). Cold reads coalesce in either extension load
  order to at most one `GET /api/v3/meta` and one `GET /api/v3/readings/{provider}` per generation.
- **Request formats & long-wait cache refreshes:**
  - **Claude Messages (`/v1/messages`):** auto-selected when every top-priority account is on the gateway's Claude
    executor, every entry they name states its Messages request facts on providers.dev, and the output limit is known
    (`claudeMessages: false` disables it). Thinking follows the `thinking.type` values the model accepts (adaptive or
    budget thinking), `off` is offered only where the model accepts thinking turned off, and a `temperature` is sent
    only where the model takes one. Carries `x-session-affinity` and supports 1-hour cache writes with
    `PI_CACHE_RETENTION=long` where every entry publishes that lifetime.
  - **OpenAI Responses (`/v1/responses`):** auto-selected when every top-priority account is an API key on the gateway's
    Codex executor (`codex`, `apikey`) and every entry they name states its Responses request facts, keeping
    full-conversation prompt caches stable across idle reconnects. Strict and grammar tools, tool search and the cache
    modes follow those facts.
  - **No Pi catalog:** the format and its switches come from providers.dev alone, never from Pi's built-in models, a
    model ID or a provider name, so a new model or provider that providers.dev describes needs no release. A model whose
    entries state no request facts for its accounts' format stays on Codex Responses, and `/provimux-refresh` names it.
  - **Codex Responses (`/backend-api/codex/responses`):** default for all other chat models (WebSocket with SSE
    fallback, GPT leading developer message preservation, and cache-preserving mid-session effort updates).
  - **Long-wait refreshes:** built-in `model.promptCache` lifetimes are declared only when every top-priority account
    adds the same `cache.retention`, and are guarded before and after using confirmed receipts.

### Automatic Provimux readings fallback

When `https://providers.dev/api/v3` cannot be reached from your machine, `pi-provimux` automatically falls back to your
Protocol-3 Provimux gateway's held copy of the v3 readings—with zero extra configuration.

- **Direct-first, zero-config:** `https://providers.dev/api/v3` stays primary so non-default direct Pi providers keep
  their coverage. There are no new `provimux.json` keys or environment variables. Once a Protocol-3 Provimux gateway has
  answered, any round where direct access is unreachable (network, DNS, TLS, or proxy error, redirect, quick-direct
  timeout, unexpected HTTP status other than `400`, `410`, or shard `404`, an unsolicited `304`, or invalid JSON on
  `200`) falls back atomically as a whole round to the gateway's authenticated read-only mirror
  (`GET <baseUrl>/v1/provimux/readings/v3/meta` and `GET <baseUrl>/v1/provimux/readings/v3/readings/:provider`),
  preserving gateway base paths (for example `https://host/gw`). Redirects are never followed, gateway credentials are
  sent only to the asserted gateway origin (omitted when the key is empty or whitespace, and never sent to
  `providers.dev`), and caller aborts detach only that caller without triggering fallback.
- **Gateway scope & Home-mode bypass:** the mirror serves the gateway's held snapshot locally with zero outbound HTTP
  (covering the fixed default provider set; valid providers absent from the snapshot return `404 reading_not_cached` and
  are omitted for that round without mixing direct and mirror answers inside one generation). On Provimux gateways
  running in Home mode (`home.enabled: true`), these read-only readings routes bypass the Home-heartbeat gate so requests
  reach `/v1` auth and answer locally (`401` when unauthenticated, `503 readings_disabled` JSON with
  `Cache-Control: no-store` when authenticated, rather than a bare empty `503`), while
  `POST /v1/provimux/session-route*` keeps its existing Home-heartbeat behavior.
- **Timeouts & backoff:**
  - **Quick direct** (when a usable Protocol-3 mirror is known): `1,500 ms` TTFB / `15,000 ms` body.
  - **Mirror:** `3,000 ms` TTFB / `5,000 ms` total.
  - **Patient direct** (when no usable mirror exists—unconfigured, non-Protocol-3, or suppressed mirror): `30,000 ms`
    total.
  - **Direct cooldown & mirror suppression:** an unreachable quick-direct failure starts a `15 min` direct cooldown. On
    the mirror leg, `/meta` `404` suppresses that gateway target permanently for the process and clears direct cooldown
    (the round keeps the held catalog and the next round uses the `30,000 ms` direct clock); `503 readings_disabled` or a
    stale/conflicting generation suppresses the mirror for `15 min`; `503 readings_unavailable` and other transient
    mirror errors suppress it for `30 s`. Changing the gateway URL or API key creates a fresh mirror record;
    `/provimux-refresh` re-reads the gateway model list and calls `ensureProviders` with `signal` only (not `force`),
    which still triggers a `30,000 ms` direct probe once a mirror `/meta` `404` has suppressed the mirror and cleared
    cooldown, whereas paired `pi-cache-keeper`'s `/cache-keeper-refresh` passes `force: true` over `provimux:bridge:v4`
    to bypass both cooldown and suppression immediately and clear the absent-shard set to re-probe.
- **Notices & offline mode:** `pi-provimux` emits at most one discreet warning per Pi session when fallback serves a
  round (`ctx.ui.notify(..., "warning")` in UI sessions, or stderr otherwise; queued across startup if it occurs before
  `session_start`), and at most one stale-mirror warning per `15 min` suppression window. Offline mode (`pi --offline`
  or `PI_OFFLINE` set to `1`, `true`, or `yes`) makes zero direct or mirror requests and uses the cached disk snapshot
  only.
- **`pi-cache-keeper` interaction:** a paired `pi-cache-keeper` inherits the fallback transparently over
  `provimux:bridge:v4` and writes no standalone cache file. Standalone `pi-cache-keeper` remains direct-only (only the
  mirrored shared `readings/` files track the optional router seam; zero keeper-owned behavior changes).
- **Standalone proxy guidance (without Provimux):** when running without Provimux behind a restricted network,
  configure Pi's `httpProxy` setting in `<agentDir>/settings.json` or Node/Pi proxy environment variables (`HTTP_PROXY`,
  `HTTPS_PROXY`, and `NO_PROXY`).

## Multi-folder SDK usage

Pi's `DefaultResourceLoader` (`1.8.0` through `1.9.0`) does not pass `agentDir` onto `ExtensionAPI`, so
`getAgentDir()` reads only process-level environment (`PI_CODING_AGENT_DIR`). In a same-process Pi SDK host running
multiple agent folders (or sharing one `EventBus`), pass explicit `agentDir` (and optional `instanceScope` when sharing
an `EventBus`) using the named `createProvimuxExtension` factory exported alongside `export default` from
`./extensions/index.ts`:

```ts
import { createAgentSessionServices } from "@earendil-works/pi-coding-agent";
import { createProvimuxExtension } from "pi-provimux/extensions/index.ts";

const services = await createAgentSessionServices({
  cwd,
  agentDir: folderA,
  resourceLoaderOptions: {
    extensionFactories: [
      {
        name: "pi-provimux",
        factory: createProvimuxExtension({
          agentDir: folderA,
          instanceScope: "tenant-a", // optional; required if two instances share one EventBus
        }),
      },
    ],
  },
});
```

Each instance isolates its canonical startup record, `ReadingsClient`, `PauseController`, `provimux:bridge:v4` scope,
and authenticated Codex WebSocket sockets (import from `./extensions/index.ts` when loading from a local checkout).
Because `pi-provimux` ships TypeScript source under `extensions/`, Node SDK hosts importing `createProvimuxExtension`
directly need a TypeScript-capable loader such as `jiti` or `tsx`, or a runtime like Bun (plain `node` rejects `.ts`
inside `node_modules` and parameter properties). If you pair `pi-cache-keeper` on a shared `EventBus`, pass the same
`(agentDir, instanceScope)` to both extensions. Standard CLI usage continues to load `export default`.

## Troubleshooting

- **No models loaded / saved key ignored:** if you edited `baseUrl` or hand-wrote `apiKey` in `provimux.json` without a
  matching `apiKeyFor`, `pi-provimux` refuses to send the key. Run `/login Provimux` to bind it, or set
  `PROVIMUX_API_KEY`.
- **All prices and limits show `0` / `?/unknown`:** expected with plain CLIProxyAPI, Provimux `< 8.1.15-pmx.2`, or
  Provimux returning HTTP `406` (Home mode / unsupported protocol). Upgrade Provimux to `>= 8.1.15-pmx.2` for full
  protocol-3 metadata.
- **Slow or unreachable gateway / HTTP `401`:** when a matching `provimux-models.json` exists, startup waits up to 3 s
  before serving the cache (60 s remote timeout); a late response updates the cache for the next start and notifies what
  changed. On cold `401` or network failure, fix credentials via `/login Provimux` or restart Pi once the server is up.
- **Offline cold start fails with no models:** start once online (or run `/provimux-refresh`) so `provimux-models.json`
  and `tmp/providers-dev-readings.json` are populated, then restart.
- **One-shot run exits with code 1 on `--thinking` / `--model provimux/<id>:<level>`:** in `-p` and `--mode json`,
  asking for a thinking level not supported by every account behind the model is refused before sending. Pick one of
  the listed levels (or omit `--thinking`).
- **Dropped streams & compaction:** transient `closed network connection` errors are normalized so Pi retries the turn.
  After `/compact`, threshold compaction, or overflow recovery, `pi-provimux` closes this session's Codex WebSocket so
  server-side context matches the compacted prompt.
- **Reset local caches:** delete `~/.pi/agent/provimux-models.json` and/or
  `~/.pi/agent/tmp/providers-dev-readings.json` and restart Pi.

## Subscription logins & maintainer docs

Provimux can also route through subscription logins you own; you are responsible for complying with each provider's
terms.

- [Subscription logins reference](https://github.com/ngvoicu/pi-provimux/blob/main/docs/logins.md)
- [Maintainer & protocol reference](https://github.com/ngvoicu/pi-provimux/blob/main/docs/reference.md) (request formats,
  protocol-3 receipt stripping & 5-gate completion, regime settlement, `provimux:bridge:v4`, cache files)
- [Clean architecture design spec](https://github.com/ngvoicu/pi-provimux/blob/main/docs/design/clean-architecture.md)
- [Upstream tracking & release policy](https://github.com/ngvoicu/pi-provimux/blob/main/docs/FOLLOWING.md)

## Credits

`pi-provimux` is a fork of [pi-cliproxyapi-provider](https://github.com/router-for-me/pi-cliproxyapi-provider) by
[Router-For.ME](https://github.com/router-for-me) (MIT). Thank you to Router-For.ME for the original extension and for
[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI).

## License

MIT. See [LICENSE](LICENSE).
