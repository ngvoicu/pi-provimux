/**
 * A model whose thinking levels are unknown: providers.dev states none for it, because the gateway names no entry for
 * the model yet (Devin, a Muse login, Antigravity, Vertex, Copilot, Kimi, the Codex login over its WebSocket, before
 * an answer names one), or because the listing of the entry it names lists none.
 *
 * Unknown is not "no reasoning". Pi acts on "no reasoning": it moves the session's level to off and records that, and
 * once the levels are known the session stays at off. So such a model is registered as "levels not known":
 * - reasoning, with every one of Pi's levels offered, and the mark `levelsUnknown` (as `serviceTiersUnknown` marks the
 *   Fast tier), so Pi keeps and records the level the user chose;
 * - every request for it goes out with no effort: the level is taken off the options before Pi's adapter is called,
 *   and off the final payload (`withoutLevel`), so the body is the one sent for a model with no reasoning;
 * - when a registration gives it its levels, Pi's own move (`pi.setThinkingLevel(pi.getThinkingLevel())`, index.ts),
 *   which changes the level only where the model lacks it.
 *
 * On Pi's own two adapters (Claude's Messages format, OpenAI Responses) the level is taken off in the wrap of their
 * implementation (upstreams.ts). Where that wrap is not in place, such a model is registered as before: no reasoning
 * (`asRegistered`).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PI_LEVELS } from "./thinking-levels.ts";

/** Pi's API of Claude's Messages format and of its OpenAI Responses adapter. */
const MESSAGES_API = "anthropic-messages";
const RESPONSES_API = "openai-responses";

/** Pi's own adapters this provider sends models with: their payload is changed in the wrap of their implementation. */
export const PI_ADAPTER_APIS = [MESSAGES_API, RESPONSES_API] as const;

/** The footer's key for the line shown while the current model's levels are unknown. */
export const LEVELS_STATUS_KEY = "provimux-levels";

/** What a model carries of its levels: Pi's switches, and the mark. */
export interface LevelsModel {
	id?: string;
	provider?: string;
	api?: string;
	reasoning?: boolean;
	thinkingLevelMap?: Partial<Record<string, string | null>>;
	/** Its thinking levels are unknown: every level offered, none sent. */
	levelsUnknown?: true;
	/** The providers.dev entries its values were read from; none: the gateway names none yet. */
	entries?: readonly string[];
}

export function isLevelsUnknown(model: unknown): boolean {
	return !!model && typeof model === "object" && (model as LevelsModel).levelsUnknown === true;
}

/**
 * The level map of a model whose levels are unknown: every one of Pi's levels offered (xhigh and max need a value to
 * be offered). What each maps to is never sent.
 */
export function everyLevelOffered(): Record<string, string> {
	return Object.fromEntries(PI_LEVELS.map((level) => [level, level === "off" ? "none" : level]));
}

/**
 * The model as Pi gets it. A model of unknown levels sent by one of Pi's own adapters whose wrap is not in place
 * (`levelTakenOff` false for its API) is registered as before: no reasoning, no level map, no mark.
 */
export function asRegistered<M extends LevelsModel>(model: M, levelTakenOff: (api: string) => boolean): M {
	if (!model.levelsUnknown || !model.api || levelTakenOff(model.api)) return model;
	const { levelsUnknown: _mark, thinkingLevelMap: _map, ...rest } = model;
	return { ...rest, reasoning: false } as M;
}

/** The options of a request with no level: `reasoning` (streamSimple) and `reasoningEffort` (stream) taken off. */
export function withoutLevelOptions<O>(options: O): O {
	if (!options || typeof options !== "object") return options;
	const record = options as Record<string, unknown>;
	if (!("reasoning" in record) && !("reasoningEffort" in record)) return options;
	const { reasoning: _reasoning, reasoningEffort: _effort, ...rest } = record;
	return rest as O;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * A final payload with no effort: on Claude's Messages format no `thinking` and no `output_config.effort`; on the
 * Codex format and OpenAI Responses no `reasoning` and no `configuration_update` item. What else it holds is as built.
 */
export function withoutLevel(api: string | undefined, payload: unknown): unknown {
	if (!isRecord(payload)) return payload;
	if (api === MESSAGES_API) {
		const { thinking: _thinking, output_config: config, ...rest } = payload;
		if (!isRecord(config)) return rest;
		const { effort: _effort, ...kept } = config;
		return Object.keys(kept).length > 0 ? { ...rest, output_config: kept } : rest;
	}
	const { reasoning: _reasoning, ...rest } = payload;
	if (!Array.isArray(rest.input)) return rest;
	const input = rest.input.filter((item) => !(isRecord(item) && item.type === "configuration_update"));
	return { ...rest, input };
}

type PayloadHook = (payload: unknown, model: never) => unknown;

/**
 * The options of a request for a model of unknown levels: no level asked of Pi's adapter, and the final payload (after
 * Pi's own hook and any other extension's) with no effort. Other models' options are returned as given.
 */
export function levelsUnknownOptions<O>(model: unknown, options: O): O {
	if (!isLevelsUnknown(model)) return options;
	const api = (model as LevelsModel).api;
	const given = withoutLevelOptions(options) as (O & { onPayload?: PayloadHook }) | undefined;
	const onPayload = given?.onPayload;
	return {
		...(given ?? {}),
		onPayload: async (payload: unknown, payloadModel: never) => {
			const next = await onPayload?.(payload, payloadModel);
			return withoutLevel(api, next === undefined ? payload : next);
		},
	} as O;
}

/** A stream function whose requests for a model of unknown levels carry no effort (`levelsUnknownOptions`). */
export function levelsUnknownStream<M, C, O, R>(
	stream: (model: M, context: C, options: O) => R,
): (model: M, context: C, options: O) => R {
	return (model, context, options) => stream(model, context, levelsUnknownOptions(model, options));
}

// ---------------------------------------------------------------------------
// What the user is told
// ---------------------------------------------------------------------------

/** The first eight ids, and how many more. */
function named(ids: readonly string[]): string {
	const shown = ids.slice(0, 8).join(", ");
	return ids.length > 8 ? `${shown} and ${ids.length - 8} more` : shown;
}

/** The models with an account the gateway tries first, or only a fallback, that names no providers.dev entry. */
export interface UnnamedAccounts {
	first: string[];
	fallback: string[];
}

/**
 * The lines said once per load: one for the models with an account the gateway tries first that names no entry, one
 * for those where only a fallback names none. None where every account names its entry.
 */
export function unnamedAccountLines(unnamed: UnnamedAccounts | undefined, total: number): string[] {
	const lines: string[] = [];
	if (unnamed && unnamed.first.length > 0)
		lines.push(
			`${unnamed.first.length} of ${total} models have an account the server tries first that names no providers.dev entry yet: ${named(unnamed.first)}. Their window, output limit, price and thinking levels are unknown until an answer names the entry; a thinking level you set is kept, and sent from then.`,
		);
	if (unnamed && unnamed.fallback.length > 0)
		lines.push(
			`${unnamed.fallback.length} of ${total} models have a fallback account that names no providers.dev entry: ${named(unnamed.fallback)}. Until an answer of that account names its entry, their values are unknown too (a thinking level you set is kept, and not sent), and Fast is not offered on them.`,
		);
	return lines;
}

/** The footer's line while the current model's levels are unknown; undefined for any other model. */
export function levelsStatus(model: unknown): string | undefined {
	if (!isLevelsUnknown(model)) return undefined;
	const entries = (model as LevelsModel).entries ?? [];
	return entries.length === 0
		? "thinking level not sent: levels unknown until an answer names the model's entry"
		: "thinking level not sent: providers.dev lists no levels for this model";
}

/**
 * Shows `levelsStatus` for the session's model in the footer: at the start, on a change of model, and whenever the
 * returned function is called (after a registration).
 */
export function registerLevelsFooter(pi: ExtensionAPI, providerId: string): () => void {
	let current: ExtensionContext | undefined;
	const show = (ctx: ExtensionContext | undefined, selected?: unknown) => {
		try {
			if (!ctx?.hasUI) return;
			const model = (selected ?? ctx.model) as LevelsModel | undefined;
			const status = model?.provider === providerId ? levelsStatus(model) : undefined;
			ctx.ui.setStatus(LEVELS_STATUS_KEY, status === undefined ? undefined : ctx.ui.theme.fg("dim", status));
		} catch {
			// A context from a session that is gone: its footer is too.
		}
	};
	pi.on("session_start", (_event, ctx) => {
		current = ctx;
		show(ctx);
	});
	pi.on("model_select", (event, ctx) => {
		current = ctx;
		show(ctx, event.model);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		try {
			if (ctx?.hasUI) ctx.ui.setStatus(LEVELS_STATUS_KEY, undefined);
		} catch {
			// Gone with its session.
		}
		current = undefined;
	});
	return () => show(current);
}
