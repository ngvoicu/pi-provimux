// Protocol-3 model discovery (`GET /v1/models` with `X-Provimux-Protocol: 3`), gateway account helpers,
// and post-completion `provimux:bridge:v4` route & outcome delivery.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfirmedAttempt } from "../extensions/attempt-tracker.ts";
import { ProvimuxBridgeHost } from "../extensions/bridge.ts";
import {
	type ConfirmedTurnOutcomeEvent,
	PROVIMUX_BRIDGE_CHANNEL,
	PROVIMUX_BRIDGE_VERSION,
	type ProvimuxBridgeV4,
} from "../extensions/bridge-contract.ts";
import {
	accountEntries,
	fetchGatewaySources,
	type GatewaySources,
	GatewayState,
	likelyAccounts,
	namedEntriesOf,
	parseGatewayAccounts,
} from "../extensions/gateway.ts";
import { createReadingsCatalog, ReadingsClient, type Ref } from "../extensions/readings/index.ts";
import { CacheLifetimes } from "../extensions/warm-guard.ts";
import { answeredAttempt, hasProtocol3Header, marker, provimuxList } from "./provimux-fixture.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const OPENROUTER = "openrouter/anthropic/claude-fable-5.2" as Ref;
const LOGIN_ENTRY = "claude-subscription/claude-fable-5-2" as Ref;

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
		// A list without keeper_pin pins nothing.
		expect(sources.keeperPinFormats).toEqual([]);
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
				keeperPin: [],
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
				keeperPin: [],
			},
		]);
		expect([...namedEntriesOf(accounts)].sort()).toEqual([LOGIN_ENTRY, OPENROUTER]);
		expect(likelyAccounts(accounts)).toEqual([accounts[0]]);
		expect(accountEntries(accounts[1]!)).toEqual([OPENROUTER]);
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
		expect(sources.keeperPinFormats).toEqual([]);
		expect(sources.accounts.size).toBe(0);
	});
});

describe("ProvimuxBridgeHost routes and post-completion outcomes", () => {
	function setup(sources: GatewaySources, agentDir = "/tmp/bridge-entry-test") {
		const listeners = new Map<string, Array<(data: unknown) => void>>();
		const pi = {
			on: vi.fn(),
			events: {
				emit: (channel: string, data: unknown) => {
					for (const fn of listeners.get(channel) ?? []) fn(data);
				},
				on: (channel: string, handler: (data: unknown) => void) => {
					listeners.set(channel, [...(listeners.get(channel) ?? []), handler]);
					return () => {
						listeners.set(
							channel,
							(listeners.get(channel) ?? []).filter((f) => f !== handler),
						);
					};
				},
			},
		} as unknown as ExtensionAPI;
		const gateway = new GatewayState(sources);
		const host = new ProvimuxBridgeHost({
			pi,
			agentDir,
			gateway,
			readingsClient: new ReadingsClient({ offline: () => true }),
			lifetimes: new CacheLifetimes({ rows: () => undefined, catalog: () => createReadingsCatalog(null, []) }),
			hasStartRecord: () => true,
			isSessionStartSettled: () => true,
			getConnection: () => ({ baseUrlInput: "http://127.0.0.1:19999", apiKey: "k" }),
			getModelById: () => undefined,
			codexKeeperFetchSupported: () => true,
		});
		host.register();
		let discovered: ProvimuxBridgeV4 | undefined;
		pi.events.emit(PROVIMUX_BRIDGE_CHANNEL, {
			kind: "discover",
			version: PROVIMUX_BRIDGE_VERSION,
			agentDir,
			reply: (bridge: ProvimuxBridgeV4) => {
				discovered = bridge;
			},
		});
		return { host, bridge: discovered!, gateway };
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

	it("exposes protocol-3 account rows and emits post-completion attributed & unattributed_ordinary outcomes", () => {
		const sources: GatewaySources = {
			protocol: { supported: true, version: 3 },
			owners: new Map([["claude-fable-5-2", "anthropic"]]),
			accounts: new Map([["claude-fable-5-2", loginAcct]]),
			read: true,
			keeperPinFormats: ["messages"],
		};
		const { host, bridge } = setup(sources);
		expect(bridge.getModelRoute("claude-fable-5-2")?.accounts).toEqual(loginAcct);
		expect(bridge.getAllModelRoutes().size).toBe(1);

		const outcomes: ConfirmedTurnOutcomeEvent[] = [];
		bridge.onConfirmedTurnOutcome((ev) => outcomes.push(ev));

		const keyMarker = marker("key-answer");
		const loginMarker = marker("login-answer");
		const makeConfirmed = (entry: Ref | null, account: string): ConfirmedAttempt => ({
			version: 3,
			providerId: "provimux",
			modelId: "claude-fable-5-2",
			registeredApi: "anthropic-messages",
			operation: "ordinary",
			protocolNegotiated: true,
			dispatchAt: "2026-12-06T00:00:00.000Z",
			completedAt: "2026-12-06T00:00:01.000Z",
			receipt: answeredAttempt({ account, entry, api: "messages" }),
			auth: { kind: "oauth", provider: "claude" },
			sentBody: undefined,
			sentServiceTier: null,
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
			stopReason: "stop",
		});

		const kAttempt = makeConfirmed(OPENROUTER, keyMarker);
		host.onTurnOutcome({ kind: "attributed", attempt: kAttempt, receipt: kAttempt.receipt! });
		const lAttempt = makeConfirmed(LOGIN_ENTRY, loginMarker);
		host.onTurnOutcome({ kind: "attributed", attempt: lAttempt, receipt: lAttempt.receipt! });
		const nullAttempt = makeConfirmed(null, keyMarker);
		host.onTurnOutcome({ kind: "attributed", attempt: nullAttempt, receipt: nullAttempt.receipt! });

		expect(
			outcomes.map((ev) =>
				ev.kind === "attributed"
					? {
							kind: ev.kind,
							modelId: ev.modelId,
							entry: ev.receipt.entry,
							account: ev.receipt.account,
							api: ev.receipt.api,
						}
					: { kind: ev.kind, reason: ev.reason },
			),
		).toEqual([
			{ kind: "attributed", modelId: "claude-fable-5-2", entry: OPENROUTER, account: keyMarker, api: "messages" },
			{ kind: "attributed", modelId: "claude-fable-5-2", entry: LOGIN_ENTRY, account: loginMarker, api: "messages" },
			{ kind: "attributed", modelId: "claude-fable-5-2", entry: null, account: keyMarker, api: "messages" },
		]);
	});
});
