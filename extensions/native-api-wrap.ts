/**
 * Wrap Pi's native API providers (`anthropic-messages`, `openai-responses`) once per process and dispatch each
 * call to the instance that registered the model, letting guarded Keeper Messages sends through unwrapped.
 */
import type { TransportModelLike } from "./attempt-tracker.ts";
import { isGuardedKeeperModel } from "./protocol3-transport.ts";
import { isObj } from "./readings/validate.ts";
import {
	type ApiImplementation,
	type ApiMethod,
	type ApiWrap,
	type ApiWrapInstance,
	getRuntime,
	type ModelBinding,
	modelBindingOf,
	type StreamWrapper,
} from "./runtime.ts";

function hasAuthorizationHeader(headers: unknown): boolean {
	if (!headers) return false;
	if (headers instanceof Headers) return headers.has("authorization");
	if (isObj(headers)) return Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
	return false;
}

/** A guarded Messages send, which Keeper carries itself. A guarded Responses send is tracked, so it is not one. */
function isGuardedKeeperCall(
	model: TransportModelLike,
	callOptions: Record<string, unknown> | undefined,
	binding: ModelBinding,
): boolean {
	const callerFetch = typeof callOptions?.fetch === "function" ? (callOptions.fetch as typeof fetch) : undefined;
	if (callerFetch && binding.isKeeperFetch(callerFetch) === "guarded_messages") return true;
	const baseUrl = typeof model.baseUrl === "string" ? model.baseUrl.trim() : "";
	if (!baseUrl) return false;
	if (isGuardedKeeperModel(model)) return true;
	const keeperUrl = binding.keeperMessagesUrl();
	return keeperUrl !== undefined && baseUrl.replace(/\/+$/, "") === keeperUrl;
}

function resolveActiveApiEntry(wrap: ApiWrap, binding: ModelBinding): ApiWrapInstance | undefined {
	const registered = wrap.instances.get(binding.instanceId);
	if (registered) return registered;
	// After `/reload` in the same `(agentDir, instanceScope)`, Pi may still hold a copy of the prior model object.
	let sameScope: ApiWrapInstance | undefined;
	for (const candidate of wrap.instances.values()) {
		if (candidate.agentDir !== binding.agentDir) continue;
		if ((candidate.instanceScope ?? undefined) !== (binding.instanceScope ?? undefined)) continue;
		if (sameScope) return undefined;
		sameScope = candidate;
	}
	return sameScope;
}

function unwrapApi(wrap: ApiWrap): void {
	const { implementation, originals, wrappers } = wrap;
	if (implementation.stream === wrappers.stream) implementation.stream = originals.stream;
	if (implementation.streamSimple === wrappers.streamSimple) implementation.streamSimple = originals.streamSimple;
}

/** Whether `wrap` still sits on `implementation` with its own wrappers installed. */
function wrapIsCurrent(wrap: ApiWrap, implementation: ApiImplementation): boolean {
	return (
		wrap.implementation === implementation &&
		implementation.stream === wrap.wrappers.stream &&
		implementation.streamSimple === wrap.wrappers.streamSimple
	);
}

function installApiWrap(
	api: string,
	implementation: ApiImplementation,
	instances: Map<string, ApiWrapInstance>,
): ApiWrap {
	const originals = { stream: implementation.stream, streamSimple: implementation.streamSimple };
	const wrapMethod =
		(original: ApiImplementation[ApiMethod]): ApiImplementation[ApiMethod] =>
		(model, context, callOptions) => {
			const modelBinding = modelBindingOf(model);
			if (!modelBinding) return original(model, context, callOptions);
			const entry = resolveActiveApiEntry(wrap, modelBinding);
			if (!entry) return original(model, context, callOptions);
			const binding = entry.binding ?? modelBinding;
			if (isGuardedKeeperCall(model, callOptions, binding)) {
				const startupKey = binding.getConnection()?.apiKey;
				const needsStartupKey =
					startupKey !== undefined &&
					callOptions?.apiKey === undefined &&
					!hasAuthorizationHeader(callOptions?.headers);
				const forwardedOptions = needsStartupKey ? { ...(callOptions ?? {}), apiKey: startupKey } : callOptions;
				return original(model, context, forwardedOptions);
			}
			return entry.wrap(original, binding)(model, context, callOptions);
		};
	const wrappers = { stream: wrapMethod(originals.stream), streamSimple: wrapMethod(originals.streamSimple) };
	const wrap: ApiWrap = { implementation, originals, wrappers, instances };
	implementation.stream = wrappers.stream;
	implementation.streamSimple = wrappers.streamSimple;
	getRuntime().apiWraps.set(api, wrap);
	return wrap;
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
	const carriedInstances = new Map(wrap.instances);
	wrap.instances.clear();
	unwrapApi(wrap);
	installApiWrap(api, implementation, carriedInstances);
	return true;
}

/**
 * Wrap one of Pi's native API providers (`anthropic-messages`, `openai-responses`) in `runtime.apiWraps`,
 * dispatching strictly by `model[runtime.modelBindingKey]` and bypassing guarded Keeper Messages sends BEFORE
 * constructing `AttemptTracker` or `createProtocol3Fetch`.
 */
export function registerNativeApiWrap(options: {
	api: string;
	getApiProvider: (api: string) => unknown;
	instanceId: string;
	agentDir: string;
	instanceScope?: string;
	binding?: ModelBinding;
	wrapStream: StreamWrapper;
}): () => void {
	const runtime = getRuntime();
	const implementation = options.getApiProvider(options.api) as ApiImplementation | undefined;
	let wrap = runtime.apiWraps.get(options.api);
	let carriedInstances: Map<string, ApiWrapInstance> | undefined;
	if (implementation && wrap && !wrapIsCurrent(wrap, implementation)) {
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
