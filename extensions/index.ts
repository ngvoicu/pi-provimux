/**
 * Provimux dynamic model provider extension entry point for Pi `>=1.8.0`.
 * Exports `createProvimuxExtension({ agentDir, instanceScope })` alongside the default CLI export.
 */
import { randomUUID } from "node:crypto";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { registerAnsweredFooter } from "./answered-footer.ts";
import { ProactiveCompactionController } from "./auto-compact.ts";
import { ProvimuxBridgeHost } from "./bridge.ts";
import * as cmd from "./commands.ts";
import * as cfg from "./config.ts";
import { FastModeController, type FastPreference } from "./fast.ts";
import { FastFooterController } from "./fast-footer.ts";
import { GatewayState } from "./gateway.ts";
import * as oauth from "./oauth.ts";
import { registerPauseFooter } from "./pause-footer.ts";
import { registerTransientNetworkErrorRetry } from "./retry.ts";
import { registerRouteCommand } from "./route.ts";
import { resolveCanonicalAgentDir } from "./runtime.ts";
import { answeringAdds, registerAnswerSettlement } from "./settle.ts";
import * as start from "./start.ts";
import { settleSessionStartKey } from "./start-key.ts";
import { loadStart } from "./start-list.ts";
import { registerThinkingLevelGuard } from "./thinking-levels.ts";
import registerTpsStatus from "./tps.ts";
import { CacheLifetimes, registerWarmGuard } from "./warm-guard.ts";

export { PROVIMUX_CODEX_API } from "./codex-stream.ts";
export {
	REFRESH_COMMAND,
	RESTART_TO_USE,
	registerFastCommands,
	registerPauseCommands,
	registerPauseGuard,
	registerRefreshCommand,
	registerUnknownWindowGuard,
} from "./commands.ts";
export { baseUrlFor, resolveEndpoints } from "./config.ts";
export { toPiModel } from "./model-map.ts";
export { COMPAT_SOURCE_ID, resetCompatCoordinator } from "./runtime.ts";
export { START_LIST_WAIT_MS, START_READ_WAIT_MS } from "./start.ts";

export interface ProvimuxExtensionOptions {
	/** Explicit per-instance agent directory for same-process multi-folder SDK hosts. */
	readonly agentDir?: string;
	/** Optional opaque scope token when multiple instances share an `EventBus`. */
	readonly instanceScope?: string;
}

/** Create an isolated `pi-provimux` extension factory pinned to one canonical `(agentDir, instanceScope)`. */
export function createProvimuxExtension(options?: ProvimuxExtensionOptions): ExtensionFactory {
	return async function provimuxExtension(pi: ExtensionAPI): Promise<void> {
		const agentDir = resolveCanonicalAgentDir(options?.agentDir, (pi as { agentDir?: string }).agentDir, getAgentDir);
		const instanceScope = options?.instanceScope;
		const instanceId = `${cfg.PROVIDER_ID}-${randomUUID()}`;
		cfg.tightenSavedFiles(agentDir);
		const offline = cfg.isPiOffline();
		const startState = start.processStart(
			agentDir,
			(s) => {
				if (!cfg.hasLegacyProviderRename(agentDir)) return;
				start.logWarn(cfg.RENAME_NOTICE);
				s.renameNoticePending = true;
			},
			{ offline, ...(instanceScope !== undefined ? { instanceScope } : {}) },
		);
		const defaultBaseUrl = start.safeDefaultBaseUrl(oauth.resolveDefaultBaseUrl(agentDir, start.logWarn));
		const pauseMode = startState.pauseController;
		if (start.readSetting("TPS", true, () => cfg.resolveTpsDefault(agentDir))) registerTpsStatus(pi, pauseMode);
		pauseMode.setEnabled(start.readSetting("pause", false, () => cfg.resolvePauseDefault(agentDir)));
		registerPauseFooter(pi, pauseMode);
		cmd.registerPauseCommands({ pi, agentDir, pauseMode });
		cmd.registerPauseGuard({ pi, agentDir, pauseMode });

		const fastPref = start.readSetting<FastPreference>("Fast", false, () => cfg.resolveFastDefault(agentDir));
		if (!startState.record && !startState.starting) {
			startState.starting = loadStart(agentDir, startState, fastPref, offline);
		}

		const gateway = new GatewayState();
		let codexKeeperFetchSupported = false;
		const currentCatalog = () => startState.record?.catalog ?? startState.readingsClient.getCatalog();
		const lifetimes = new CacheLifetimes({
			rows: (id) => gateway.sources().accounts.get(id),
			catalog: currentCatalog,
		});
		const bridgeHost = new ProvimuxBridgeHost({
			pi,
			agentDir,
			instanceScope,
			gateway,
			readingsClient: startState.readingsClient,
			lifetimes,
			hasStartRecord: () => startState.record !== undefined,
			isSessionStartSettled: () => startState.requestKeySettled,
			getConnection: () => startState.record?.connection,
			getModelById: (id) => startState.record?.modelsById.get(id),
			codexKeeperFetchSupported: () => codexKeeperFetchSupported,
			onCatalogUpdated: (catalog) => {
				if (startState.record) startState.record.catalog = catalog;
			},
		});
		bridgeHost.register();

		const proactiveCompaction = new ProactiveCompactionController(agentDir, cfg.PROVIDER_ID);
		proactiveCompaction.register(pi);
		const fastMode = new FastModeController(fastPref);
		const fastFooter = new FastFooterController(
			cfg.PROVIDER_ID,
			fastMode,
			() => proactiveCompaction.getCompactionSettings(),
			pauseMode,
			instanceId,
		);
		cmd.registerFastCommands({
			pi,
			agentDir,
			providerId: cfg.PROVIDER_ID,
			fastMode,
			onStatusChange: (c) => fastFooter.refresh(c),
		});
		fastFooter.register(pi);

		const listReads = new start.ListReadCoordinator();
		const { codexTransport, modelBinding, subscribeDispatches } = oauth.createInstanceTransport({
			agentDir,
			instanceId,
			instanceScope,
			startState,
			gateway,
			getKeeperFetchMode: (fn) => bridgeHost.getKeeperFetchMode(fn),
			getKeeperFetchOutcome: (fn) => bridgeHost.getKeeperFetchOutcome(fn),
			onOutcome: (event) => bridgeHost.onTurnOutcome(event),
		});
		const { streamSimple, closeWebSockets, keeperFetchSupported } = await oauth.setupCodexTransport({
			pi,
			instanceId,
			agentDir,
			startState,
			fastMode,
			proactiveCompaction,
			codexTransport,
			onWarn: start.logWarn,
		});
		// No startup update needed: the capability also needs protocol 3, which the gateway gains only below, and that
		// change is announced on its own.
		codexKeeperFetchSupported = keeperFetchSupported;

		let listsCredentials = false;
		let disposed = false;
		let activeContext: ExtensionContext | undefined;
		let staleIds: string[] = [];
		let notifiedStale: string | undefined;
		let unbindReadings: (() => void) | undefined;
		let lastSettled = startState.requestKeySettled;
		let lastCatalog = currentCatalog();

		const readList = (connection: start.StartConnection, login = false) =>
			oauth.readAndSaveList({ agentDir, startState, listReads, fastMode, connection, login });
		const notifyReadings = (ctx: ExtensionContext, message: string) => {
			if (!ctx.hasUI) return start.logWarn(message);
			try {
				ctx.ui.notify(message, "warning");
			} catch {
				start.logWarn(message);
			}
		};
		const sayLate = (ctx: ExtensionContext) => {
			if (!startState.notice) return;
			try {
				ctx.ui.notify(startState.notice, "info");
				startState.notice = undefined;
			} catch {}
		};
		const onLate = (): void => {
			const sources = startState.record?.sources;
			const changed = Boolean(sources && sources !== gateway.sources());
			const catalogNow = currentCatalog();
			const settledChanged = startState.requestKeySettled !== lastSettled;
			const catalogChanged = catalogNow !== lastCatalog;
			lastSettled = startState.requestKeySettled;
			lastCatalog = catalogNow;
			if (changed && sources) gateway.set(sources);
			if (startState.record?.listsCredentials !== undefined) listsCredentials = startState.record.listsCredentials;
			if (!changed && (settledChanged || catalogChanged)) bridgeHost.notifyStartupUpdate();
			if (activeContext) sayLate(activeContext);
		};
		const loginLoad: oauth.ConnectionLoader = async (conn, opts) => {
			const read = await readList(conn, opts.login === true);
			if (!read) return undefined;
			const registered = !startState.record?.models?.length;
			if (registered) {
				const record = start.recordOf(read, conn);
				start.setStartRecord(startState, record);
				registerStart(record);
			}
			return {
				modelCount: read.loaded.models.length,
				modelsUrl: read.loaded.modelsUrl,
				effortGaps: read.loaded.effortGaps ?? [],
				formatGaps: read.loaded.formatGaps ?? [],
				registered,
			};
		};
		const providerBase = {
			defaultBaseUrl,
			agentDir,
			...(instanceScope !== undefined ? { instanceScope } : {}),
			streamSimple,
			load: loginLoad,
			modelBinding,
			onInfo: start.logInfo,
			onWarn: start.logWarn,
		};
		const registerStart = (record: start.StartRecord): void => {
			startState.listeners.add(onLate);
			gateway.set(record.sources);
			fastMode.setServiceTiers(record.models ?? []);
			listsCredentials = record.listsCredentials ?? false;
			staleIds = (record.models ?? []).filter((m) => m.stale).map((m) => m.id);
			if (record.models?.length) {
				oauth.registerProvider(pi, {
					...providerBase,
					baseUrlInput: record.connection?.baseUrlInput ?? defaultBaseUrl,
					apiKey: record.connection?.apiKey,
					models: record.models,
				});
			}
		};

		oauth.registerProvider(pi, {
			...providerBase,
			baseUrlInput: startState.record?.connection?.baseUrlInput ?? defaultBaseUrl,
		});
		registerTransientNetworkErrorRetry(pi, cfg.PROVIDER_ID);
		registerThinkingLevelGuard(pi, cfg.PROVIDER_ID, undefined, undefined, undefined, () =>
			start.waitForPendingStartRead(startState),
		);
		cmd.registerUnknownWindowGuard(pi, cfg.PROVIDER_ID);
		registerAnswerSettlement(pi, {
			providerId: cfg.PROVIDER_ID,
			catalog: currentCatalog,
			adds: (id, account) => answeringAdds(gateway.sources().accounts.get(id), account),
			onSettled: (id, unknown) => fastMode.setAnswerPriceUnknown(id, unknown),
		});
		registerWarmGuard(pi, {
			providerId: cfg.PROVIDER_ID,
			lifetimes,
			registered: (id) => startState.record?.modelsById.get(id),
			subscribeDispatches,
		});
		if (start.readSetting("answered", true, () => cfg.resolveAnsweredDefault(agentDir))) {
			registerAnsweredFooter(pi, cfg.PROVIDER_ID, () => listsCredentials || bridgeHost.namesAnswers());
		}
		await oauth.setupNativeApiWraps({ pi, instanceId, agentDir, instanceScope, modelBinding, onWarn: start.logWarn });

		pi.on("session_start", async (_event, ctx) => {
			if (ctx.hasUI && startState.renameNoticePending) {
				ctx.ui.notify(cfg.RENAME_NOTICE, "warning");
				startState.renameNoticePending = false;
			}
			await settleSessionStartKey(startState, ctx, offline);
			if (disposed) return;
			unbindReadings?.();
			unbindReadings = start.bindReadingsNotices(startState, (message) => notifyReadings(ctx, message));
			activeContext = ctx;
			const res = cmd.notifyStaleModelIfNeeded(ctx, agentDir, staleIds, notifiedStale);
			notifiedStale = res.notified;
			if (res.staleContext) activeContext = undefined;
			sayLate(ctx);
		});
		pi.on("session_shutdown", (event) => {
			disposed = true;
			unbindReadings?.();
			unbindReadings = undefined;
			activeContext = undefined;
			notifiedStale = undefined;
			listReads.stop();
			bridgeHost.dispose();
			startState.listeners.delete(onLate);
			if (event?.reason === "quit" && startState.listeners.size === 0) startState.pending?.abort();
		});
		cmd.registerRefreshCommand({
			pi,
			agentDir,
			onRefresh: async (conn) => {
				const read = await readList(conn);
				return read
					? {
							modelCount: read.loaded.models.length,
							modelsUrl: read.loaded.modelsUrl,
							effortGaps: read.loaded.effortGaps ?? [],
							formatGaps: read.loaded.formatGaps ?? [],
							changes: start.listChanges(startState.record?.models ?? [], read.loaded.models),
						}
					: undefined;
			},
		});
		registerRouteCommand({
			pi,
			providerId: cfg.PROVIDER_ID,
			providerName: cfg.PROVIDER_NAME,
			startConnection: () => startState.record?.connection,
			closeWebSocketSessions: (sid) => closeWebSockets?.(sid),
			priceNote: (id) => cmd.routePriceNote(fastMode, id),
		});
		registerStart(startState.record ?? (await startState.starting!));
	};
}

export default createProvimuxExtension();
