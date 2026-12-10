/**
 * Wrap Pi's native API providers (`anthropic-messages`, `openai-responses`) once per process and dispatch each
 * call to the instance that registered the model, letting guarded Keeper sends through unwrapped.
 */
import type { TransportModelLike } from "./attempt-tracker.ts";
import { isObj } from "./readings/validate.ts";
import {
	type ApiImplementation,
	type ApiMethod,
	type ApiWrap,
	getRuntime,
	type ModelBinding,
	modelBindingOf,
	type StreamWrapFn,
} from "./runtime.ts";

function hasAuthorizationHeader(headers: unknown): boolean {
	if (!headers) return false;
	if (headers instanceof Headers) return headers.has("authorization");
	if (isObj(headers)) return Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
	return false;
}

const KEEPER_PATH_RE = /\/v1\/provimux\/keeper\/messages\/?(?:[?#]|$)/;

function isGuardedKeeperCall(
	model: TransportModelLike,
	options: Record<string, unknown> | undefined,
	binding: ModelBinding,
): boolean {
	const callerFetch = typeof options?.fetch === "function" ? (options.fetch as typeof fetch) : undefined;
	if (callerFetch && binding.isKeeperFetch(callerFetch) === "guarded_messages") return true;
	const base = typeof model.baseUrl === "string" ? model.baseUrl.trim() : "";
	if (!base) return false;
	const keeperUrl = binding.keeperMessagesUrl();
	return KEEPER_PATH_RE.test(base) || (keeperUrl !== undefined && base.replace(/\/+$/, "") === keeperUrl);
}

function resolveActiveApiEntry(wrap: ApiWrap, binding: ModelBinding) {
	const direct = wrap.instances.get(binding.instanceId);
	if (direct) return direct;
	// After `/reload` in the same `(agentDir, instanceScope)`, Pi may still hold a copy of the prior model object.
	let matched: ApiWrap["instances"] extends Map<string, infer V> ? V | undefined : never;
	for (const candidate of wrap.instances.values()) {
		if (candidate.agentDir !== binding.agentDir) continue;
		if ((candidate.instanceScope ?? undefined) !== (binding.instanceScope ?? undefined)) continue;
		if (matched) return undefined;
		matched = candidate;
	}
	return matched;
}

function unwrapApi(wrap: ApiWrap): void {
	if (wrap.implementation.stream === wrap.wrappers.stream) wrap.implementation.stream = wrap.originals.stream;
	if (wrap.implementation.streamSimple === wrap.wrappers.streamSimple)
		wrap.implementation.streamSimple = wrap.originals.streamSimple;
}

function installApiWrap(api: string, implementation: ApiImplementation, instances: ApiWrap["instances"]): ApiWrap {
	const originals = { stream: implementation.stream, streamSimple: implementation.streamSimple };
	const make =
		(original: ApiImplementation[ApiMethod]): ApiImplementation[ApiMethod] =>
		(model, context, callOptions) => {
			const binding = modelBindingOf(model);
			if (!binding) return original(model, context, callOptions);
			const entry = resolveActiveApiEntry(currentWrap, binding);
			if (!entry) return original(model, context, callOptions);
			const effective = entry.binding ?? binding;
			if (isGuardedKeeperCall(model, callOptions, effective)) {
				const startupKey = effective.getConnection()?.apiKey;
				const pass =
					startupKey !== undefined &&
					callOptions?.apiKey === undefined &&
					!hasAuthorizationHeader(callOptions?.headers)
						? { ...(callOptions ?? {}), apiKey: startupKey }
						: callOptions;
				return original(model, context, pass);
			}
			return entry.wrap(original, effective)(model, context, callOptions);
		};
	const wrappers = { stream: make(originals.stream), streamSimple: make(originals.streamSimple) };
	const currentWrap: ApiWrap = { implementation, originals, wrappers, instances };
	implementation.stream = wrappers.stream;
	implementation.streamSimple = wrappers.streamSimple;
	getRuntime().apiWraps.set(api, currentWrap);
	return currentWrap;
}

/**
 * Re-wrap a native Pi API provider if `resetApiProviders()` replaced the underlying provider object
 * while instances are still registered. Does not re-wrap when only an external outer stream wrapper
 * sits on the same `implementation` object.
 */
export function ensureNativeApiWrap(api: string, getApiProvider: (api: string) => unknown): boolean {
	const runtime = getRuntime();
	const wrap = runtime.apiWraps.get(api);
	if (!wrap || wrap.instances.size === 0) return false;
	const implementation = getApiProvider(api) as ApiImplementation | undefined;
	if (!implementation || wrap.implementation === implementation) return false;
	const carried = new Map(wrap.instances);
	wrap.instances.clear();
	unwrapApi(wrap);
	installApiWrap(api, implementation, carried);
	return true;
}

/**
 * Wrap one of Pi's native API providers (`anthropic-messages`, `openai-responses`) in `runtime.apiWraps`,
 * dispatching strictly by `model[runtime.modelBindingKey]` and bypassing guarded Keeper sends BEFORE
 * constructing `AttemptTracker` or `createProtocol3Fetch`.
 */
export function registerNativeApiWrap(options: {
	api: string;
	getApiProvider: (api: string) => unknown;
	instanceId: string;
	agentDir: string;
	instanceScope?: string;
	binding?: ModelBinding;
	wrapStream: StreamWrapFn;
}): () => void {
	const runtime = getRuntime();
	const implementation = options.getApiProvider(options.api) as ApiImplementation | undefined;
	let wrap = runtime.apiWraps.get(options.api);
	let carriedInstances: ApiWrap["instances"] | undefined;
	if (
		implementation &&
		wrap &&
		(wrap.implementation !== implementation ||
			implementation.stream !== wrap.wrappers.stream ||
			implementation.streamSimple !== wrap.wrappers.streamSimple)
	) {
		carriedInstances = new Map(wrap.instances);
		wrap.instances.clear();
		unwrapApi(wrap);
		wrap = undefined;
		runtime.apiWraps.delete(options.api);
	}
	if (implementation && !wrap) {
		wrap = installApiWrap(options.api, implementation, carriedInstances ?? new Map());
	}
	wrap?.instances.set(options.instanceId, {
		agentDir: options.agentDir,
		instanceScope: options.instanceScope,
		binding: options.binding,
		wrap: options.wrapStream,
	});
	let released = false;
	return () => {
		if (released || !wrap) return;
		released = true;
		const active = runtime.apiWraps.get(options.api);
		active?.instances.delete(options.instanceId);
		if (active !== wrap) wrap.instances.delete(options.instanceId);
		if (active && active.instances.size === 0) {
			unwrapApi(active);
			runtime.apiWraps.delete(options.api);
		}
		if (active !== wrap && wrap.instances.size === 0) unwrapApi(wrap);
	};
}
