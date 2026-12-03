// The providers.dev entries a Provimux names (its accounts' `answered`, each answer's `X-Provimux-Entry`): read from its
// list and its answers, told to other extensions as they are, with no value and no figures, and never worked out from a
// model's name, a credential or a host.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	decodeWireValue,
	entriesNamed,
	GatewayList,
	type ListedSources,
	type SourcesReader,
} from "../extensions/gateway-list.ts";
import { fetchModelSources } from "../extensions/lib.ts";
import { parseAccounts } from "../extensions/sources.ts";
import {
	ANSWERED_EVENT,
	type AnswerCallbacks,
	answeredOptions,
	ENTRY_EVENT,
	type ModelAccounts,
	REQUEST_EVENT,
	routeOf,
	routesOfSources,
	UPSTREAMS_EVENT,
	UpstreamsAnnouncer,
} from "../extensions/upstreams.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const OPENROUTER = "openrouter/anthropic/claude-fable-5.2";
const LOGIN_ENTRY = "claude-subscription/claude-fable-5-2";
const LOGIN = { provider: "claude-subscription", model: "claude-fable-5-2", subscription: true, entry: LOGIN_ENTRY };
const KEY = { provider: "openrouter", model: "anthropic/claude-fable-5.2", subscription: false, entry: OPENROUTER };

describe("an answer's entry as it is written on the wire", () => {
	it("is percent-decoded as UTF-8; a form that can't be read is none", () => {
		expect(decodeWireValue(OPENROUTER)).toBe(OPENROUTER);
		expect(decodeWireValue("house/model%20v3%25")).toBe("house/model v3%");
		expect(decodeWireValue("lab/mod%C3%A8le")).toBe("lab/modèle");
		expect(decodeWireValue("lab/%ZZ")).toBeUndefined();
		expect(decodeWireValue("lab/%C3")).toBeUndefined();
	});
});

const row = (answered?: unknown, extra: Record<string, unknown> = {}) => ({
	provider: "claude",
	kind: "oauth",
	priority: 5,
	account: "a.aaaaaaaaaaaaaaaaaaaa",
	...(answered === undefined ? {} : { answered }),
	...extra,
});

describe("the model list", () => {
	it("is asked once, as contract 2 (include=entries): every account's marker, named entries, expected entry and adds", async () => {
		const urls: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				urls.push(url);
				const answered = [{ entry: LOGIN_ENTRY }, { entry: null }, { entry: LOGIN_ENTRY }, { entry: OPENROUTER }];
				return new Response(
					JSON.stringify({
						object: "list",
						contract: 2,
						data: [
							{
								id: "claude-fable-5-2",
								owned_by: "anthropic",
								accounts: [
									row(answered),
									row([], { kind: "apikey", expected: OPENROUTER, adds: { "cache.retention": "1h", x: 1 } }),
								],
							},
						],
					}),
				);
			}),
		);
		const sources = await fetchModelSources("http://gw/v1/models", "k");
		expect(urls).toEqual(["http://gw/v1/models?include=entries"]);
		expect(sources.answers).toBe(true);
		expect(sources.accounts.get("claude-fable-5-2")).toEqual([
			{
				provider: "claude",
				kind: "oauth",
				priority: 5,
				account: "a.aaaaaaaaaaaaaaaaaaaa",
				answered: [LOGIN_ENTRY, OPENROUTER],
			},
			// What the gateway states it expects and adds, where it states it (D2).
			{
				provider: "claude",
				kind: "apikey",
				priority: 5,
				account: "a.aaaaaaaaaaaaaaaaaaaa",
				expected: OPENROUTER,
				// Its adds holds x: 1, which is not read: not stated in a form read whole (no addsStated).
				adds: { "cache.retention": "1h" },
			},
		]);
		expect([...entriesNamed(sources)].sort()).toEqual([LOGIN_ENTRY, OPENROUTER]);
	});

	it("a gateway whose answer is not contract 2 (an older Provimux, a CLIProxyAPI) is asked nothing more: no entry", async () => {
		const urls: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				urls.push(url);
				// An older Provimux: its list with accounts that name entries, without `contract: 2`.
				return Response.json({ data: [{ id: "claude-fable-5-2", accounts: [row([{ entry: LOGIN_ENTRY }])] }] });
			}),
		);
		const sources = await fetchModelSources("http://gw/v1/models", "k");
		expect(urls).toEqual(["http://gw/v1/models?include=entries"]);
		expect(sources.read).toBe(true);
		expect(sources.answers).toBeUndefined();
		expect(sources.accounts.size).toBe(0);
		expect(entriesNamed(sources).size).toBe(0);
	});

	it("a list whose accounts record nothing (plain CLIProxyAPI) names no entry", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({ contract: 2, data: [{ id: "opus", accounts: [row()] }] }))),
		);
		const sources = await fetchModelSources("http://gw/v1/models", "k");
		expect(sources.answers).toBeUndefined();
		expect(entriesNamed(sources).size).toBe(0);
	});
});

describe("routes", () => {
	const route = (rows: unknown[]) =>
		routeOf("claude-fable-5-2", {
			owners: { "claude-fable-5-2": "anthropic" },
			accounts: { "claude-fable-5-2": parseAccounts(rows) },
		});
	const openrouter = (answered?: unknown[]) => ({
		provider: "openai-compatible-openrouter",
		kind: "apikey",
		priority: 0,
		host: "openrouter.ai",
		...(answered ? { answered } : {}),
	});

	it("are the entries the accounts named: those tried first, then the fallbacks", () => {
		expect(route([row([{ entry: LOGIN_ENTRY }]), openrouter([{ entry: OPENROUTER }])])).toEqual({
			upstreams: [LOGIN],
			fallbacks: [KEY],
		});
	});

	it("never from a credential, a host or an owner: an account that named nothing makes the route unknown", () => {
		expect(route([row(), openrouter()])).toEqual({ upstreams: [] });
		expect(route([row([]), openrouter([{ entry: OPENROUTER }])])).toEqual({ upstreams: [], fallbacks: [KEY] });
		// No account listed (plain CLIProxyAPI): nothing, whatever the owner.
		expect(routeOf("claude-fable-5-2", { owners: { "claude-fable-5-2": "anthropic" }, accounts: {} })).toEqual({
			upstreams: [],
		});
	});

	it("the entry the gateway expects for an account (D2), where its answers named none", () => {
		expect(route([row([], { expected: LOGIN_ENTRY })])).toEqual({ upstreams: [LOGIN] });
	});
});

describe("the read an answer brings", () => {
	const sources = (entries: string[]): ListedSources => ({
		owners: new Map(),
		accounts: new Map([
			[
				"claude-fable-5-2",
				[{ provider: "x", kind: "apikey", priority: 0, ...(entries.length > 0 ? { answered: entries } : {}) }],
			],
		]),
		answers: true,
		read: true,
	});
	const failedRead = (): ListedSources => ({ owners: new Map(), accounts: new Map() });
	const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

	it("is one read for an entry the list names for no account, never one per answer", async () => {
		const reader = vi.fn(async (..._args: Parameters<SourcesReader>) => sources([]));
		const gateway = new GatewayList(reader, () => ({ plainModelsUrl: "http://gw/v1/models", apiKey: "k" }));
		await gateway.read("http://gw/v1/models", "k");
		expect(gateway.namesEntries).toBe(true);
		reader.mockClear();
		reader.mockResolvedValue(sources([OPENROUTER]));
		gateway.noteAnswer(OPENROUTER, "claude-fable-5-2");
		gateway.noteAnswer(OPENROUTER, "claude-fable-5-2");
		await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(1));
		await settle();
		// Named by the list: nothing to read.
		reader.mockClear();
		gateway.forgetReads();
		gateway.noteAnswer(OPENROUTER, "claude-fable-5-2");
		await settle();
		expect(reader).not.toHaveBeenCalled();
	});

	it("a read that failed is not remembered as done: the next answer naming the entry reads again", async () => {
		const reader = vi.fn(async (..._args: Parameters<SourcesReader>) => sources([]));
		const gateway = new GatewayList(reader, () => ({ plainModelsUrl: "http://gw/v1/models", apiKey: "k" }));
		await gateway.read("http://gw/v1/models", "k");
		reader.mockClear();
		reader.mockResolvedValueOnce(failedRead());
		gateway.noteAnswer("openrouter/x", "claude-fable-5-2");
		await settle();
		reader.mockResolvedValue(sources(["openrouter/x"]));
		for (let i = 0; i < 4; i++) {
			gateway.noteAnswer("openrouter/x", "claude-fable-5-2");
			await settle();
		}
		expect(reader).toHaveBeenCalledTimes(2);
		// A read that threw counts as failed too.
		reader.mockClear();
		reader.mockRejectedValueOnce(new Error("down"));
		gateway.noteAnswer("openrouter/y", "claude-fable-5-2");
		await settle();
		gateway.noteAnswer("openrouter/y", "claude-fable-5-2");
		await settle();
		expect(reader).toHaveBeenCalledTimes(2);
	});

	it("tells whoever listens what the read said: the models are then registered again for the new entries", async () => {
		const reader = vi.fn(async (..._args: Parameters<SourcesReader>) => sources([]));
		const gateway = new GatewayList(reader, () => ({ plainModelsUrl: "http://gw/v1/models", apiKey: "k" }));
		const heard: string[][] = [];
		gateway.onChange((listed) => heard.push([...entriesNamed(listed)]));
		await gateway.read("http://gw/v1/models", "k");
		reader.mockResolvedValue(sources([LOGIN_ENTRY]));
		gateway.noteAnswer(LOGIN_ENTRY, "claude-fable-5-2");
		await vi.waitFor(() => expect(heard).toEqual([[], [LOGIN_ENTRY]]));
	});

	it("a gateway whose list names no entry is not known to name entries", async () => {
		const reader = vi.fn(
			async (): Promise<ListedSources> => ({ owners: new Map(), accounts: new Map(), read: true }),
		);
		const gateway = new GatewayList(reader, () => ({ plainModelsUrl: "http://gw/v1/models", apiKey: "k" }));
		await gateway.read("http://gw/v1/models", "k");
		expect(gateway.namesEntries).toBe(false);
	});
});

describe("the events", () => {
	/** pi as the tests of upstreams.test.ts stand it in: each call is a request of its own, with its own callbacks. */
	function fakePi() {
		const registered = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const listeners = new Map<string, (data: unknown) => void>();
		const emitted: Array<[string, unknown]> = [];
		type Sent = { provider: string; id: string };
		const session = {
			onResponse: () => undefined,
			onProviderStreamEvent: (data: unknown, model: Sent) =>
				registered.get("provider_stream_event")?.(
					{ type: "provider_stream_event", provider: model.provider, api: "x", model: model.id, data },
					{},
				),
		};
		const model = { provider: "provimux", id: "claude-fable-5-2" };
		const pi = {
			on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => registered.set(name, handler),
			events: {
				emit: (channel: string, data: unknown) => emitted.push([channel, data]),
				on: (channel: string, handler: (data: unknown) => void) => {
					listeners.set(channel, handler);
					return () => {};
				},
			},
		} as unknown as ExtensionAPI;
		/** An HTTP answer with these headers, then its stream's first event. */
		const respond = (headers: Record<string, string>) => {
			const sent = answeredOptions<AnswerCallbacks<Sent>>(session) as Required<AnswerCallbacks<Sent>>;
			sent.onResponse({ status: 200, headers }, model);
			sent.onProviderStreamEvent({ type: "message_start" }, model);
		};
		/** A Codex WebSocket turn: its response.created, no headers. */
		const created = (fields: Record<string, unknown>) => {
			const sent = answeredOptions<AnswerCallbacks<Sent>>(session) as Required<AnswerCallbacks<Sent>>;
			sent.onProviderStreamEvent({ type: "response.created", response: { id: "resp_1" }, ...fields }, model);
		};
		return { pi, listeners, emitted, respond, created };
	}

	const listed = (loginPriority: number, loginEntries: string[], keyEntries: string[]): ListedSources => ({
		owners: new Map([["claude-fable-5-2", "anthropic"]]),
		accounts: new Map([
			[
				"claude-fable-5-2",
				[
					{ provider: "claude", kind: "oauth", priority: loginPriority, answered: loginEntries },
					{
						provider: "openai-compatible-openrouter",
						kind: "apikey",
						priority: 1,
						host: "openrouter.ai",
						answered: keyEntries,
					},
				],
			],
		]),
		answers: true,
		read: true,
	});

	async function announcer(
		namesEntries: boolean | undefined,
		routes: ModelAccounts = routesOfSources(listed(5, [LOGIN_ENTRY], [OPENROUTER])),
	) {
		const fake = fakePi();
		const reader = vi.fn(async (): Promise<ListedSources> => ({ owners: new Map(), accounts: new Map() }));
		const gateway = new GatewayList(reader, () => null);
		gateway.namesEntries = namesEntries;
		const it = new UpstreamsAnnouncer(
			fake.pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			async () => routes,
			gateway,
		);
		it.register();
		fake.listeners.get(REQUEST_EVENT)!({});
		await it.announce();
		return fake;
	}

	it("the routes are the named entries, with no figures and no value", async () => {
		const { emitted } = await announcer(true);
		const told = emitted.find(([channel]) => channel === UPSTREAMS_EVENT)?.[1] as Record<string, unknown>;
		expect(told).toEqual({
			provider: "provimux",
			models: {
				"claude-fable-5-2": {
					upstreams: [LOGIN],
					fallbacks: [KEY],
					accounts: [
						// These rows carry no adds: {} as before, and not stated.
						{
							priority: 5,
							subscription: true,
							answered: [LOGIN_ENTRY],
							expected: null,
							adds: {},
							addsStated: false,
						},
						{
							priority: 1,
							subscription: false,
							answered: [OPENROUTER],
							expected: null,
							adds: {},
							addsStated: false,
						},
					],
				},
			},
		});
	});

	it("an answer's entry and account are told on their own, just before the answer, which is told as that entry", async () => {
		const { emitted, respond, created } = await announcer(true);
		emitted.length = 0;
		respond({
			"X-CPA-AUTH-KIND": "apikey",
			"X-CPA-AUTH-PROVIDER": "openai-compatible-openrouter",
			"X-CPA-AUTH-HOST": "openrouter.ai",
			"X-Provimux-Account": "a.dddddddddddddddddddd",
			"X-Provimux-Entry": OPENROUTER,
		});
		created({
			cpa_auth_kind: "oauth",
			cpa_auth_provider: "claude",
			provimux_account: "a.cccccccccccccccccccc",
			provimux_entry: LOGIN_ENTRY,
		});
		expect(emitted).toEqual([
			[
				ENTRY_EVENT,
				{ provider: "provimux", model: "claude-fable-5-2", entry: OPENROUTER, account: "a.dddddddddddddddddddd" },
			],
			[ANSWERED_EVENT, { provider: "provimux", model: "claude-fable-5-2", upstreams: [KEY] }],
			[
				ENTRY_EVENT,
				{ provider: "provimux", model: "claude-fable-5-2", entry: LOGIN_ENTRY, account: "a.cccccccccccccccccccc" },
			],
			[ANSWERED_EVENT, { provider: "provimux", model: "claude-fable-5-2", upstreams: [LOGIN] }],
		]);
	});

	it("an answer that names its account and no entry, or one that can't be read: no entry, and the answer is unknown", async () => {
		const { emitted, respond } = await announcer(true);
		emitted.length = 0;
		const named = {
			"X-CPA-AUTH-KIND": "apikey",
			"X-CPA-AUTH-PROVIDER": "openai-compatible-house",
			"X-CPA-AUTH-HOST": "llm.example.test",
		};
		respond({ ...named, "X-Provimux-Account": "a.eeeeeeeeeeeeeeeeeeee" });
		respond({ ...named, "X-Provimux-Account": "a.eeeeeeeeeeeeeeeeeeee", "X-Provimux-Entry": "lab/%ZZ" });
		const none = { provider: "provimux", model: "claude-fable-5-2", entry: null, account: "a.eeeeeeeeeeeeeeeeeeee" };
		const unknown = { provider: "provimux", model: "claude-fable-5-2", upstreams: [] };
		expect(emitted).toEqual([
			[ENTRY_EVENT, none],
			[ANSWERED_EVENT, unknown],
			[ENTRY_EVENT, none],
			[ANSWERED_EVENT, unknown],
		]);
	});

	it("a gateway that names the credential and no entry (Provimux 8.1.7-pmx.3): the answer is unknown, not a guess from it", async () => {
		const { emitted, respond } = await announcer(false);
		emitted.length = 0;
		respond({
			"X-CPA-AUTH-KIND": "apikey",
			"X-CPA-AUTH-PROVIDER": "openai-compatible-openrouter",
			"X-CPA-AUTH-HOST": "openrouter.ai",
			"X-Provimux-Account": "a.dddddddddddddddddddd",
		});
		expect(emitted).toEqual([[ANSWERED_EVENT, { provider: "provimux", model: "claude-fable-5-2", upstreams: [] }]]);
	});

	// While Pi is open the operator puts an API key above the login on the gateway; an answer names an entry the list
	// held names for no account. The read it brings tells the routes again, as they now are; one that changes nothing
	// says nothing.
	it("a read an answer brings tells the routes again where they changed; nothing where they are the same", async () => {
		const fake = fakePi();
		const reader = vi.fn(async (..._args: Parameters<SourcesReader>) => listed(5, [LOGIN_ENTRY], []));
		const gateway = new GatewayList(reader, () => ({ plainModelsUrl: "http://gw/v1/models", apiKey: "k" }));
		const announcer = new UpstreamsAnnouncer(
			fake.pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			async () => routesOfSources(await gateway.read("http://gw/v1/models", "k")),
			gateway,
		);
		announcer.register();
		fake.listeners.get(REQUEST_EVENT)!({});
		await announcer.announce();
		const told = () =>
			fake.emitted
				.filter(([channel]) => channel === UPSTREAMS_EVENT)
				.map(([, data]) => (data as { models: Record<string, unknown> }).models["claude-fable-5-2"]);
		const rows = (loginPriority: number, login: string[], key: string[]) => [
			{ priority: loginPriority, subscription: true, answered: login, expected: null, adds: {}, addsStated: false },
			{ priority: 1, subscription: false, answered: key, expected: null, adds: {}, addsStated: false },
		];
		expect(told()).toEqual([{ upstreams: [LOGIN], accounts: rows(5, [LOGIN_ENTRY], []) }]);
		// The API key now first on the gateway, and its entry new.
		reader.mockResolvedValue(listed(0, [LOGIN_ENTRY], [OPENROUTER]));
		fake.respond({
			"X-CPA-AUTH-KIND": "apikey",
			"X-CPA-AUTH-PROVIDER": "openai-compatible-openrouter",
			"X-CPA-AUTH-HOST": "openrouter.ai",
			"X-Provimux-Account": "a.dddddddddddddddddddd",
			"X-Provimux-Entry": OPENROUTER,
		});
		await vi.waitFor(() => expect(told()).toHaveLength(2));
		expect(told()[1]).toEqual({
			upstreams: [KEY],
			fallbacks: [LOGIN],
			accounts: rows(0, [LOGIN_ENTRY], [OPENROUTER]),
		});
		// A read whose routes are those told says nothing.
		gateway.forgetReads();
		await gateway.read("http://gw/v1/models", "k");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(told()).toHaveLength(2);
	});
});
