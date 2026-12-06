// The providers.dev entries Provimux names in Protocol 3 (`GET /v1/models` with `X-Provimux-Protocol: 3` and
// post-completion `ConfirmedAttempt` receipts): read cleanly, validated at live ingress, and never guessed from
// model names, credentials, or hosts.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	fetchGatewaySources,
	type GatewaySources,
	GatewayState,
	namedEntriesOf,
	parseGatewayAccounts,
} from "../extensions/gateway.ts";
import type { ConfirmedAttempt } from "../extensions/protocol3-transport.ts";
import type { Ref } from "../extensions/readings/types.ts";
import {
	ANSWERED_EVENT,
	accountRow,
	ENTRY_EVENT,
	REQUEST_EVENT,
	routeOf,
	routesOfSources,
	UPSTREAMS_EVENT,
	UpstreamsAnnouncer,
} from "../extensions/upstreams.ts";
import { answeredAttempt, hasProtocol3Header, marker, provimuxList } from "./provimux-fixture.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const OPENROUTER = "openrouter/anthropic/claude-fable-5.2" as Ref;
const LOGIN_ENTRY = "claude-subscription/claude-fable-5-2" as Ref;
const LOGIN = { provider: "claude-subscription", model: "claude-fable-5-2", subscription: true, entry: LOGIN_ENTRY };
const KEY = { provider: "openrouter", model: "anthropic/claude-fable-5.2", subscription: false, entry: OPENROUTER };

describe("Protocol-3 model discovery", () => {
	it("sends X-Provimux-Protocol: 3 (zero query params) and decodes answered, expected, adds, and billing_mode", async () => {
		const seen: Array<{ url: string; p3: boolean }> = [];
		const a1 = marker("login");
		const a2 = marker("key");
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string, init?: { headers?: unknown }) => {
				seen.push({ url: input, p3: hasProtocol3Header(init?.headers) });
				return Response.json(
					provimuxList([
						{
							id: "claude-fable-5-2",
							owned_by: "anthropic",
							accounts: [
								{
									provider: "claude",
									kind: "oauth",
									priority: 5,
									account: a1,
									answered: [LOGIN_ENTRY, OPENROUTER],
									billing_mode: "included",
								},
								{
									provider: "claude",
									kind: "apikey",
									priority: 1,
									account: a2,
									answered: [],
									expected: OPENROUTER,
									adds: { "cache.retention": "1h" },
								},
							],
						},
					]),
				);
			}),
		);
		const sources = await fetchGatewaySources("http://gw/v1/models", "k");
		expect(seen).toEqual([{ url: "http://gw/v1/models", p3: true }]);
		expect(sources.protocol).toEqual({ supported: true, version: 3 });
		expect(sources.keeperPinSupported).toBe(true);
		const accounts = sources.accounts.get("claude-fable-5-2")!;
		expect(accounts).toEqual([
			{
				provider: "claude",
				kind: "oauth",
				priority: 5,
				host: null,
				forecast: {
					gateway_protocol: 3,
					account: a1,
					model: "claude-fable-5-2",
					answered: [LOGIN_ENTRY, OPENROUTER],
					expected: null,
					adds: {},
					billing_mode: "included",
				},
			},
			{
				provider: "claude",
				kind: "apikey",
				priority: 1,
				host: null,
				forecast: {
					gateway_protocol: 3,
					account: a2,
					model: "claude-fable-5-2",
					answered: [],
					expected: OPENROUTER,
					adds: { "cache.retention": "1h" },
					billing_mode: null,
				},
			},
		]);
		expect([...namedEntriesOf(accounts)].sort()).toEqual([LOGIN_ENTRY, OPENROUTER]);
	});

	it("fails closed when gateway omits gateway_protocol: 3 (even if accounts are present)", async () => {
		vi.stubGlobal("fetch", async () =>
			Response.json({
				contract: 2,
				data: [
					{ id: "claude-fable-5-2", owned_by: "anthropic", accounts: [{ provider: "claude", kind: "oauth" }] },
				],
			}),
		);
		const sources = await fetchGatewaySources("http://gw/v1/models", "k");
		expect(sources.read).toBe(true);
		expect(sources.protocol).toEqual({ supported: false, reason: "not_protocol_3" });
		expect(sources.keeperPinSupported).toBe(false);
		expect(sources.accounts.size).toBe(0);
	});
});

describe("routes", () => {
	const route = (rawAccounts: unknown[]) =>
		routeOf("claude-fable-5-2", {
			owners: { "claude-fable-5-2": "anthropic" },
			accounts: { "claude-fable-5-2": parseGatewayAccounts(rawAccounts, "claude-fable-5-2") },
		});
	const makeRow = (opts: {
		provider?: string;
		kind?: "oauth" | "apikey";
		priority?: number;
		host?: string | null;
		answered?: Ref[];
		expected?: Ref | null;
		undisclosed?: boolean;
	}) => ({
		provider: opts.provider ?? "claude",
		kind: opts.kind ?? "oauth",
		priority: opts.priority ?? 5,
		host: opts.host ?? null,
		forecast: opts.undisclosed
			? null
			: {
					gateway_protocol: 3,
					account: marker(`${opts.provider ?? "claude"}/${opts.priority ?? 5}`),
					model: "claude-fable-5-2",
					answered: opts.answered ?? [],
					expected: opts.expected ?? null,
					adds: {},
					billing_mode: null,
				},
	});

	it("are the entries the accounts named: those tried first, then the fallbacks", () => {
		expect(
			route([
				makeRow({ priority: 5, answered: [LOGIN_ENTRY] }),
				makeRow({
					provider: "openai-compatible-openrouter",
					kind: "apikey",
					priority: 0,
					host: "openrouter.ai",
					answered: [OPENROUTER],
				}),
			]),
		).toEqual({ upstreams: [LOGIN], fallbacks: [KEY] });
	});

	it("never from a credential, a host or an owner: an unnamed or forecast: null primary makes the route unknown", () => {
		expect(
			route([makeRow({ answered: [] }), makeRow({ kind: "apikey", priority: 0, answered: [OPENROUTER] })]),
		).toEqual({
			upstreams: [],
			fallbacks: [KEY],
		});
		expect(
			route([makeRow({ undisclosed: true }), makeRow({ kind: "apikey", priority: 0, answered: [OPENROUTER] })]),
		).toEqual({
			upstreams: [],
			fallbacks: [KEY],
		});
		expect(routeOf("claude-fable-5-2", { owners: { "claude-fable-5-2": "anthropic" }, accounts: {} })).toEqual({
			upstreams: [],
		});
	});

	it("uses expected when answered is empty", () => {
		expect(route([makeRow({ answered: [], expected: LOGIN_ENTRY })])).toEqual({ upstreams: [LOGIN] });
	});
});

describe("UpstreamsAnnouncer events", () => {
	function setup(sources: GatewaySources) {
		const listeners = new Map<string, (data: unknown) => void>();
		const emitted: Array<[string, unknown]> = [];
		const pi = {
			on: vi.fn(),
			events: {
				emit: (channel: string, data: unknown) => emitted.push([channel, data]),
				on: (channel: string, handler: (data: unknown) => void) => {
					listeners.set(channel, handler);
					return () => {};
				},
			},
		} as unknown as ExtensionAPI;
		const gateway = new GatewayState(sources);
		const announcer = new UpstreamsAnnouncer(
			pi,
			"provimux",
			() => ({ baseUrlInput: "x", apiKey: "k" }),
			async () => routesOfSources(gateway.sources()),
			gateway,
		);
		announcer.register();
		return { announcer, gateway, listeners, emitted };
	}

	const loginAcct = parseGatewayAccounts(
		[
			{
				provider: "claude",
				kind: "oauth",
				priority: 5,
				host: null,
				forecast: {
					gateway_protocol: 3,
					account: marker("login"),
					model: "claude-fable-5-2",
					answered: [LOGIN_ENTRY],
					expected: null,
					adds: {},
					billing_mode: "included",
				},
			},
			{
				provider: "openai-compatible-openrouter",
				kind: "apikey",
				priority: 1,
				host: "openrouter.ai",
				forecast: {
					gateway_protocol: 3,
					account: marker("or"),
					model: "claude-fable-5-2",
					answered: [OPENROUTER],
					expected: null,
					adds: {},
					billing_mode: null,
				},
			},
		],
		"claude-fable-5-2",
	);

	it("emits UPSTREAMS_EVENT with protocol-3 account rows and post-completion ENTRY_EVENT + ANSWERED_EVENT", async () => {
		const sources: GatewaySources = {
			protocol: { supported: true, version: 3 },
			owners: new Map([["claude-fable-5-2", "anthropic"]]),
			accounts: new Map([["claude-fable-5-2", loginAcct]]),
			read: true,
			keeperPinSupported: true,
		};
		const { announcer, listeners, emitted } = setup(sources);
		listeners.get(REQUEST_EVENT)!({});
		await announcer.refresh();
		expect(emitted).toEqual([
			[
				UPSTREAMS_EVENT,
				{
					provider: "provimux",
					models: {
						"claude-fable-5-2": {
							upstreams: [LOGIN],
							fallbacks: [KEY],
							accounts: loginAcct.map(accountRow),
						},
					},
				},
			],
		]);

		emitted.length = 0;
		const keyMarker = marker("key-answer");
		const loginMarker = marker("login-answer");
		const makeConfirmed = (entry: Ref | null, account: string, authKind: "oauth" | "apikey"): ConfirmedAttempt => ({
			version: 3,
			providerId: "provimux",
			modelId: "claude-fable-5-2",
			registeredApi: "anthropic-messages",
			operation: "ordinary",
			protocolNegotiated: true,
			dispatchAt: "2026-12-06T00:00:00.000Z",
			completedAt: "2026-12-06T00:00:01.000Z",
			receipt: answeredAttempt({ account, entry, api: "messages" }),
			auth: { kind: authKind, provider: "claude" },
			sentBody: undefined,
			sentServiceTier: null,
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
			stopReason: "stop",
		});

		const kAttempt = makeConfirmed(OPENROUTER, keyMarker, "apikey");
		announcer.onTurnOutcome({ kind: "attributed", attempt: kAttempt, receipt: kAttempt.receipt! });
		const lAttempt = makeConfirmed(LOGIN_ENTRY, loginMarker, "oauth");
		announcer.onTurnOutcome({ kind: "attributed", attempt: lAttempt, receipt: lAttempt.receipt! });
		const nullAttempt = makeConfirmed(null, keyMarker, "apikey");
		announcer.onTurnOutcome({ kind: "attributed", attempt: nullAttempt, receipt: nullAttempt.receipt! });

		expect(emitted).toEqual([
			[
				ENTRY_EVENT,
				{
					provider: "provimux",
					model: "claude-fable-5-2",
					entry: OPENROUTER,
					account: keyMarker,
					billing_mode: null,
					api: "messages",
				},
			],
			[ANSWERED_EVENT, { provider: "provimux", model: "claude-fable-5-2", upstreams: [KEY] }],
			[
				ENTRY_EVENT,
				{
					provider: "provimux",
					model: "claude-fable-5-2",
					entry: LOGIN_ENTRY,
					account: loginMarker,
					billing_mode: null,
					api: "messages",
				},
			],
			[ANSWERED_EVENT, { provider: "provimux", model: "claude-fable-5-2", upstreams: [LOGIN] }],
			[
				ENTRY_EVENT,
				{
					provider: "provimux",
					model: "claude-fable-5-2",
					entry: null,
					account: keyMarker,
					billing_mode: null,
					api: "messages",
				},
			],
			[ANSWERED_EVENT, { provider: "provimux", model: "claude-fable-5-2", upstreams: [] }],
		]);
	});
});
