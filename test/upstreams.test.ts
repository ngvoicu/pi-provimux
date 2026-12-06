import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type GatewayAccount, type GatewaySources, GatewayState } from "../extensions/gateway.ts";
import type { ConfirmedAttempt, StreamTransportConfig, TurnOutcomeEvent } from "../extensions/protocol3-transport.ts";
import type { Ref } from "../extensions/readings/types.ts";
import {
	ANSWERED_EVENT,
	accountRow,
	ENTRY_EVENT,
	entryUpstream,
	fetchModelAccounts,
	likelyAccounts,
	type ModelAccounts,
	REQUEST_EVENT,
	routeOf,
	routesOfSources,
	UPSTREAMS_EVENT,
	type Upstream,
	UpstreamsAnnouncer,
	wrapNativeApiProvider,
} from "../extensions/upstreams.ts";
import { answeredAttempt, hasProtocol3Header, marker, provimuxList } from "./provimux-fixture.ts";

const SUB_ENTRY = "claude-subscription/claude-opus-5-5" as Ref;
const API_ENTRY = "anthropic/claude-opus-5-5" as Ref;
const DEVIN_ENTRY = "devin/claude-opus-5-5" as Ref;

const told = (entry: string, subscription: boolean) => entryUpstream(entry, subscription)!;
const SUB = told(SUB_ENTRY, true);
const API = told(API_ENTRY, false);

function makeAccount(opts: {
	provider: string;
	kind: "oauth" | "apikey";
	priority: number;
	host?: string | null;
	answered?: Ref[];
	expected?: Ref | null;
	adds?: Record<string, string> | null;
	account?: string;
	noForecast?: boolean;
}): GatewayAccount {
	return {
		provider: opts.provider,
		kind: opts.kind,
		priority: opts.priority,
		host: opts.host ?? null,
		forecast: opts.noForecast
			? null
			: {
					gateway_protocol: 3,
					account:
						opts.account ??
						marker(`${opts.provider}/${opts.kind}/${opts.priority}/${(opts.answered ?? []).join(",")}`),
					model: "claude-opus-5-5",
					answered: opts.answered ?? [],
					expected: opts.expected ?? null,
					adds: opts.adds === undefined ? {} : opts.adds,
					billing_mode: null,
				},
	};
}

const login = makeAccount({ provider: "claude", kind: "oauth", priority: -15, answered: [SUB_ENTRY] });
const key = makeAccount({ provider: "claude", kind: "apikey", priority: -25, answered: [API_ENTRY] });
const listed = (accounts: Record<string, GatewayAccount[]>, owners: Record<string, string> = {}): ModelAccounts => ({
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

	it("an account at the top that named no entry (or has forecast: null) makes the route unknown", () => {
		const mine = makeAccount({
			provider: "openai-compatible-mine",
			kind: "apikey",
			priority: -15,
			host: "api.openai.com",
			answered: [],
		});
		expect(routeOf("claude-opus-5-5", listed({ "claude-opus-5-5": [login, mine, key] }))).toEqual({
			upstreams: [],
			fallbacks: [API],
		});
		const undisclosed = makeAccount({ provider: "claude", kind: "oauth", priority: -15, noForecast: true });
		expect(routeOf("claude-opus-5-5", listed({ "claude-opus-5-5": [login, undisclosed, key] }))).toEqual({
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

describe("fetchModelAccounts (Protocol 3 delegation via gateway.ts)", () => {
	it("sends X-Provimux-Protocol: 3 and Bearer key, and fails closed for non-protocol-3 gateways", async () => {
		const subId = marker("sub");
		const keyId = marker("key");
		const orId = marker("or");
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: { headers?: unknown }) => {
				expect(url).toBe("http://127.0.0.1:8317/v1/models");
				expect(hasProtocol3Header(init?.headers)).toBe(true);
				expect(new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).get("authorization")).toBe(
					"Bearer k",
				);
				return Response.json(
					provimuxList([
						{
							id: "claude-opus-5-5",
							owned_by: "Anthropic",
							accounts: [
								{ provider: "claude", kind: "oauth", priority: -15, account: subId, answered: [SUB_ENTRY] },
								{ provider: "claude", kind: "apikey", priority: -25, account: keyId, answered: [API_ENTRY] },
							],
						},
						{
							id: "openai/gpt-6.1-sol",
							owned_by: "openai",
							accounts: [
								{
									provider: "openai-compatible-mine",
									kind: "apikey",
									priority: -25,
									host: "OpenRouter.ai",
									account: orId,
								},
							],
						},
						{ id: "claude-sonnet-4-6", owned_by: "antigravity", accounts: [] },
					]),
				);
			}),
		);
		const res = await fetchModelAccounts("http://127.0.0.1:8317/v1", "k");
		expect(res.owners).toEqual({
			"claude-opus-5-5": "anthropic",
			"openai/gpt-6.1-sol": "openai",
			"claude-sonnet-4-6": "antigravity",
		});
		expect(res.accounts["claude-opus-5-5"]?.map((a) => a.forecast?.account)).toEqual([subId, keyId]);
		expect(res.accounts["openai/gpt-6.1-sol"]?.[0]?.host).toBe("openrouter.ai");

		// Non-protocol-3 gateway returns empty fail-closed ModelAccounts.
		vi.stubGlobal("fetch", async () => Response.json({ object: "list", data: [{ id: "m", owned_by: "openai" }] }));
		expect(await fetchModelAccounts("http://127.0.0.1:8317", "k")).toEqual({ owners: {}, accounts: {} });
	});
});

describe("wrapNativeApiProvider (anthropic-messages & openai-responses)", () => {
	const cfg: StreamTransportConfig = { providerId: "provimux", isProtocol3: () => true };

	it("wraps stream and streamSimple once across multiple sessions and restores originals on last release", () => {
		const seen: Array<{ provider: string; options: unknown }> = [];
		const record = (model: { provider: string }, _context: unknown, options?: unknown) => {
			seen.push({ provider: model.provider, options });
			return { result: () => Promise.resolve({ role: "assistant", stopReason: "stop" }) };
		};
		const make = () => ({ api: "anthropic-messages", stream: record.bind(null), streamSimple: record.bind(null) });
		let implementation = make();
		const lookup = (api: string) => (api === "anthropic-messages" ? implementation : undefined);
		const options = { onProviderStreamEvent: () => {} };
		const wrappedFor = (provider: string, method: "stream" | "streamSimple" = "streamSimple") => {
			implementation[method]({ provider }, {}, options);
			return seen.at(-1)!.options !== options;
		};

		const original = { stream: implementation.stream, streamSimple: implementation.streamSimple };
		const first = wrapNativeApiProvider("provimux", lookup, "anthropic-messages", cfg);
		expect(implementation.stream).not.toBe(original.stream);
		expect(implementation.streamSimple).not.toBe(original.streamSimple);
		const wrapper = { stream: implementation.stream, streamSimple: implementation.streamSimple };
		expect(wrappedFor("provimux")).toBe(true);
		expect(wrappedFor("provimux", "stream")).toBe(true);
		expect(wrappedFor("anthropic")).toBe(false);

		const second = wrapNativeApiProvider("provimux", lookup, "anthropic-messages", cfg);
		expect(implementation.stream).toBe(wrapper.stream);
		expect(implementation.streamSimple).toBe(wrapper.streamSimple);

		first();
		first(); // idempotent
		expect(implementation.streamSimple).toBe(wrapper.streamSimple);
		expect(wrappedFor("provimux")).toBe(true);

		second();
		expect(implementation.stream).toBe(original.stream);
		expect(implementation.streamSimple).toBe(original.streamSimple);
		expect(wrappedFor("provimux")).toBe(false);

		// Reload with a new implementation object
		implementation = make();
		const fresh = { stream: implementation.stream, streamSimple: implementation.streamSimple };
		const reloaded = wrapNativeApiProvider("provimux", lookup, "anthropic-messages", cfg);
		expect(implementation.streamSimple).not.toBe(fresh.streamSimple);
		expect(wrappedFor("provimux")).toBe(true);
		reloaded();
		expect(implementation.stream).toBe(fresh.stream);
		expect(implementation.streamSimple).toBe(fresh.streamSimple);
		wrapNativeApiProvider("provimux", () => undefined, "anthropic-messages", cfg)();
	});

	it("wraps openai-responses independently of anthropic-messages", () => {
		const seen: unknown[] = [];
		const record = (_model: { provider: string }, _context: unknown, options?: unknown) => {
			seen.push(options);
			return { result: () => Promise.resolve({ role: "assistant", stopReason: "stop" }) };
		};
		const make = () => ({ stream: record.bind(null), streamSimple: record.bind(null) });
		const implementations: Record<string, ReturnType<typeof make>> = {
			"anthropic-messages": make(),
			"openai-responses": make(),
		};
		const lookup = (api: string) => implementations[api];
		const messages = { ...implementations["anthropic-messages"]! };
		const responses = { ...implementations["openai-responses"]! };
		const options = { onProviderStreamEvent: () => {} };
		const wrappedFor = (api: string, provider: string) => {
			implementations[api]!.streamSimple({ provider }, {}, options);
			return seen.at(-1) !== options;
		};

		const relMsg = wrapNativeApiProvider("provimux", lookup, "anthropic-messages", cfg);
		const relRes = wrapNativeApiProvider("provimux", lookup, "openai-responses", cfg);
		expect(wrappedFor("openai-responses", "provimux")).toBe(true);
		expect(wrappedFor("openai-responses", "openai")).toBe(false);
		expect(wrappedFor("anthropic-messages", "provimux")).toBe(true);

		relMsg();
		expect(implementations["anthropic-messages"]!.streamSimple).toBe(messages.streamSimple);
		expect(wrappedFor("openai-responses", "provimux")).toBe(true);
		relRes();
		expect(implementations["openai-responses"]!.stream).toBe(responses.stream);
		expect(implementations["openai-responses"]!.streamSimple).toBe(responses.streamSimple);
		expect(wrappedFor("openai-responses", "provimux")).toBe(false);
	});
});

describe("UpstreamsAnnouncer (GatewayState + post-completion TurnOutcomeEvent)", () => {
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

	const accounts = listed({ "claude-opus-5-5": [login, key] }, { "claude-opus-5-5": "anthropic" });
	const answered = (upstreams: Upstream[]) => [
		ANSWERED_EVENT,
		{ provider: "provimux", model: "claude-opus-5-5", upstreams },
	];

	function makeOutcome(opts: {
		kind: "attributed" | "unattributed_ordinary";
		entry?: Ref | null;
		account?: string;
		authKind?: "oauth" | "apikey";
		operation?: "ordinary" | "builtin_warm";
		providerId?: string;
	}): TurnOutcomeEvent {
		const receipt =
			opts.kind === "attributed"
				? answeredAttempt({
						account: opts.account ?? marker("outcome"),
						entry: opts.entry === undefined ? API_ENTRY : opts.entry,
						api: "messages",
					})
				: null;
		const attempt: ConfirmedAttempt = {
			version: 3,
			providerId: opts.providerId ?? "provimux",
			modelId: "claude-opus-5-5",
			registeredApi: "anthropic-messages",
			operation: opts.operation ?? "ordinary",
			protocolNegotiated: true,
			dispatchAt: "2026-12-06T00:00:00.000Z",
			completedAt: "2026-12-06T00:00:01.000Z",
			receipt,
			...(opts.kind === "unattributed_ordinary" ? { unattributedReason: "no_receipt" as const } : {}),
			auth: opts.authKind ? { kind: opts.authKind, provider: "claude" } : null,
			sentBody: undefined,
			sentServiceTier: null,
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
			stopReason: "stop",
		};
		return opts.kind === "attributed"
			? { kind: "attributed", attempt, receipt: receipt! }
			: { kind: "unattributed_ordinary", attempt, reason: "no_receipt" };
	}

	it("publishes model-upstreams on REQUEST_EVENT and GatewayState changes, and post-completion ENTRY_EVENT + ANSWERED_EVENT", async () => {
		const session = disposablePi();
		const gateway = new GatewayState();
		const fetchAccounts = vi.fn(async () => accounts);
		const announcer = new UpstreamsAnnouncer(
			session.pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			fetchAccounts,
			gateway,
		);
		announcer.register();

		// Nobody requested routes yet -> GatewayState update does not emit UPSTREAMS_EVENT.
		const sources: GatewaySources = {
			protocol: { supported: true, version: 3 },
			owners: new Map([["claude-opus-5-5", "anthropic"]]),
			accounts: new Map([["claude-opus-5-5", [login, key]]]),
			read: true,
			keeperPinSupported: true,
		};
		gateway.set(sources);
		expect(session.emitted).toEqual([]);

		// Request routes
		session.listeners.get(REQUEST_EVENT)!({});
		await announcer.refresh();
		expect(session.emitted).toEqual([
			[
				UPSTREAMS_EVENT,
				{
					provider: "provimux",
					models: {
						"claude-opus-5-5": {
							upstreams: [SUB],
							fallbacks: [API],
							accounts: [accountRow(login), accountRow(key)],
						},
					},
				},
			],
		]);

		// Post-completion attributed outcome emits ENTRY_EVENT then ANSWERED_EVENT
		session.emitted.length = 0;
		const acctId = marker("api-acct");
		announcer.onTurnOutcome(
			makeOutcome({ kind: "attributed", entry: API_ENTRY, account: acctId, authKind: "apikey" }),
		);
		expect(session.emitted).toEqual([
			[
				ENTRY_EVENT,
				{
					provider: "provimux",
					model: "claude-opus-5-5",
					entry: API_ENTRY,
					account: acctId,
					billing_mode: null,
					api: "messages",
				},
			],
			answered([API]),
		]);

		// Built-in warm turns & other providers never emit ordinary events
		session.emitted.length = 0;
		announcer.onTurnOutcome(makeOutcome({ kind: "attributed", entry: DEVIN_ENTRY, operation: "builtin_warm" }));
		announcer.onTurnOutcome(makeOutcome({ kind: "attributed", entry: DEVIN_ENTRY, providerId: "anthropic" }));
		expect(session.emitted).toEqual([]);

		// Unattributed ordinary turn on protocol-3 gateway emits ANSWERED_EVENT with []
		announcer.onTurnOutcome(makeOutcome({ kind: "unattributed_ordinary" }));
		expect(session.emitted).toEqual([answered([])]);
	});

	it("unattributed ordinary turn emits nothing on a non-protocol-3 gateway that never named answers", () => {
		const session = disposablePi();
		const gateway = new GatewayState();
		const announcer = new UpstreamsAnnouncer(
			session.pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			async () => ({ owners: {}, accounts: {} }),
			gateway,
		);
		announcer.register();
		announcer.onTurnOutcome(makeOutcome({ kind: "unattributed_ordinary" }));
		expect(session.emitted).toEqual([]);
	});

	it("aborts and drops late refresh results after session_shutdown, and swallows disposed pi errors", async () => {
		const session = disposablePi();
		let release!: (v: ModelAccounts) => void;
		const pending = new Promise<ModelAccounts>((r) => {
			release = r;
		});
		const announcer = new UpstreamsAnnouncer(
			session.pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			() => pending,
		);
		announcer.register();
		session.listeners.get(REQUEST_EVENT)!({});
		const task = announcer.refresh();
		session.shutdown(true);
		release(accounts);
		await expect(task).resolves.toBeUndefined();
		expect(session.emitted).toEqual([]);

		// Disposed without shutdown event: error is caught safely.
		const session2 = disposablePi();
		const announcer2 = new UpstreamsAnnouncer(
			session2.pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			async () => accounts,
		);
		announcer2.register();
		session2.shutdown(false);
		await expect(announcer2.refresh()).resolves.toBeUndefined();
		expect(session2.emitted).toEqual([]);
	});

	it("routesOfSources converts GatewaySources maps cleanly", () => {
		const sources: GatewaySources = {
			protocol: { supported: true, version: 3 },
			owners: new Map([["m1", "anthropic"]]),
			accounts: new Map([["m1", [login]]]),
			read: true,
			keeperPinSupported: true,
		};
		expect(routesOfSources(sources)).toEqual({
			owners: { m1: "anthropic" },
			accounts: { m1: [login] },
		});
	});
});
