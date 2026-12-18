/**
 * Pi's adapter switches (`compat`, `thinkingLevelMap`) for a route on a native format, built from providers.dev's
 * request facts and the route's cache switches alone. The one place that knows Pi's switch vocabulary: no model id,
 * provider name or Pi catalog decides anything here. Pure.
 */
import { ANTHROPIC_MESSAGES_API, OFF_LEVEL, OPENAI_RESPONSES_API, PI_LEVELS } from "./config.ts";
import type { CacheSwitches } from "./lifetimes.ts";
import type { NativeFormat, PiProviderModelCompat, ThinkingLevelMap } from "./model-formats.ts";
import type { RequestFacts, RouteEstimate } from "./readings/index.ts";

/** The API version the gateway and Pi's bundled SDK send to Anthropic; a `temperature` fact holds for this one only. */
const ANTHROPIC_VERSION = "2023-06-01";

/** What Pi registers for a model on a native format. */
export interface PiSwitches {
	api: NativeFormat;
	reasoning: boolean;
	compat: PiProviderModelCompat;
	thinkingLevelMap?: ThinkingLevelMap;
}

/** Pi's thinking levels for a model's effort levels; `off` only where `none` is one of them. */
export function buildThinkingLevelMap(levels: readonly string[]): ThinkingLevelMap | undefined {
	if (levels.length === 0) return undefined;
	const listed = new Set(levels);
	const map: ThinkingLevelMap = { off: listed.has(OFF_LEVEL) ? OFF_LEVEL : null };
	for (const level of PI_LEVELS) map[level] = listed.has(level) ? level : null;
	return map;
}

/** Whether a stated list holds every value. */
const holds = (list: readonly string[] | null, ...values: string[]): boolean =>
	list !== null && values.every((value) => list.includes(value));

/** No output limit is known: Pi must not send one. */
const outputSwitch = (route: RouteEstimate): PiProviderModelCompat =>
	route.max_output === null ? { supportsMaxOutputTokens: false } : {};

/**
 * Pi's switches for a route on a native format, from the route's request facts and cache switches. A fact the primary
 * entries state differently is unknown, and its feature stays off. Undefined when the readings do not state what the
 * format needs (a primary entry without a block, or on Messages no agreed thinking types for a model with effort
 * levels): the route then stays on the Codex format.
 */
export function piSwitchesFor(api: NativeFormat, route: RouteEstimate, cache: CacheSwitches): PiSwitches | undefined {
	const facts = route.request;
	if (!facts) return undefined;
	return api === ANTHROPIC_MESSAGES_API
		? messagesSwitches(facts, route, cache)
		: responsesSwitches(facts, route, cache);
}

/**
 * Anthropic Messages. Thinking follows the `thinking.type` values the model accepts: adaptive where `adaptive` is
 * accepted (levels from the effort levels), else budget thinking where `enabled` is (Pi's own budget sizes), else none.
 * `off` is offered only where `disabled` is accepted. Without the thinking fact only a model that lists no effort level
 * is registered, as never thinking: Pi would otherwise send budget thinking, which adaptive-only models refuse.
 */
function messagesSwitches(facts: RequestFacts, route: RouteEstimate, cache: CacheSwitches): PiSwitches | undefined {
	const types = facts.thinking_types;
	if (!types && route.effort_levels?.length !== 0) return undefined;
	const adaptive = types?.adaptive === true;
	const budget = !adaptive && types?.enabled === true;
	const levels = adaptive ? (route.effort_levels ?? []).filter((level) => level !== OFF_LEVEL) : [];
	if (adaptive && levels.length === 0) return undefined;
	const reasoning = adaptive || budget;
	// Off: Pi sends `thinking.type: "disabled"` unless the map sets `off` to null, when it sends no thinking field.
	const off: ThinkingLevelMap = types?.disabled === true ? {} : { off: null };
	const thinkingLevelMap: ThinkingLevelMap | undefined = adaptive
		? { ...off, ...Object.fromEntries(PI_LEVELS.map((level) => [level, levels.includes(level) ? level : null])) }
		: budget
			? { ...off, xhigh: null, max: null }
			: undefined;
	return {
		api: ANTHROPIC_MESSAGES_API,
		reasoning,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		compat: {
			forceAdaptiveThinking: adaptive,
			supportsTemperature: facts.temperature === true && facts.api_version === ANTHROPIC_VERSION,
			supportsStrictTools: facts.tools_strict === true,
			supportsMidConvoSystemMessages: facts.system_updates === true,
			supportsMidConvoToolChanges: holds(facts.tools_updates, "add", "remove"),
			supportsCacheControlOnTools: holds(facts.cache_targets, "tools"),
			supportsLongCacheRetention: cache.long,
			// Pi keeps a mid-conversation effort only on adaptive thinking; on budget thinking the level would be lost.
			...(adaptive && route.effort_updates === true ? { supportsMidConvoEffort: true } : {}),
			...outputSwitch(route),
		},
	};
}

/** OpenAI Responses: thinking levels from the effort levels, tool and cache switches from the facts. */
function responsesSwitches(facts: RequestFacts, route: RouteEstimate, cache: CacheSwitches): PiSwitches {
	const levels = route.effort_levels ?? [];
	const reasoning = levels.some((level) => level !== OFF_LEVEL);
	const thinkingLevelMap = buildThinkingLevelMap(levels);
	return {
		api: OPENAI_RESPONSES_API,
		reasoning,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		compat: {
			supportsStrictMode: facts.tools_strict === true,
			supportsOpenAIGrammarTools: holds(facts.tools_freeform, "lark", "regex"),
			supportsMidConvoSystemMessages: facts.system_updates === true,
			supportsAdditionalTools: holds(facts.tools_updates, "add"),
			supportsToolSearch: facts.tools_search === true,
			supportsExplicitPromptCacheMode: cache.explicitMode,
			supportsLongCacheRetention: cache.long,
			...(reasoning && route.effort_updates !== null ? { supportsMidConvoEffort: route.effort_updates } : {}),
			...outputSwitch(route),
		},
	};
}
