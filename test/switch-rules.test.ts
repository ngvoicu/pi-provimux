/**
 * Pi's switches on a native format, one rule per row: the cache switches, which every entry the accounts may answer
 * with must publish, and the Messages switches that one fact turns on only together with another.
 */
import { describe, expect, it } from "vitest";
import { ANTHROPIC_MESSAGES_API, OPENAI_RESPONSES_API } from "../extensions/config.ts";
import type { GatewayAccount } from "../extensions/gateway.ts";
import { type CacheSwitches, cacheSwitchesOf } from "../extensions/lifetimes.ts";
import { UNKNOWN_VALUES } from "../extensions/model-map.ts";
import { piSwitchesFor } from "../extensions/pi-switches.ts";
import type { ReadingJSON, RequestFacts, RouteEstimate } from "../extensions/readings/index.ts";
import { catalogOf, exampleDataset, readingOf, requestFacts, withReadings } from "./providers-dev-fixture.ts";
import { accountRow } from "./provimux-fixture.ts";

const OFF: CacheSwitches = { long: false, explicitMode: false };

/** The pinned examples, with OpenAI readings that each publish only the retention settings named. */
function readingsCatalog() {
	const data = exampleDataset();
	const astra = readingOf(data, "openai/gpt-6.3-astra")!;
	const publishing = (model: string, ...settings: Array<[path: string, value: string, api?: string]>): ReadingJSON => {
		const reading = structuredClone(astra);
		reading.cache!.retention!.options = settings.map(([path, value, api = "responses"]) => ({
			profile: value,
			when: { api },
			settings: [{ location: "body", path, scope: "request", value }],
		}));
		return { ...reading, model, name: model };
	};
	withReadings(data, "openai", [
		publishing("zz-12h", ["/prompt_cache_options/ttl", "12h"]),
		publishing("zz-24h", ["/prompt_cache_retention", "24h"]),
		publishing("zz-30m-and-24h", ["/prompt_cache_options/ttl", "30m"], ["/prompt_cache_retention", "24h"]),
		publishing("zz-30m-chat-completions", ["/prompt_cache_options/ttl", "30m", "chat-completions"]),
	]);
	return catalogOf(data);
}

const onClaude = (...answered: string[]) =>
	accountRow({ provider: "claude", kind: "oauth", answered }, answered.join("+")) as GatewayAccount;
const onKey = (...answered: string[]) =>
	accountRow({ provider: "codex", kind: "apikey", answered }, answered.join("+")) as GatewayAccount;
const namesNoEntry = accountRow({ provider: "claude", kind: "oauth", account: null }) as GatewayAccount;

describe("the cache switches: on only where every entry the accounts may answer with publishes what Pi sends", () => {
	const M = ANTHROPIC_MESSAGES_API;
	const R = OPENAI_RESPONSES_API;
	const CASES: Array<[name: string, api: typeof M | typeof R, accounts: GatewayAccount[], switches: CacheSwitches]> = [
		[
			"Messages: both accounts' entries publish 1h",
			M,
			[onClaude("anthropic/claude-opus-5-5"), onClaude("claude-subscription/claude-opus-5-5")],
			{ long: true, explicitMode: false },
		],
		[
			"Messages: the second account's entry publishes no lifetime",
			M,
			[onClaude("anthropic/claude-opus-5-5"), onClaude("anthropic/claude-opus-4-8")],
			OFF,
		],
		[
			"Messages: one of an account's entries publishes no lifetime",
			M,
			[onClaude("anthropic/claude-opus-5-5", "anthropic/claude-opus-4-8")],
			OFF,
		],
		["Messages: an account names no entry", M, [onClaude("anthropic/claude-opus-5-5"), namesNoEntry], OFF],
		["Messages: an entry not held", M, [onClaude("anthropic/not-a-model")], OFF],
		["Messages: no account", M, [], OFF],
		["Responses: 30m published (Astra)", R, [onKey("openai/gpt-6.3-astra")], { long: true, explicitMode: true }],
		[
			"Responses: 30m and 24h published: 30m is tried first",
			R,
			[onKey("openai/zz-30m-and-24h")],
			{ long: true, explicitMode: true },
		],
		["Responses: 24h alone", R, [onKey("openai/zz-24h")], { long: true, explicitMode: false }],
		["Responses: 12h on the 30m setting's path is not 30m", R, [onKey("openai/zz-12h")], OFF],
		["Responses: 30m published for chat-completions only", R, [onKey("openai/zz-30m-chat-completions")], OFF],
		[
			"Responses: the second account's entry publishes no lifetime (gpt-5.5)",
			R,
			[onKey("openai/gpt-6.3-astra"), onKey("openai/gpt-5.5")],
			OFF,
		],
		[
			"Responses: 24h on one account, 30m on the other: neither on both",
			R,
			[onKey("openai/zz-24h"), onKey("openai/gpt-6.3-astra")],
			OFF,
		],
	];

	it.each(CASES)("%s", (_name, api, accounts, switches) => {
		expect(cacheSwitchesOf(readingsCatalog(), accounts, api)).toEqual(switches);
	});
});

describe("Messages switches that one fact turns on only together with another", () => {
	const ADAPTIVE = { adaptive: true, enabled: false, disabled: true };
	const BUDGET = { adaptive: false, enabled: true, disabled: true };
	const compatFor = (request: Partial<RequestFacts>, values: Partial<RouteEstimate> = {}) =>
		piSwitchesFor(
			ANTHROPIC_MESSAGES_API,
			{
				...UNKNOWN_VALUES,
				max_output: 64_000,
				effort_levels: ["low", "medium", "high"],
				request: requestFacts(request),
				...values,
			},
			OFF,
		)?.compat;

	it("a temperature only for the API version Pi sends, 2023-06-01", () => {
		const temperature = (api_version: string | null) =>
			compatFor({ thinking_types: BUDGET, temperature: true, api_version })?.supportsTemperature;
		expect([null, "2026-10-21", "2023-06-01"].map(temperature)).toEqual([false, false, true]);
	});

	it("a mid-conversation effort change only on adaptive thinking", () => {
		const midConvoEffort = (thinking_types: typeof ADAPTIVE) =>
			compatFor({ thinking_types }, { effort_updates: true })?.supportsMidConvoEffort;
		expect([midConvoEffort(ADAPTIVE), midConvoEffort(BUDGET)]).toEqual([true, undefined]);
	});
});
