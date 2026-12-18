/** Instance-scoped protocol-3 transports: the Codex stream, the compat entry, and the wraps around Pi's native HTTP APIs. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { KeeperAttemptOutcome, SentAttemptHandle, TurnOutcomeEvent } from "./attempt-tracker.ts";
import type { ProactiveCompactionController } from "./auto-compact.ts";
import {
	loadProvimuxCodexStreams,
	PROVIMUX_CODEX_API,
	type ProvimuxCodexStreamSimple,
	wrapStreamForServiceTier,
} from "./codex-stream.ts";
import { ANTHROPIC_MESSAGES_API, keeperUrlFor, OPENAI_RESPONSES_API, PROVIDER_ID, resolveEndpoints } from "./config.ts";
import type { FastModeController } from "./fast.ts";
import type { GatewayState } from "./gateway.ts";
import { ensureNativeApiWrap, registerNativeApiWrap } from "./native-api-wrap.ts";
import { type KeeperFetchMode, type StreamTransportConfig, wrapStreamWithProtocol3 } from "./protocol3-transport.ts";
import { type ModelBinding, registerCompatEntry } from "./runtime.ts";
import { type ProcessStart, withStartConnection } from "./start.ts";

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Build instance-scoped protocol-3 transports, dispatch subscription, and `ModelBinding`. */
export function createInstanceTransport(options: {
	agentDir: string;
	instanceId: string;
	instanceScope?: string;
	startState: ProcessStart;
	gateway: GatewayState;
	getKeeperFetchMode: (fetchFn: typeof fetch) => KeeperFetchMode | undefined;
	getKeeperFetchOutcome?: (fetchFn: typeof fetch) => ((event: KeeperAttemptOutcome) => void) | undefined;
	onOutcome: (event: TurnOutcomeEvent) => void;
}) {
	const dispatches = new Set<(handle: SentAttemptHandle) => void>();
	const subscribeDispatches = (listener: (handle: SentAttemptHandle) => void) => {
		dispatches.add(listener);
		return () => dispatches.delete(listener);
	};
	const transportConfig = (isCodex: boolean): StreamTransportConfig => ({
		providerId: PROVIDER_ID,
		isProtocol3: () => options.gateway.isProtocol3(),
		getApiKey: () => options.startState.record?.connection?.apiKey,
		getKeeperFetchMode: options.getKeeperFetchMode,
		...(options.getKeeperFetchOutcome ? { getKeeperFetchOutcome: options.getKeeperFetchOutcome } : {}),
		isCodex,
		onDispatch: (handle) => {
			for (const listener of dispatches) {
				try {
					listener(handle);
				} catch {}
			}
		},
		onOutcome: options.onOutcome,
	});
	const modelBinding: ModelBinding = {
		agentDir: options.agentDir,
		instanceId: options.instanceId,
		instanceScope: options.instanceScope,
		providerId: PROVIDER_ID,
		getConnection: () => options.startState.record?.connection,
		protocol3Enabled: () => options.gateway.isProtocol3(),
		isKeeperFetch: options.getKeeperFetchMode,
		keeperMessagesUrl: () => {
			const baseUrlInput = options.startState.record?.connection?.baseUrlInput;
			if (!baseUrlInput) return undefined;
			try {
				return keeperUrlFor(resolveEndpoints(baseUrlInput), "messages");
			} catch {
				return undefined;
			}
		},
		transport: transportConfig(false),
	};
	return { codexTransport: transportConfig(true), modelBinding, subscribeDispatches };
}

/** Load patched Codex streams, register compat dispatch on `runtime.compat`, and wrap Pi's native HTTP APIs. */
export async function setupCodexTransport(options: {
	pi: ExtensionAPI;
	instanceId: string;
	agentDir: string;
	startState: ProcessStart;
	fastMode: FastModeController;
	proactiveCompaction: ProactiveCompactionController;
	codexTransport: StreamTransportConfig;
	onWarn: (message: string) => void;
}): Promise<{
	streamSimple: ProvimuxCodexStreamSimple;
	closeWebSockets?: (sessionId?: string) => void;
	keeperFetchSupported: boolean;
}> {
	const { pi, instanceId, agentDir, startState, fastMode, proactiveCompaction, codexTransport, onWarn } = options;
	let loadError: string | undefined;
	const fallback: ProvimuxCodexStreamSimple = () => {
		const cause = loadError ? `: ${loadError}` : "";
		throw new Error(
			`Codex protocol stream is unavailable for provider: ${PROVIDER_ID} (api: ${PROVIMUX_CODEX_API})${cause}`,
		);
	};
	try {
		const streams = await loadProvimuxCodexStreams([PROVIDER_ID], {
			instanceId,
			agentDir,
			resolveServiceTier: (model) =>
				model.provider === PROVIDER_ID ? fastMode.getServiceTierFor(model.id) : undefined,
		});
		proactiveCompaction.setCloseWebSocketSessions(streams.closeOpenAICodexWebSocketSessions);
		const wrapped = wrapStreamWithProtocol3(
			proactiveCompaction.wrapStreamSimple(streams.streamSimple),
			codexTransport,
		);
		const streamSimple: ProvimuxCodexStreamSimple = (model, context, callOptions) => {
			const pinned = withStartConnection(model, callOptions, startState.record?.connection);
			return wrapped(pinned.model, context, pinned.options);
		};
		pi.on("session_shutdown", () => {
			try {
				streams.closeOpenAICodexWebSocketSessions();
			} catch (error) {
				onWarn(`failed to close Codex WebSocket sessions on shutdown: ${errorMessage(error)}`);
			}
		});
		try {
			const { registerApiProvider, unregisterApiProviders } = await import("@earendil-works/pi-ai/compat");
			const compatTransport: StreamTransportConfig = { ...codexTransport, getApiKey: undefined };
			pi.on(
				"session_shutdown",
				registerCompatEntry({
					entry: {
						instanceId,
						agentDir,
						providerId: PROVIDER_ID,
						rawStream: wrapStreamWithProtocol3(streams.rawStream, compatTransport),
						rawStreamSimple: wrapStreamWithProtocol3(streams.rawStreamSimple, compatTransport),
					},
					wrapServiceTier: (streamFn) =>
						wrapStreamForServiceTier(streamFn, (_model, callOptions) => {
							const explicit = callOptions as { serviceTier?: string; fast?: boolean } | undefined;
							if (explicit?.serviceTier === "ultrafast" || explicit?.serviceTier === "priority")
								return explicit.serviceTier;
							return explicit?.fast === true ? "priority" : undefined;
						}),
					registerApiProvider,
					unregisterApiProviders,
				}),
			);
		} catch (error) {
			onWarn(`failed to register compat API provider: ${errorMessage(error)}`);
		}
		return {
			streamSimple,
			closeWebSockets: streams.closeOpenAICodexWebSocketSessions,
			keeperFetchSupported: streams.keeperFetchSupported,
		};
	} catch (error) {
		loadError = errorMessage(error);
		onWarn(`failed to load patched codex protocol: ${loadError}`);
		return { streamSimple: fallback, keeperFetchSupported: false };
	}
}

/** Wrap Pi's native Claude Messages and OpenAI Responses providers with protocol 3, and re-wrap them whenever Pi may have replaced them. */
export async function setupNativeApiWraps(options: {
	pi: ExtensionAPI;
	instanceId: string;
	agentDir: string;
	instanceScope?: string;
	modelBinding: ModelBinding;
	onWarn: (message: string) => void;
}): Promise<void> {
	try {
		const { getApiProvider } = await import("@earendil-works/pi-ai/compat");
		const apis = [ANTHROPIC_MESSAGES_API, OPENAI_RESPONSES_API] as const;
		let disposed = false;
		const rewrap = () => {
			if (disposed) return;
			for (const api of apis) ensureNativeApiWrap(api, getApiProvider);
		};
		const releases = apis.map((api) =>
			registerNativeApiWrap({
				api,
				getApiProvider,
				instanceId: options.instanceId,
				agentDir: options.agentDir,
				instanceScope: options.instanceScope,
				binding: options.modelBinding,
				wrapStream: (nativeStream, binding) => wrapStreamWithProtocol3(nativeStream, binding.transport),
			}),
		);
		options.pi.on("turn_start", rewrap);
		options.pi.on("session_before_compact", () => {
			rewrap();
			return undefined;
		});
		options.pi.on("cache_warming_decision", () => {
			rewrap();
			return undefined;
		});
		options.pi.on("session_shutdown", () => {
			disposed = true;
			for (const release of releases) release();
		});
	} catch (error) {
		options.onWarn(`what answered Claude Messages and OpenAI Responses requests is not told: ${errorMessage(error)}`);
	}
}
