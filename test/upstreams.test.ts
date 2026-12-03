import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type Account,
	ANSWERED_EVENT,
	type AnswerCallbacks,
	answeredClaudeMessages,
	answeredOptions,
	ENTRY_EVENT,
	entryUpstream,
	fetchModelAccounts,
	likelyAccounts,
	type ModelAccounts,
	REQUEST_EVENT,
	routeOf,
	UPSTREAMS_EVENT,
	type Upstream,
	UpstreamsAnnouncer,
} from "../extensions/upstreams.ts";

const SUB_ENTRY = "claude-subscription/claude-opus-5-5";
const API_ENTRY = "anthropic/claude-opus-5-5";
const DEVIN_ENTRY = "devin/claude-opus-5-5";
/** An answer told as an entry: split at its first slash, from a login (subscription) or a key. */
const told = (entry: string, subscription: boolean) => entryUpstream(entry, subscription)!;
const SUB = told(SUB_ENTRY, true);
const API = told(API_ENTRY, false);
const DEVIN = told(DEVIN_ENTRY, true);
const login: Account = { provider: "claude", kind: "oauth", priority: -15, answered: [SUB_ENTRY] };
const key: Account = { provider: "claude", kind: "apikey", priority: -25, answered: [API_ENTRY] };
const at = (host: string, provider = "openai-compatible-mine"): Account => ({
	provider,
	kind: "apikey",
	priority: 0,
	host,
});
const listed = (accounts: Record<string, Account[]>, owners: Record<string, string> = {}): ModelAccounts => ({
	owners,
	accounts,
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("a model's route", () => {
	it("the accounts at the highest priority may answer; the others are fallbacks: each as the entries it named", () => {
		expect(likelyAccounts([login, { ...login, priority: -17 }, key])).toEqual([login]);
		expect(likelyAccounts([])).toEqual([]);
		expect(
			routeOf("claude-opus-5-5", listed({ "claude-opus-5-5": [login, { ...login, priority: -17 }, key, key] })),
		).toEqual({ upstreams: [SUB], fallbacks: [API] });
	});

	it("with no priority set a login and a key take turns, so either may answer", () => {
		const route = routeOf(
			"claude-opus-5-5",
			listed({
				"claude-opus-5-5": [
					{ ...login, priority: 0 },
					{ ...key, priority: 0 },
				],
			}),
		);
		expect(route).toEqual({ upstreams: [SUB, API] });
	});

	it("an account at the top that named no entry may answer, so the route is not known; never one from its credential", () => {
		const mine = { provider: "openai-compatible-mine", kind: "apikey", priority: -15, host: "api.openai.com" };
		expect(routeOf("claude-opus-5-5", listed({ "claude-opus-5-5": [login, mine, key] }))).toEqual({
			upstreams: [],
			fallbacks: [API],
		});
	});

	it("without the account list: nothing, whatever the owner or the model's name", () => {
		const owners = { "claude-opus-5-5": "anthropic", "gpt-6.1-sol": "openai", "devin/swe-2": "devin" };
		const plain = listed({}, owners);
		for (const id of ["claude-opus-5-5", "gpt-6.1-sol", "devin/swe-2", "mystery"]) {
			expect(routeOf(id, plain)).toEqual({ upstreams: [] });
		}
	});

	it("an entry is split at its first slash; a ref that is not provider/model names nothing", () => {
		expect(entryUpstream("openrouter/anthropic/claude-opus-5.5", false)).toEqual({
			provider: "openrouter",
			model: "anthropic/claude-opus-5.5",
			subscription: false,
			entry: "openrouter/anthropic/claude-opus-5.5",
		});
		expect(entryUpstream("nothing")).toBeUndefined();
		expect(entryUpstream("/x")).toBeUndefined();
		expect(entryUpstream("x/")).toBeUndefined();
	});
});

describe("CLIProxyAPI's credential list", () => {
	it("is asked with the proxy's key, next to the base path, and read leniently", async () => {
		const fetchMock = vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
			expect(url).toBe("http://127.0.0.1:8317/v1/models?include=entries");
			expect(init.headers.Authorization).toBe("Bearer k");
			return new Response(
				JSON.stringify({
					contract: 2,
					data: [
						{
							id: "claude-opus-5-5",
							owned_by: "Anthropic",
							accounts: [
								{ ...login, answered: [{ entry: SUB_ENTRY, on: "2026-12-01" }] },
								{ ...key, answered: [{ entry: API_ENTRY, on: "2026-12-01" }] },
								{ kind: "oauth" },
							],
						},
						{
							id: "openai/gpt-6.1-sol",
							owned_by: "openai",
							accounts: [{ ...at("OpenRouter.ai"), priority: -25 }],
						},
						{ id: "claude-sonnet-4-6", owned_by: "antigravity", accounts: [] },
						{ id: "nameless" },
						"junk",
					],
				}),
			);
		});
		vi.stubGlobal("fetch", fetchMock);
		expect(await fetchModelAccounts("http://127.0.0.1:8317/v1", "k")).toEqual({
			owners: { "claude-opus-5-5": "anthropic", "openai/gpt-6.1-sol": "openai", "claude-sonnet-4-6": "antigravity" },
			accounts: {
				"claude-opus-5-5": [login, key],
				"openai/gpt-6.1-sol": [{ ...at("openrouter.ai"), priority: -25 }],
			},
		});
		vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ models: [] })));
		await expect(fetchModelAccounts("http://127.0.0.1:8317", "k")).rejects.toThrow(/without a list/);
	});
});

describe("each request's own callbacks", () => {
	it("a request's headers are told once, with its first event; a WebSocket turn's first response.created", () => {
		const events: unknown[] = [];
		const session = { onResponse: vi.fn(), onProviderStreamEvent: (data: unknown) => events.push(data) };
		const sse = answeredOptions<AnswerCallbacks<string>>(session) as Required<AnswerCallbacks<string>>;
		const response = { status: 200, headers: { "X-CPA-AUTH-KIND": "oauth", "X-CPA-AUTH-PROVIDER": "claude" } };
		sse.onResponse(response, "m");
		// pi's own callbacks get what they always got.
		expect(session.onResponse).toHaveBeenCalledWith(response, "m");
		const first = { type: "message_start" };
		sse.onProviderStreamEvent(first, "m");
		sse.onProviderStreamEvent({ type: "response.created", cpa_auth_kind: "apikey" }, "m");
		expect(events).toEqual([first, { type: "response.created", cpa_auth_kind: "apikey" }]);
		expect(events[0]).toBe(first);
		// Without anybody hearing the stream's events, the options are left as they are.
		const quiet = { onResponse: vi.fn() };
		expect(answeredOptions(quiet)).toBe(quiet);
		expect(answeredOptions(undefined)).toBeUndefined();
	});

	it("Claude Messages requests of this provider get their own callbacks where pi looks the implementation up", () => {
		const seen: Array<{ provider: string; options: unknown }> = [];
		const record = (model: { provider: string }, _context: unknown, options?: unknown) =>
			seen.push({ provider: model.provider, options });
		/** pi-ai's implementation of the API, as its registry holds it: replaced by a new one on a reload. */
		const make = () => ({ api: "anthropic-messages", stream: record.bind(null), streamSimple: record.bind(null) });
		let implementation = make();
		const lookup = (api: string) => (api === "anthropic-messages" ? implementation : undefined);
		const options = { onProviderStreamEvent: () => {} };
		const wrappedFor = (provider: string, method: "stream" | "streamSimple" = "streamSimple") => {
			implementation[method]({ provider }, {}, options);
			return seen.at(-1)!.options !== options;
		};

		// Load: the same object, its two methods wrapped; only this provider's requests get their own callbacks.
		const original = { stream: implementation.stream, streamSimple: implementation.streamSimple };
		const first = answeredClaudeMessages("provimux", lookup);
		expect(lookup("anthropic-messages")).toBe(implementation);
		expect(implementation.stream).not.toBe(original.stream);
		expect(implementation.streamSimple).not.toBe(original.streamSimple);
		const wrapper = { stream: implementation.stream, streamSimple: implementation.streamSimple };
		expect(wrappedFor("provimux")).toBe(true);
		expect(wrappedFor("provimux", "stream")).toBe(true);
		expect(wrappedFor("anthropic")).toBe(false);

		// A second session (another copy of the extension): the one wrapper, not one over the other.
		const second = answeredClaudeMessages("provimux", lookup);
		expect(implementation.stream).toBe(wrapper.stream);
		expect(implementation.streamSimple).toBe(wrapper.streamSimple);

		// One quits (twice: the release counts once): the other still needs the wrap.
		first();
		first();
		expect(implementation.streamSimple).toBe(wrapper.streamSimple);
		expect(wrappedFor("provimux")).toBe(true);

		// The last quits: the implementation's own methods back, the same functions.
		second();
		expect(implementation.stream).toBe(original.stream);
		expect(implementation.streamSimple).toBe(original.streamSimple);
		expect(wrappedFor("provimux")).toBe(false);

		// A reload: the session shuts down (release), pi makes a new implementation, the extension loads again.
		const before = implementation;
		const loaded = answeredClaudeMessages("provimux", lookup);
		loaded();
		expect(before.streamSimple).toBe(original.streamSimple);
		implementation = make();
		const fresh = { stream: implementation.stream, streamSimple: implementation.streamSimple };
		const reloaded = answeredClaudeMessages("provimux", lookup);
		expect(implementation.streamSimple).not.toBe(fresh.streamSimple);
		expect(wrappedFor("provimux")).toBe(true);
		// A new implementation while a copy still holds the old one (a load without a release): the old gets its own back.
		const stale = implementation;
		implementation = make();
		const newest = { stream: implementation.stream, streamSimple: implementation.streamSimple };
		const other = answeredClaudeMessages("provimux", lookup);
		expect(stale.stream).toBe(fresh.stream);
		expect(stale.streamSimple).toBe(fresh.streamSimple);
		expect(implementation.streamSimple).not.toBe(newest.streamSimple);
		reloaded();
		expect(wrappedFor("provimux")).toBe(true);
		other();
		// The last quit after all of it: the implementation's own methods, nothing wrapped.
		expect(implementation.stream).toBe(newest.stream);
		expect(implementation.streamSimple).toBe(newest.streamSimple);
		expect(wrappedFor("provimux")).toBe(false);
		// No implementation: nothing to wrap, nothing breaks.
		answeredClaudeMessages("provimux", () => undefined)();
	});
});

describe("the answered marker on Pi's openai-responses adapter", () => {
	it("wraps openai-responses for this provider, apart from anthropic-messages: one wrap per API", () => {
		const seen: unknown[] = [];
		const record = (_model: { provider: string }, _context: unknown, options?: unknown) => seen.push(options);
		const make = () => ({ stream: record.bind(null), streamSimple: record.bind(null) });
		const implementations: Record<string, ReturnType<typeof make>> = {
			"anthropic-messages": make(),
			"openai-responses": make(),
		};
		const lookup = (api: string) => implementations[api];
		const own = (api: string) => ({ ...implementations[api]! });
		const messages = own("anthropic-messages");
		const responses = own("openai-responses");
		const options = { onProviderStreamEvent: () => {} };
		const wrappedFor = (api: string, provider: string) => {
			implementations[api]!.streamSimple({ provider }, {}, options);
			return seen.at(-1) !== options;
		};

		const releaseMessages = answeredClaudeMessages("provimux", lookup);
		const releaseResponses = answeredClaudeMessages("provimux", lookup, "openai-responses");
		// Each API's implementation is wrapped, for this provider's requests only.
		expect(implementations["openai-responses"]!.streamSimple).not.toBe(responses.streamSimple);
		expect(implementations["openai-responses"]!.stream).not.toBe(responses.stream);
		expect(wrappedFor("openai-responses", "provimux")).toBe(true);
		expect(wrappedFor("openai-responses", "openai")).toBe(false);
		expect(wrappedFor("anthropic-messages", "provimux")).toBe(true);

		// Releasing one API's wrap leaves the other's in place.
		releaseMessages();
		expect(implementations["anthropic-messages"]!.streamSimple).toBe(messages.streamSimple);
		expect(wrappedFor("openai-responses", "provimux")).toBe(true);
		releaseResponses();
		expect(implementations["openai-responses"]!.stream).toBe(responses.stream);
		expect(implementations["openai-responses"]!.streamSimple).toBe(responses.streamSimple);
		expect(wrappedFor("openai-responses", "provimux")).toBe(false);
	});
});

describe("the events", () => {
	/** The session's selection, as pi's context gives it: a virtual model of another provider, never the request's. */
	const selection = { provider: "router", id: "virtual" };
	/**
	 * pi as it delivers one request, by the handler a test calls; each call is a request of its own, sent with its own
	 * callbacks (`answeredOptions` over the callbacks pi's SDK gives every request, which emit pi's events):
	 * - `after_provider_response` (event, { model: the model sent }): an HTTP answer. Its headers, then its stream's
	 *   first event.
	 * - `provider_stream_event` (event): a Codex WebSocket turn. The event; no headers.
	 */
	function fakePi() {
		const registered = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const call = (name: string, event: unknown) => registered.get(name)?.(event, { model: selection });
		type Sent = { provider: string; id: string; api?: string };
		/** The callbacks pi's SDK gives each request: its events, with no request named and the session's selection. */
		const session = {
			onResponse: (response: { status: number; headers: Record<string, string> }) =>
				call("after_provider_response", { type: "after_provider_response", ...response }),
			onProviderStreamEvent: (data: unknown, model: Sent) =>
				call("provider_stream_event", {
					type: "provider_stream_event",
					provider: model.provider,
					api: model.api ?? "x",
					model: model.id,
					data,
				}),
		};
		/** A request's own callbacks. */
		const request = () => answeredOptions<AnswerCallbacks<Sent>>(session) as Required<AnswerCallbacks<Sent>>;
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>([
			[
				"after_provider_response",
				(event, ctx) => {
					const model = (ctx as { model: Sent }).model;
					const sent = request();
					sent.onResponse(event as { status: number; headers: Record<string, string> }, model);
					sent.onProviderStreamEvent({ type: "message_start" }, model);
				},
			],
			[
				"provider_stream_event",
				(event) => {
					const { provider, model, api, data } = event as {
						provider: string;
						model: string;
						api: string;
						data: unknown;
					};
					request().onProviderStreamEvent(data, { provider, id: model, api });
				},
			],
		]);
		const listeners = new Map<string, (data: unknown) => void>();
		const emitted: Array<[string, unknown]> = [];
		const pi = {
			on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => registered.set(name, handler),
			events: {
				// The entry event before each named answer is answered-entry.test.ts's: here the routes and the answers.
				emit: (channel: string, data: unknown) => (channel === ENTRY_EVENT ? 0 : emitted.push([channel, data])),
				on: (channel: string, handler: (data: unknown) => void) => {
					listeners.set(channel, handler);
					return () => {};
				},
			},
		} as unknown as ExtensionAPI;
		return { pi, handlers, listeners, emitted, request };
	}
	const accounts = listed({ "claude-opus-5-5": [login, key] }, { "claude-opus-5-5": "anthropic" });
	const answered = (upstreams: Upstream[]) => [
		ANSWERED_EVENT,
		{ provider: "provimux", model: "claude-opus-5-5", upstreams },
	];
	/** An announcer an extension asked for routes, with what its lookup gives; `settle`: wait for the lookup. */
	async function asked(fetchAccounts: () => Promise<ModelAccounts>, settle = true) {
		const { pi, handlers, listeners, emitted, request } = fakePi();
		const announcer = new UpstreamsAnnouncer(
			pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			fetchAccounts,
		);
		announcer.register();
		listeners.get(REQUEST_EVENT)!({});
		if (settle) await announcer.announce();
		emitted.length = 0;
		const respond = (headers: Record<string, string>) =>
			handlers.get("after_provider_response")!(
				{ status: 200, headers },
				{ model: { provider: "provimux", id: "claude-opus-5-5" } },
			);
		const streamEvent = (data: unknown) =>
			handlers.get("provider_stream_event")!(
				{ type: "provider_stream_event", provider: "provimux", api: "x", model: "claude-opus-5-5", data },
				{},
			);
		return { announcer, emitted, respond, streamEvent, request };
	}

	it("every model's route when an extension asks, again after a refresh, and what answered a request", async () => {
		const { pi, handlers, listeners, emitted } = fakePi();
		const fetchAccounts = vi.fn(async () => accounts);
		const announcer = new UpstreamsAnnouncer(
			pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			fetchAccounts,
		);
		announcer.register();
		// Nobody asked: nothing fetched, nothing said, not even after a refresh or a response.
		await announcer.refreshed();
		handlers.get("after_provider_response")!(
			{ status: 200, headers: { "x-cpa-auth-kind": "apikey", "x-provimux-entry": API_ENTRY } },
			{ model: { provider: "provimux", id: "claude-opus-5-5" } },
		);
		expect(fetchAccounts).not.toHaveBeenCalled();
		expect(emitted).toEqual([]);

		listeners.get(REQUEST_EVENT)!({});
		await announcer.announce(); // the request's fetch, still running: joined
		await announcer.refreshed();
		expect(fetchAccounts).toHaveBeenCalledTimes(2);
		expect(emitted).toHaveLength(2);
		expect(emitted[0]).toEqual([
			UPSTREAMS_EVENT,
			{
				provider: "provimux",
				models: {
					"claude-opus-5-5": {
						upstreams: [SUB],
						fallbacks: [API],
						// Every account listed, as the gateway states it: these rows state no expected entry (null) and no adds
						// ({} as before, and addsStated false).
						accounts: [
							{
								priority: -15,
								subscription: true,
								answered: [SUB_ENTRY],
								expected: null,
								adds: {},
								addsStated: false,
							},
							{
								priority: -25,
								subscription: false,
								answered: [API_ENTRY],
								expected: null,
								adds: {},
								addsStated: false,
							},
						],
					},
				},
			},
		]);

		emitted.length = 0;
		const respond = (headers: Record<string, string>, model = { provider: "provimux", id: "claude-opus-5-5" }) =>
			handlers.get("after_provider_response")!({ status: 200, headers }, { model });
		respond({ "X-CPA-Auth-Kind": "apikey", "X-CPA-Auth-Provider": "claude", "X-Provimux-Entry": API_ENTRY });
		expect(emitted).toEqual([answered([API])]);
		// No entry named, from a proxy that lists its accounts: answered by something it did not name, whatever the
		// credential. Another provider's model: nothing said.
		emitted.length = 0;
		respond({});
		respond({ "x-cpa-auth-kind": "oauth", "x-cpa-auth-provider": "claude" });
		respond(
			{ "x-cpa-auth-kind": "apikey", "x-provimux-entry": API_ENTRY },
			{ provider: "anthropic", id: "claude-opus-5-5" },
		);
		expect(emitted).toEqual([answered([]), answered([])]);
	});

	it("the design's example (prices-and-cache.md 5.2): the rows reach the event with their priorities (5 and 1), expected and adds", async () => {
		const example = JSON.parse(readFileSync(new URL("./fixtures/provimux-contract-2.json", import.meta.url), "utf8"));
		vi.stubGlobal("fetch", async () => Response.json(example));
		try {
			const { pi, listeners, emitted } = fakePi();
			const announcer = new UpstreamsAnnouncer(
				pi,
				"provimux",
				() => ({ baseUrlInput: "http://gw", apiKey: "k" }),
				fetchModelAccounts,
			);
			announcer.register();
			listeners.get(REQUEST_EVENT)!({});
			await announcer.announce();
			const told = emitted.find(([channel]) => channel === UPSTREAMS_EVENT)?.[1] as {
				models: Record<string, { accounts?: unknown[] }>;
			};
			expect(told.models.opus?.accounts).toEqual([
				{
					account: "a.jvwtubr4vdp5dfnhj7jm",
					priority: 5,
					subscription: true,
					answered: ["claude-subscription/claude-opus-5-5"],
					expected: "claude-subscription/claude-opus-5-5",
					adds: { "cache.retention": "1h" },
					addsStated: true,
				},
				// Devin's login: no entry expected (its variant is chosen per request), nothing added, as stated ({}).
				{
					account: "a.vymubsbmffkad6cmardq",
					priority: 1,
					subscription: true,
					answered: [],
					expected: null,
					adds: {},
					addsStated: true,
				},
			]);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	/**
	 * pi as it disposes of an extension: once its session shut down (quit, /reload, another session), `pi.events.emit`
	 * throws, as pi's own `assertActive` does. `shutdown()` runs the session_shutdown handlers, then disposes.
	 */
	function disposablePi() {
		const registered = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
		const listeners = new Map<string, (data: unknown) => void>();
		const emitted: Array<[string, unknown]> = [];
		let disposed = false;
		const pi = {
			on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
				registered.set(name, [...(registered.get(name) ?? []), handler]),
			events: {
				emit: (channel: string, data: unknown) => {
					if (disposed) throw new Error("This extension ctx is stale after session replacement or reload.");
					emitted.push([channel, data]);
				},
				on: (channel: string, handler: (data: unknown) => void) => {
					listeners.set(channel, handler);
					return () => {};
				},
			},
		} as unknown as ExtensionAPI;
		const fire = (name: string, event: unknown = {}) => {
			for (const handler of registered.get(name) ?? []) handler(event, {});
		};
		return {
			pi,
			listeners,
			emitted,
			fire,
			shutdown: (heard = true) => {
				if (heard) fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
				disposed = true;
			},
		};
	}
	/** A credential list the test hands over when it chooses, whatever the signal says (a late answer). */
	function lateList() {
		let release!: (value: ModelAccounts) => void;
		const answer = new Promise<ModelAccounts>((resolve) => {
			release = resolve;
		});
		const signals: Array<AbortSignal | undefined> = [];
		const fetchAccounts = vi.fn(async (_base: string, _key: string, signal?: AbortSignal) => {
			signals.push(signal);
			return answer;
		});
		return { fetchAccounts, signals, release: () => release(accounts) };
	}

	it("a lookup out when the session shuts down: aborted, its late answer dropped, nothing emitted or thrown", async () => {
		const session = disposablePi();
		const list = lateList();
		const announcer = new UpstreamsAnnouncer(
			session.pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			list.fetchAccounts,
		);
		announcer.register();
		session.fire("session_start", { type: "session_start", reason: "startup" });
		session.listeners.get(REQUEST_EVENT)!({});
		const lookup = announcer.announce();
		expect(list.fetchAccounts).toHaveBeenCalledTimes(1);

		// pi -p printed its answer and quits; the list arrives after.
		session.shutdown();
		expect(list.signals[0]?.aborted).toBe(true);
		list.release();
		await expect(lookup).resolves.toBeUndefined();
		expect(session.emitted).toEqual([]);

		// Nothing of the session is left: no refresh, no answer report, no new lookup, and nothing throws.
		await expect(announcer.refreshed()).resolves.toBeUndefined();
		await expect(announcer.announce()).resolves.toBeUndefined();
		expect(list.fetchAccounts).toHaveBeenCalledTimes(1);
		expect(session.emitted).toEqual([]);
	});

	it("a disposed pi that throws on emit, without a shutdown heard first: the throw is kept from pi", async () => {
		const session = disposablePi();
		const list = lateList();
		const announcer = new UpstreamsAnnouncer(
			session.pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			list.fetchAccounts,
		);
		announcer.register();
		session.listeners.get(REQUEST_EVENT)!({});
		const lookup = announcer.announce();
		session.shutdown(false);
		list.release();
		await expect(lookup).resolves.toBeUndefined();
		expect(session.emitted).toEqual([]);
	});

	it("the same copy in a new session after a shutdown: asked again, it tells that session", async () => {
		const session = disposablePi();
		const list = lateList();
		const announcer = new UpstreamsAnnouncer(
			session.pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			list.fetchAccounts,
		);
		announcer.register();
		session.listeners.get(REQUEST_EVENT)!({});
		const old = announcer.announce();
		session.fire("session_shutdown", { type: "session_shutdown", reason: "new" });
		session.fire("session_start", { type: "session_start", reason: "new" });
		session.listeners.get(REQUEST_EVENT)!({});
		const current = announcer.announce();
		expect(list.fetchAccounts).toHaveBeenCalledTimes(2);
		expect(list.signals.map((signal) => signal?.aborted)).toEqual([true, false]);
		list.release();
		await Promise.all([old, current]);
		// One announcement: the new session's; the old session's late answer said nothing.
		expect(session.emitted.map(([channel]) => channel)).toEqual([UPSTREAMS_EVENT]);
	});

	it("over the Codex WebSocket, what answered comes from response.created, which has no headers", async () => {
		const { pi, handlers, listeners, emitted } = fakePi();
		const announcer = new UpstreamsAnnouncer(
			pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			async () => accounts,
		);
		announcer.register();
		listeners.get(REQUEST_EVENT)!({});
		await announcer.announce();
		emitted.length = 0;
		const streamEvent = (data: unknown, provider = "provimux") =>
			handlers.get("provider_stream_event")!(
				{ type: "provider_stream_event", provider, api: "x", model: "claude-opus-5-5", data },
				{},
			);
		streamEvent({
			type: "response.created",
			cpa_auth_kind: "apikey",
			cpa_auth_provider: "claude",
			provimux_entry: API_ENTRY,
			response: { id: "r" },
		});
		expect(emitted).toEqual([answered([API])]);
		// A response.created without the field: named nobody, from a proxy that lists its accounts.
		// Other events or another provider: nothing.
		emitted.length = 0;
		streamEvent({ type: "response.output_text.delta", provimux_entry: API_ENTRY });
		streamEvent({ type: "response.created", response: { id: "r" } });
		streamEvent({ type: "response.created", provimux_entry: API_ENTRY }, "openai");
		streamEvent("junk");
		expect(emitted).toEqual([answered([])]);
	});

	it("two accounts of the same kind and priority: each answer is told as the entry it named, never by its credential", async () => {
		const devin: Account = { provider: "devin", kind: "oauth", priority: -15, answered: [DEVIN_ENTRY] };
		const shared = listed({ "claude-opus-5-5": [login, devin, key] }, { "claude-opus-5-5": "anthropic" });
		const { emitted, respond, streamEvent } = await asked(async () => shared);
		respond({ "x-cpa-auth-kind": "oauth", "x-cpa-auth-provider": "claude", "x-provimux-entry": SUB_ENTRY });
		respond({ "X-CPA-AUTH-KIND": "oauth", "X-CPA-AUTH-PROVIDER": "devin", "X-Provimux-Entry": DEVIN_ENTRY });
		// The credential says Claude, the entry Devin: the entry.
		respond({ "x-cpa-auth-kind": "oauth", "x-cpa-auth-provider": "claude", "x-provimux-entry": DEVIN_ENTRY });
		// An entry with no kind: told, its access not stated.
		respond({ "x-provimux-entry": API_ENTRY });
		// A kind and a provider with no entry: not known.
		respond({ "x-cpa-auth-kind": "apikey", "x-cpa-auth-provider": "claude", "x-cpa-auth-host": "api.anthropic.com" });
		streamEvent({ type: "response.created", cpa_auth_kind: "oauth", provimux_entry: DEVIN_ENTRY, response: {} });
		streamEvent({ type: "response.created", cpa_auth_kind: "oauth", provimux_entry: 7 });
		expect(emitted).toEqual([
			answered([SUB]),
			answered([DEVIN]),
			answered([DEVIN]),
			answered([{ provider: "anthropic", model: "claude-opus-5-5", entry: API_ENTRY }]),
			answered([]),
			answered([DEVIN]),
			answered([]),
		]);
	});

	it("a named answer is told from the answer alone, never from the list (which may be older than the gateway)", async () => {
		const { emitted, respond } = await asked(async () => accounts);
		respond({ "x-cpa-auth-kind": "apikey", "x-provimux-entry": "openrouter/anthropic/claude-opus-5.5" });
		expect(emitted).toEqual([answered([told("openrouter/anthropic/claude-opus-5.5", false)])]);
	});

	it("a named answer does not wait for the account list, but only once an extension asked", async () => {
		const devinFrame = { type: "response.created", cpa_auth_kind: "oauth", provimux_entry: DEVIN_ENTRY };
		const devinHeaders = { "x-cpa-auth-kind": "oauth", "x-provimux-entry": DEVIN_ENTRY };
		const devin = answered([DEVIN]);

		// Nobody asked: nothing.
		const quiet = fakePi();
		new UpstreamsAnnouncer(
			quiet.pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			async () => accounts,
		).register();
		quiet.handlers.get("after_provider_response")!(
			{ status: 200, headers: devinHeaders },
			{ model: { provider: "provimux", id: "claude-opus-5-5" } },
		);
		expect(quiet.emitted).toEqual([]);

		// The lookup still pending: the named answer is said.
		let release: (value: ModelAccounts) => void = () => {};
		const pending = await asked(() => new Promise<ModelAccounts>((resolve) => (release = resolve)), false);
		pending.streamEvent(devinFrame);
		pending.respond(devinHeaders);
		expect(pending.emitted).toEqual([devin, devin]);
		release(accounts);
		await pending.announcer.announce();
		pending.emitted.length = 0;
		pending.streamEvent(devinFrame);
		expect(pending.emitted).toEqual([devin]);

		// The lookup failed: the same.
		const failed = await asked(async () => {
			throw new Error("503");
		});
		failed.respond(devinHeaders);
		failed.streamEvent(devinFrame);
		expect(failed.emitted).toEqual([devin, devin]);
	});

	it("nothing is said when the gateway does not answer or no connection is set up", async () => {
		const { pi, emitted } = fakePi();
		await new UpstreamsAnnouncer(
			pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			async () => {
				throw new Error("down");
			},
		).announce();
		await new UpstreamsAnnouncer(
			pi,
			"provimux",
			() => null,
			async () => accounts,
		).announce();
		expect(emitted).toEqual([]);
	});

	it("over HTTP and SSE only the headers count: fields in the body's response.created are an inner gateway's", async () => {
		const { emitted, streamEvent, request } = await asked(async () => accounts);
		const inner = {
			cpa_auth_kind: "apikey",
			cpa_auth_provider: "openai-compatible-inner",
			cpa_auth_host: "inner.test",
			provimux_entry: "inner/model",
		};
		const sent = { provider: "provimux", id: "claude-opus-5-5" };
		/** An answer over HTTP whose body starts with response.created, as the Codex format's SSE does. */
		const sse = (headers: Record<string, string>) => {
			const callbacks = request();
			callbacks.onResponse({ status: 200, headers }, sent);
			for (const data of [
				{ type: "response.created", response: { id: "r" }, ...inner },
				{ type: "response.in_progress", response: { id: "r" }, ...inner },
				{ type: "response.created", response: { id: "r" }, ...inner },
			])
				callbacks.onProviderStreamEvent(data, sent);
		};
		sse({ "x-cpa-auth-kind": "oauth", "x-provimux-entry": SUB_ENTRY });
		// Withheld by the proxy (a stream interceptor in the path): the inner gateway's fields are not taken.
		sse({});
		expect(emitted).toEqual([answered([SUB]), answered([])]);
		// WebSocket turns after them: there the proxy writes the fields itself (an upstream's are removed), and
		// response.created counts, once per turn.
		emitted.length = 0;
		streamEvent({ type: "response.created", cpa_auth_kind: "oauth", provimux_entry: SUB_ENTRY });
		streamEvent({ type: "response.created", response: { id: "r" } });
		const turn = request();
		turn.onProviderStreamEvent({ type: "response.created", cpa_auth_kind: "oauth", provimux_entry: SUB_ENTRY }, sent);
		turn.onProviderStreamEvent(
			{ type: "response.created", cpa_auth_kind: "apikey", provimux_entry: API_ENTRY },
			sent,
		);
		expect(emitted).toEqual([answered([SUB]), answered([]), answered([SUB])]);
	});

	it("an answer that names nobody: [] from a proxy that names answers, nothing from plain CLIProxyAPI", async () => {
		const unnamed = answered([]);
		const sub = answered([SUB]);
		const subHeaders = { "x-cpa-auth-kind": "oauth", "x-cpa-auth-provider": "claude", "x-provimux-entry": SUB_ENTRY };
		// Provimux: it lists its accounts.
		const provimux = await asked(async () => accounts);
		provimux.respond({});
		provimux.streamEvent({ type: "response.created", response: { id: "r" } });
		provimux.respond(subHeaders);
		provimux.respond({ "X-CPA-AUTH-HOST": "api.anthropic.com" }); // no entry: names nobody
		expect(provimux.emitted).toEqual([unnamed, unnamed, sub, unnamed]);

		// Plain CLIProxyAPI: no accounts listed, and no answer ever named.
		const plain = await asked(async () => listed({}, { "claude-opus-5-5": "anthropic" }));
		plain.respond({});
		plain.streamEvent({ type: "response.created", response: { id: "r" } });
		plain.respond({ "content-type": "text/event-stream" });
		expect(plain.emitted).toEqual([]);

		// A proxy whose list could not be read, once it named an answer: it names answers.
		const unread = await asked(async () => {
			throw new Error("503");
		});
		unread.respond({});
		expect(unread.emitted).toEqual([]);
		unread.respond(subHeaders);
		unread.respond({});
		expect(unread.emitted).toEqual([sub, unnamed]);
	});

	it("the model is the request's, not the session's selection (a virtual model, here or elsewhere)", async () => {
		const { emitted, request } = await asked(async () => accounts);
		/** pi: its events carry the session's selection (`fakePi`); the request's callbacks get the model sent. */
		const send = (sent: { provider: string; id: string }) => {
			const callbacks = request();
			callbacks.onResponse(
				{ status: 200, headers: { "x-cpa-auth-kind": "oauth", "x-provimux-entry": SUB_ENTRY } },
				sent,
			);
			callbacks.onProviderStreamEvent({ type: "message_start" }, sent);
		};
		send({ provider: "provimux", id: "claude-opus-5-5" });
		// A request that went to another provider: nothing said for it.
		send({ provider: "anthropic", id: "claude-opus-5-5" });
		expect(emitted).toEqual([answered([SUB])]);
	});
});
