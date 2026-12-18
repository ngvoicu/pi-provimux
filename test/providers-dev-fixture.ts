/**
 * providers.dev test fixture backed by the pinned `test/fixtures/examples.json` snapshot plus synthetic worked-example
 * providers (`acme`, `acme-plan`), all as `/api/v3` sends them. The request facts (`request` blocks) are this fixture's
 * own, whatever the snapshot carries: `publishedRequest` gives them for a reading by its ref.
 *
 * Served as the Provimux gateway holds it, at `<gateway>/v1/provimux/readings/v3/meta` and
 * `<gateway>/v1/provimux/readings/v3/readings/{provider}`, with contract-3 envelopes, ETags, and 304 Not Modified
 * responses. pi-provimux reads nothing from providers.dev itself: a test whose fetch is asked for it fails.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createGatewayReadingsClient, type GatewayReadingsOptions, mirrorOf } from "../extensions/readings/fallback.ts";
import {
	type Card,
	createReadingsCatalog,
	decodeReading,
	type Meta,
	type ProviderReadings,
	parseProviderReadings,
	type Reading,
	type ReadingJSON,
	type ReadingsCatalog,
	type Ref,
	type RequestFacts,
	type Source,
	type Table,
} from "../extensions/readings/index.ts";

interface RawExamplesFile {
	contract_version: 3;
	dataset_version: string;
	generated_at: string;
	directory: Meta["directory"];
	providers: ProviderReadings[];
	cases: unknown[];
}

/** The readings a test serves: providers.dev's meta and each provider's shard, as sent. */
export interface ReadingsDataset {
	meta: Meta;
	providers: Map<string, ProviderReadings>;
}

const RAW_EXAMPLES: RawExamplesFile = JSON.parse(
	readFileSync(new URL("./fixtures/examples.json", import.meta.url), "utf8"),
);

const DATE = "2026-12-04";

/** Decoded request facts: every fact unknown (`null`) but those given. */
export const requestFacts = (stated: Partial<RequestFacts> = {}): RequestFacts => ({
	api_version: null,
	thinking_types: null,
	temperature: null,
	tools_strict: null,
	tools_updates: null,
	tools_freeform: null,
	tools_search: null,
	system_updates: null,
	cache_targets: null,
	...stated,
});

/** One API's `request` block as providers.dev sends it. */
export type RequestBlock = Record<string, unknown>;

/**
 * The `thinking.type` values each Claude model accepts, from the matrix on Anthropic's Thinking page: `true` where a
 * cell names a thinking mode, `false` for a 400 error, left out where a cell states a condition.
 */
const ADAPTIVE_ONLY = { adaptive: true, enabled: false, between_tools: false, disabled: false };
const ADAPTIVE_OFF = { adaptive: true, enabled: false, between_tools: false, disabled: true };
const ADAPTIVE_EXTENDED_OFF = { adaptive: true, enabled: true, between_tools: false, disabled: true };
const EXTENDED_OFF = { adaptive: false, enabled: true, between_tools: false, disabled: true };
export const CLAUDE_THINKING: Readonly<Record<string, Readonly<Record<string, boolean>>>> = {
	"claude-opus-5-5": ADAPTIVE_ONLY,
	"claude-sonnet-5-5": { adaptive: true, enabled: false, disabled: false },
	"claude-haiku-5-5": { adaptive: true, enabled: false, between_tools: false },
	"claude-fable-5-2": ADAPTIVE_ONLY,
	"claude-fable-5-1": ADAPTIVE_ONLY,
	"claude-fable-5": ADAPTIVE_ONLY,
	"claude-opus-5": { adaptive: true, enabled: false, between_tools: false },
	"claude-sonnet-5": ADAPTIVE_OFF,
	"claude-opus-4-8": ADAPTIVE_OFF,
	"claude-opus-4-7": ADAPTIVE_OFF,
	"claude-opus-4-6": ADAPTIVE_EXTENDED_OFF,
	"claude-sonnet-4-6": ADAPTIVE_EXTENDED_OFF,
	"claude-opus-4-5": EXTENDED_OFF,
	"claude-opus-4-5-20251101": EXTENDED_OFF,
	"claude-sonnet-4-5-20250929": EXTENDED_OFF,
	"claude-haiku-4-5": EXTENDED_OFF,
	"claude-haiku-4-5-20251001": EXTENDED_OFF,
};
/** The Claude models that take a non-default `temperature` on API version 2023-06-01: 4.6 and earlier. */
const CLAUDE_TEMPERATURE = new Set([
	"claude-opus-4-6",
	"claude-sonnet-4-6",
	"claude-opus-4-5",
	"claude-opus-4-5-20251101",
	"claude-sonnet-4-5-20250929",
	"claude-haiku-4-5",
	"claude-haiku-4-5-20251001",
]);
/** The Claude models whose tool list and system prompt may change mid-conversation (models.dev). */
const CLAUDE_MID_CONVERSATION = new Set([
	"claude-fable-5",
	"claude-fable-5-1",
	"claude-fable-5-2",
	"claude-haiku-5-5",
	"claude-opus-4-8",
	"claude-opus-5",
	"claude-opus-5-5",
	"claude-sonnet-5-5",
]);

/** A Claude model's Messages block: Anthropic's thinking and temperature facts, models.dev's tool facts. */
export function claudeMessagesBlock(model: string): RequestBlock | undefined {
	const thinking = CLAUDE_THINKING[model];
	if (!thinking) return undefined;
	const midConversation = CLAUDE_MID_CONVERSATION.has(model);
	return {
		source: "models.dev",
		sources: { thinking_types: "provider-docs", temperature: "provider-docs" },
		api_version: "2023-06-01",
		thinking_types: { ...thinking },
		temperature: CLAUDE_TEMPERATURE.has(model),
		tools_strict: true,
		...(midConversation ? { tools_updates: ["add", "remove", "replace"] } : {}),
		...(midConversation || model === "claude-sonnet-5" ? { system_updates: true } : {}),
		cache_rules: { explicit: { min_tokens: 1024, max_breakpoints: 4, targets: ["tools", "system", "messages"] } },
	};
}

/** An OpenAI model's Responses block (models.dev's per-API facts). */
export const OPENAI_RESPONSES_BLOCK: RequestBlock = {
	source: "models.dev",
	tools_strict: true,
	tools_freeform: ["text", "lark", "regex"],
	tools_updates: ["add"],
	tools_search: true,
	system_updates: true,
};

/**
 * The request blocks this fixture publishes for a reading: Messages for a Claude model Anthropic's table names, on
 * `anthropic` and on `claude-subscription` (which serves the same API); Responses for an `openai` reading served on
 * it. None for any other reading.
 */
export function publishedRequest(provider: string, reading: ReadingJSON): Record<string, RequestBlock> | undefined {
	if (provider === "anthropic" || provider === "claude-subscription") {
		const messages = claudeMessagesBlock(reading.model);
		return messages ? { messages } : undefined;
	}
	if (provider === "openai" && reading.apis?.includes("responses"))
		return { responses: { ...OPENAI_RESPONSES_BLOCK } };
	return undefined;
}

/** A reading with exactly the fixture's request blocks for it. */
function withPublishedRequest(provider: string, reading: ReadingJSON): ReadingJSON {
	const { request: _snapshot, ...rest } = reading;
	const request = publishedRequest(provider, reading);
	return request ? { ...rest, request } : rest;
}

/** Set one API's request block on a served reading; `undefined` removes it (and `request` once empty). */
export function setRequest(reading: ReadingJSON, api: string, block: RequestBlock | undefined): void {
	const rd = reading as { request?: Record<string, RequestBlock> };
	const request = { ...rd.request };
	if (block === undefined) delete request[api];
	else request[api] = block;
	if (Object.keys(request).length > 0) rd.request = request;
	else delete rd.request;
}

/** The dataset as published before providers.dev stated request facts: no reading has a `request` block. */
export function withoutRequests(data: ReadingsDataset): ReadingsDataset {
	for (const shard of data.providers.values()) {
		shard.readings = shard.readings.map(({ request: _request, ...rest }) => rest);
	}
	return data;
}
const limit = (value: number, source: Source = "providers.dev") => ({ value, source, date: DATE });
const ttl = (value: string) => ({
	location: "body" as const,
	scope: "request" as const,
	path: "/cache_control/ttl",
	value,
});

/** A synthetic worked-example reading (`acme/*`, `acme-plan/*`). */
function makeSyntheticReading(opts: {
	model: string;
	access: "api" | "subscription";
	billing: "per_use" | "included";
	reference?: { ref: Ref; text: Table<Card | null> };
	inputWindow: number;
	inputWindowSource?: Source;
	maxOutput: number;
	maxOutputSource?: Source;
	levels: string[];
	inputKinds: string[];
	rates: Table<Card | null>;
	serviceTiers?: string[];
	hasCache?: boolean;
}): ReadingJSON {
	return {
		model: opts.model,
		name: opts.model,
		access: opts.access,
		limits: {
			input_window: limit(opts.inputWindow, opts.inputWindowSource),
			max_output: limit(opts.maxOutput, opts.maxOutputSource),
		},
		modalities: { input: opts.inputKinds, output: ["text"] },
		effort_levels: opts.levels,
		apis: ["responses", "messages"],
		// Whether either API takes an effort change mid-session is not known.
		effort_updates: { responses: null, messages: null },
		...(opts.serviceTiers ? { service_tiers: opts.serviceTiers } : {}),
		price: {
			...(opts.rates.length > 0 ? { text: opts.rates } : {}),
			source: "providers.dev",
			date: DATE,
			billing: [{ when: {}, value: opts.billing }],
			...(opts.reference ? { reference: { status: "known", ...opts.reference } } : {}),
		},
		cache: opts.hasCache
			? {
					support: "yes",
					short_profile: "5m",
					long_profile: "1h",
					profiles: { "5m": { retention_s: 300, rely_on_s: 300 }, "1h": { retention_s: 3600, rely_on_s: 3600 } },
					regimes: [
						{ when: { cache_hint: "1h" }, value: "1h" },
						{ when: { cache_hint: "5m" }, value: "5m" },
						{ when: { cache_hint: "none" }, value: "5m" },
						{ when: {}, value: "5m" },
					],
					retention: {
						options: [
							{ profile: "5m", settings: [ttl("5m")] },
							{ profile: "1h", settings: [ttl("1h")] },
						],
					},
				}
			: { support: "unknown" },
	};
}

function buildSyntheticProviders(): ProviderReadings[] {
	const largeRates: Table<Card | null> = [
		{
			when: {
				service_tier: "standard",
				context_tokens_gt: 200_000,
				date_range: { from: null, until: "2027-02-01" },
			},
			value: { input: 4, output: 15, cache_read: 0.2, cache_write: { "5m": 5, "1h": 8, "*": 5 } },
		},
		{
			when: { service_tier: "standard", date_range: { from: null, until: "2027-02-01" } },
			value: { input: 2, output: 10, cache_read: 0.2, cache_write: { "5m": 2.5, "1h": 4, "*": 2.5 } },
		},
		{
			when: { service_tier: "standard", context_tokens_gt: 200_000 },
			value: { input: 6, output: 22.5, cache_read: 0.3, cache_write: { "5m": 7.5, "1h": 12, "*": 7.5 } },
		},
		{
			when: { service_tier: "standard" },
			value: { input: 3, output: 15, cache_read: 0.3, cache_write: { "5m": 3.75, "1h": 6, "*": 3.75 } },
		},
	];
	const smallRates: Table<Card | null> = [
		{
			when: { service_tier: "standard" },
			value: { input: 0.5, output: 2, cache_read: 0.05, cache_write: { "*": 0.5 } },
		},
	];
	const fastRates: Table<Card | null> = [
		{
			when: { service_tier: "standard", context_tokens_gt: 100_000 },
			value: { input: 3, output: 15, cache_read: 0.3, cache_write: { "*": 3.75 } },
		},
		{
			when: { service_tier: "standard" },
			value: { input: 2, output: 10, cache_read: 0.2, cache_write: { "*": 2.5 } },
		},
		{
			when: { service_tier: "priority" },
			value: { input: 4, output: 20, cache_read: 0.4, cache_write: { "*": 5 } },
		},
	];
	const levels = ["low", "medium", "high"];

	const acmeLarge = makeSyntheticReading({
		model: "acme-large",
		access: "api",
		billing: "per_use",
		inputWindow: 400_000,
		maxOutput: 64_000,
		levels,
		inputKinds: ["text", "image"],
		rates: largeRates,
		hasCache: true,
	});
	const acmeSmall = makeSyntheticReading({
		model: "acme-small",
		access: "api",
		billing: "per_use",
		inputWindow: 120_000,
		inputWindowSource: "listing",
		maxOutput: 32_000,
		levels,
		inputKinds: ["text"],
		rates: smallRates,
	});
	const acmeFast = makeSyntheticReading({
		model: "acme-fast",
		access: "api",
		billing: "per_use",
		inputWindow: 400_000,
		maxOutput: 64_000,
		levels,
		inputKinds: ["text", "image"],
		rates: fastRates,
		serviceTiers: ["standard", "priority"],
		hasCache: true,
	});
	const acmePlanLarge = makeSyntheticReading({
		model: "acme-large",
		access: "subscription",
		billing: "included",
		reference: { ref: "acme/acme-large", text: largeRates },
		inputWindow: 400_000,
		maxOutput: 64_000,
		levels,
		inputKinds: ["text", "image"],
		rates: largeRates,
		hasCache: true,
	});
	const acmePlanOld = makeSyntheticReading({
		model: "acme-old",
		access: "subscription",
		billing: "included",
		inputWindow: 100_000,
		inputWindowSource: "listing",
		maxOutput: 16_000,
		maxOutputSource: "listing",
		levels,
		inputKinds: ["text"],
		rates: [],
	});

	return [
		parseProviderReadings({ provider: "acme", readings: [acmeLarge, acmeSmall, acmeFast] }),
		parseProviderReadings({ provider: "acme-plan", readings: [acmePlanLarge, acmePlanOld] }),
	];
}

const BASE_SYNTHETIC = buildSyntheticProviders();

/** Fresh mutable copy of the dataset (all `examples.json` providers + `acme` / `acme-plan`). */
export function exampleDataset(): ReadingsDataset {
	const providers = new Map<string, ProviderReadings>();
	for (const p of [...RAW_EXAMPLES.providers, ...BASE_SYNTHETIC]) {
		const shard = structuredClone(p);
		providers.set(p.provider, {
			...shard,
			readings: shard.readings.map((reading) => withPublishedRequest(p.provider, reading)),
		});
	}
	const meta: Meta = {
		contract_version: 3,
		dataset_version: RAW_EXAMPLES.dataset_version,
		generated_at: RAW_EXAMPLES.generated_at,
		directory: {
			providers: [
				...new Set([...RAW_EXAMPLES.directory.providers, ...BASE_SYNTHETIC.map((p) => p.provider)]),
			].sort(),
			pi_routes: structuredClone(RAW_EXAMPLES.directory.pi_routes),
		},
	};
	return { meta, providers };
}

/** Build a `ReadingsCatalog` directly from a dataset. */
export function catalogOf(data: ReadingsDataset, latest = true): ReadingsCatalog {
	return createReadingsCatalog(data.meta, data.providers.values(), latest);
}

/** The wire reading at `<provider>/<model>`, as served: a test may change it before serving. */
export function readingOf(data: ReadingsDataset, ref: string): ReadingJSON | undefined {
	const slash = ref.indexOf("/");
	if (slash <= 0) return undefined;
	const provider = ref.slice(0, slash);
	const model = ref.slice(slash + 1);
	return data.providers.get(provider)?.readings.find((r) => r.model === model);
}

/** Copy an entry `from` under a new `<provider>/<model>` ref in `data`, replacing any existing entry at `ref`. */
export function withEntry(data: ReadingsDataset, ref: string, from = "acme/acme-large"): ReadingsDataset {
	const slash = ref.indexOf("/");
	const provider = ref.slice(0, slash);
	const model = ref.slice(slash + 1);
	const source = readingOf(data, from);
	if (!source) throw new Error(`withEntry: unknown source ref ${from}`);
	const { variants: _variants, ...rest } = structuredClone(source);
	return withReadings(data, provider, [withPublishedRequest(provider, { ...rest, model, name: model })]);
}

/** Served readings in a provider's shard, in place of any of the same model; the provider listed in the directory. */
export function withReadings(
	data: ReadingsDataset,
	provider: string,
	readings: readonly ReadingJSON[],
): ReadingsDataset {
	const models = new Set(readings.map((reading) => reading.model));
	const existing = data.providers.get(provider);
	data.providers.set(provider, {
		provider,
		readings: [...(existing?.readings.filter((reading) => !models.has(reading.model)) ?? []), ...readings],
	});
	if (!data.meta.directory.providers.includes(provider)) {
		data.meta = {
			...data.meta,
			directory: {
				...data.meta.directory,
				providers: [...data.meta.directory.providers, provider].sort(),
			},
		};
	}
	return data;
}

/** Add `ref` with standard ($2/$10/$0.20/$2.50), Fast `priority` ($4/$20/$0.40/$5), and Ultra Fast `ultrafast` ($12/$60/$1.20/$15). */
export function withServiceTiers(data: ReadingsDataset, ref: string): ReadingsDataset {
	withEntry(data, ref, "acme/acme-fast");
	const rd = readingOf(data, ref) as { service_tiers?: string[]; price: { text?: Table<Card | null> } };
	rd.service_tiers = ["standard", "priority", "ultrafast"];
	rd.price.text = [
		{
			when: { service_tier: "standard" },
			value: { input: 2, output: 10, cache_read: 0.2, cache_write: { "*": 2.5 } },
		},
		{
			when: { service_tier: "priority" },
			value: { input: 4, output: 20, cache_read: 0.4, cache_write: { "*": 5 } },
		},
		{
			when: { service_tier: "ultrafast" },
			value: { input: 12, output: 60, cache_read: 1.2, cache_write: { "*": 15 } },
		},
	];
	return data;
}

/**
 * Set a served reading's effort: its levels, its default (`null` leaves it out), and its switch on every API it is
 * served on (`false` leaves the APIs out). A field not given is kept.
 */
export function setEffort(
	reading: ReadingJSON,
	effort: { levels?: readonly string[]; default?: string | null; updates?: boolean | null },
): void {
	const rd = reading as { -readonly [K in keyof ReadingJSON]: ReadingJSON[K] };
	if (effort.levels !== undefined) rd.effort_levels = effort.levels;
	if (effort.default === null) delete rd.effort_default;
	else if (effort.default !== undefined) rd.effort_default = effort.default;
	if (effort.updates === false) delete rd.effort_updates;
	else if (effort.updates !== undefined) {
		const updates = effort.updates;
		rd.effort_updates = Object.fromEntries((rd.apis ?? []).map((api) => [api, updates]));
	}
}

/** Every providers.dev URL a test's fetch was asked for, which test/setup.ts fails the test on. */
const directRequests: string[] = [];

/** The providers.dev URLs asked for since the last call. */
export const takeDirectRequests = (): string[] => directRequests.splice(0);

/**
 * Serve `<gateway>/v1/provimux/readings/v3/meta` and `<gateway>/v1/provimux/readings/v3/readings/{provider}` from
 * `data`, at any gateway, with ETag and 304 Not Modified handling; a provider it does not hold is `404
 * reading_not_cached`, as Provimux answers. Returns undefined for other URLs, and refuses (and records) any request to
 * providers.dev.
 */
export function gatewayReadingsAnswer(
	data: ReadingsDataset,
	url: string,
	init?: { headers?: unknown },
	asked?: string[],
): Response | undefined {
	const parsed = new URL(url);
	if (parsed.hostname === "providers.dev") {
		directRequests.push(url);
		throw new Error(`pi-provimux asked providers.dev directly: ${url}`);
	}
	const path = parsed.pathname.match(/\/v1\/provimux\/readings\/v3(\/.*)$/)?.[1];
	if (path === undefined) return undefined;
	const ifNoneMatch = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get("if-none-match");
	asked?.push(ifNoneMatch ? `${path} (If-None-Match)` : path);
	const respond = (body: unknown) => {
		const json = JSON.stringify(body);
		const etag = `"${createHash("sha256").update(json).digest("hex").slice(0, 16)}"`;
		if (ifNoneMatch === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
		return new Response(json, { status: 200, headers: { "Content-Type": "application/json", ETag: etag } });
	};
	const refuse = (code: string) => Response.json({ error: { code, message: code } }, { status: 404 });
	if (path === "/meta") return respond(data.meta);
	const match = path.match(/^\/readings\/([^/]+)$/);
	if (!match) return refuse("not_found");
	const shard = data.providers.get(decodeURIComponent(match[1]!));
	if (!shard) return refuse("reading_not_cached");
	const { contract_version, dataset_version, generated_at } = data.meta;
	return respond({ meta: { contract_version, dataset_version, generated_at }, data: shard });
}

/** A readings client as pi-provimux makes them, reading the gateway at `gateway` (any, by default) alone. */
export const gatewayReadingsClient = (
	options: Omit<GatewayReadingsOptions, "mirror"> & { gateway?: string; apiKey?: string } = {},
) => {
	const { gateway = "http://gateway.invalid", apiKey = "sk", ...client } = options;
	return createGatewayReadingsClient({ ...client, mirror: () => mirrorOf(gateway, apiKey) });
};

/** A hand-built reading for `ref`: flat per-use text rates and one short cache profile, with wire overrides. */
export function makeReading(ref: Ref, overrides: Partial<ReadingJSON> = {}): Reading {
	const [provider, ...rest] = ref.split("/");
	const model = rest.join("/");
	return decodeReading(provider!, {
		model,
		name: model,
		release_date: "2026-01-01",
		access: "api",
		limits: { input_window: limit(200_000), max_output: limit(16_000) },
		modalities: { input: ["text"], output: ["text"] },
		apis: ["responses"],
		cache: { support: "yes", short_profile: "short", profiles: { short: { retention_s: 300, rely_on_s: 300 } } },
		price: {
			text: [{ when: {}, value: { input: 2, output: 10, cache_read: 0.2, cache_write: { "*": 2.5 } } }],
			billing: [{ when: {}, value: "per_use" }],
		},
		...overrides,
	});
}
