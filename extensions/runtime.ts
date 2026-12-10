/**
 * Process-scoped runtime registry consolidating the single global runtime key in `extensions/`.
 *
 * Holds per-canonical-`agentDir` process starts, non-global binding/attempt symbols,
 * instance-scoped compat dispatch, native Pi API provider wrappers, and footer patch state.
 */
import type { Api, SimpleStreamOptions, StreamFunction } from "@earendil-works/pi-ai";
import { PROVIMUX_CODEX_API, type ProvimuxCodexStreamSimple } from "./codex-stream.ts";
import type { KeeperFetchMode, StreamTransportConfig, TransportModelLike } from "./protocol3-transport.ts";
import { canonicalDir } from "./readings/cache.ts";
import { isObj } from "./readings/validate.ts";
import type { ProcessStart, StartConnection } from "./start.ts";

/** The single process-wide global registry key owned by `pi-provimux`. */
const RUNTIME_KEY = Symbol.for("pi-provimux.runtime.v3");

export const COMPAT_SOURCE_ID = "pi-provimux-global";

/** Canonical isolation key partitioning process state by `(canonicalDir(agentDir), instanceScope)`. */
export function scopeKey(agentDir: string, instanceScope?: string): string {
	const dir = canonicalDir(agentDir);
	return instanceScope === undefined ? `${dir}\0` : `${dir}\0s:${instanceScope}`;
}

/** Instance-owned metadata attached to every registered Pi chat model via `runtime.modelBindingKey`. */
export interface ModelBinding {
	readonly agentDir: string;
	readonly instanceId: string;
	readonly instanceScope?: string;
	readonly providerId: string;
	readonly getConnection: () => StartConnection | undefined;
	readonly protocol3Enabled: () => boolean;
	readonly isKeeperFetch: (fetchFn: typeof fetch) => KeeperFetchMode | undefined;
	readonly keeperMessagesUrl: () => string | undefined;
	readonly transport: StreamTransportConfig;
}

export interface CompatEntry {
	readonly instanceId: string;
	readonly agentDir: string;
	readonly providerId: string;
	readonly rawStream: ProvimuxCodexStreamSimple;
	readonly rawStreamSimple: ProvimuxCodexStreamSimple;
}

export type ApiMethod = "stream" | "streamSimple";

export interface ApiImplementation {
	stream: (model: TransportModelLike, context: unknown, options?: Record<string, unknown>) => unknown;
	streamSimple: (model: TransportModelLike, context: unknown, options?: Record<string, unknown>) => unknown;
}

export type StreamWrapFn = (
	original: ApiImplementation[ApiMethod],
	binding: ModelBinding,
) => ApiImplementation[ApiMethod];

export interface ApiWrap {
	implementation: ApiImplementation;
	originals: Pick<ApiImplementation, ApiMethod>;
	wrappers: Pick<ApiImplementation, ApiMethod>;
	instances: Map<string, { agentDir: string; instanceScope?: string; binding?: ModelBinding; wrap: StreamWrapFn }>;
}

export interface FooterModelLike {
	id: string;
	provider: string;
	reasoning: boolean;
	contextWindow: number;
}

export interface FooterControllerLike {
	readonly instanceId?: string;
	isProviderModel(model: FooterModelLike): boolean;
	renderWith(
		originalRender: (width: number) => string[],
		footer: unknown,
		model: FooterModelLike,
		thinkingLevel: string,
		autoCompactEnabled: boolean,
		width: number,
	): string[];
}

export interface FooterPatchState {
	prototype: { render: (width: number) => string[] };
	controllers: Set<FooterControllerLike>;
	originalRender: (width: number) => string[];
	patchedRender: (width: number) => string[];
}

export interface ProvimuxRuntime {
	readonly starts: Map<string, ProcessStart>;
	readonly modelBindingKey: symbol;
	readonly confirmedAttemptKey: symbol;
	readonly sentAttemptKey: symbol;
	readonly compat: { readonly entries: Map<string, CompatEntry> };
	readonly apiWraps: Map<string, ApiWrap>;
	footerPatch?: FooterPatchState;
}

export function getRuntime(): ProvimuxRuntime {
	const host = globalThis as Record<symbol, ProvimuxRuntime | undefined>;
	let runtime = host[RUNTIME_KEY];
	if (!runtime) {
		runtime = {
			starts: new Map(),
			modelBindingKey: Symbol("pi-provimux.model-binding"),
			confirmedAttemptKey: Symbol("pi-provimux.confirmed-attempt"),
			sentAttemptKey: Symbol("pi-provimux.sent-attempt"),
			compat: { entries: new Map() },
			apiWraps: new Map(),
		};
		host[RUNTIME_KEY] = runtime;
	}
	return runtime;
}

/** Resolve and canonicalize `agentDir` once at extension factory entry. */
export function resolveCanonicalAgentDir(
	explicit: string | undefined,
	apiAgentDir: string | undefined,
	fallback: () => string,
): string {
	const raw =
		typeof explicit === "string" && explicit.trim()
			? explicit.trim()
			: typeof apiAgentDir === "string" && apiAgentDir.trim()
				? apiAgentDir.trim()
				: fallback();
	return canonicalDir(raw);
}

/** Attach an instance `ModelBinding` as an own enumerable non-global symbol (survives `{ ...model }`, omitted by JSON). */
export function attachModelBinding<M extends object>(model: M, binding: ModelBinding): M {
	return { ...model, [getRuntime().modelBindingKey]: binding };
}

export function modelBindingOf(model: unknown): ModelBinding | undefined {
	if (!isObj(model)) return undefined;
	const value = (model as Record<symbol, unknown>)[getRuntime().modelBindingKey];
	return isObj(value) && typeof value.instanceId === "string" ? (value as unknown as ModelBinding) : undefined;
}

/** Resolve the target compat entry strictly by `model[runtime.modelBindingKey]?.instanceId` (no LIFO mixing). */
function resolveCompatEntry(model: { provider?: string }): CompatEntry | undefined {
	const { entries } = getRuntime().compat;
	const binding = modelBindingOf(model);
	if (binding) return entries.get(binding.instanceId);
	if (entries.size !== 1) return undefined;
	const [sole] = entries.values();
	return sole && model.provider === sole.providerId ? sole : undefined;
}

/** Register an instance's Codex compat stream entry strictly under `runtime.compat`. */
export function registerCompatEntry(options: {
	entry: CompatEntry;
	wrapServiceTier: (fn: ProvimuxCodexStreamSimple) => ProvimuxCodexStreamSimple;
	registerApiProvider: (
		provider: {
			api: typeof PROVIMUX_CODEX_API;
			stream: StreamFunction<typeof PROVIMUX_CODEX_API>;
			streamSimple: StreamFunction<typeof PROVIMUX_CODEX_API, SimpleStreamOptions>;
		},
		sourceId: string,
	) => void;
	unregisterApiProviders: (sourceId: string) => void;
}): () => void {
	const { compat } = getRuntime();
	const { entry, wrapServiceTier, registerApiProvider, unregisterApiProviders } = options;
	compat.entries.set(entry.instanceId, entry);
	const dispatch = (method: "stream" | "streamSimple") =>
		wrapServiceTier((model, context, callOptions) => {
			const active = resolveCompatEntry(model as { provider?: string });
			if (!active) {
				throw new Error(
					`No active provider ${method} handler registered for provider: ${(model as { provider?: string }).provider} (api: ${PROVIMUX_CODEX_API})`,
				);
			}
			return active[method === "stream" ? "rawStream" : "rawStreamSimple"](model, context, callOptions);
		});
	unregisterApiProviders(COMPAT_SOURCE_ID);
	registerApiProvider(
		{
			api: PROVIMUX_CODEX_API,
			stream: dispatch("stream") as StreamFunction<typeof PROVIMUX_CODEX_API>,
			streamSimple: dispatch("streamSimple") as StreamFunction<typeof PROVIMUX_CODEX_API, SimpleStreamOptions>,
		},
		COMPAT_SOURCE_ID,
	);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		compat.entries.delete(entry.instanceId);
		if (compat.entries.size === 0) unregisterApiProviders(COMPAT_SOURCE_ID);
	};
}

export function resetCompatCoordinator(): void {
	getRuntime().compat.entries.clear();
}

function matchFooterController(
	controllers: Set<FooterControllerLike>,
	model: FooterModelLike,
): FooterControllerLike | undefined {
	const binding = modelBindingOf(model);
	if (binding) {
		for (const candidate of controllers) {
			if (candidate.instanceId === binding.instanceId) return candidate;
		}
		return undefined;
	}
	let sole: FooterControllerLike | undefined;
	for (const candidate of controllers) {
		if (!candidate.isProviderModel(model)) continue;
		if (!candidate.instanceId) return candidate;
		if (sole) return undefined;
		sole = candidate;
	}
	return sole;
}

/** Install or attach to the single runtime-tracked `FooterComponent.prototype.render` patch. */
export function installRuntimeFooterPatch(
	prototype: { render: (width: number) => string[] },
	controller: FooterControllerLike,
): void {
	const runtime = getRuntime();
	let state = runtime.footerPatch;
	if (!state || state.prototype !== prototype || prototype.render !== state.patchedRender) {
		const originalRender = prototype.render;
		const controllers = new Set<FooterControllerLike>();
		const patchedRender = function (this: unknown, width: number): string[] {
			const footer = this as {
				session?: { state?: { model?: FooterModelLike; thinkingLevel?: string } };
				autoCompactEnabled?: boolean;
			};
			const model = footer.session?.state?.model;
			const active = model ? matchFooterController(controllers, model) : undefined;
			if (!model || !active) return originalRender.call(this, width);
			return active.renderWith(
				(w) => originalRender.call(this, w),
				footer,
				model,
				footer.session?.state?.thinkingLevel ?? "off",
				footer.autoCompactEnabled ?? false,
				width,
			);
		};
		state = { prototype, controllers, originalRender, patchedRender };
		runtime.footerPatch = state;
		prototype.render = patchedRender;
	}
	state.controllers.add(controller);
}

export function removeRuntimeFooterPatch(controller: FooterControllerLike): void {
	const runtime = getRuntime();
	const state = runtime.footerPatch;
	if (!state) return;
	state.controllers.delete(controller);
	if (state.controllers.size > 0) return;
	if (state.prototype.render === state.patchedRender) state.prototype.render = state.originalRender;
	runtime.footerPatch = undefined;
}

/** Unused Api type alias anchor avoided; re-export only runtime types needed by callers. */
export type RuntimeApi = Api;
