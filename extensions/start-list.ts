/** Deliver the initial model list and arbitrate a late response against the same startup record. */
import { RESTART_TO_USE } from "./commands.ts";
import {
	CONFIG_FILE_NAME,
	describeMissingConnection,
	PROVIDER_ID,
	PROVIDER_NAME,
	resolveClaudeMessagesDefault,
	resolveConnectionStatus,
} from "./config.ts";
import type { FastPreference } from "./fast.ts";
import { emptyGatewaySources, type GatewaySources, hasCliApiKeyFlag, type ListedAccount } from "./gateway.ts";
import { isUnauthorizedModelsError, type PiProviderModel } from "./model-map.ts";
import { OfflineNoCacheError, resolveSavedModels } from "./models-cache.ts";
import {
	type CatalogRead,
	notifyStartListeners,
	type ProcessStart,
	readCatalog,
	recordOf,
	START_LIST_WAIT_MS,
	type StartRecord,
	setStartRecord,
} from "./start.ts";
import { changeLines, listChanges, logInfo, logWarn, sameRoute, sayLoaded } from "./start-diff.ts";

/**
 * The late read's sources for a window registered from the saved list. A saved list without routes takes the read
 * whole. Otherwise a model takes the read's accounts and owner only where the read reaches the same accounts on the
 * same format as its saved route (`sameRoute`); a model the read changed or dropped keeps none until the next start.
 */
function lateSourcesFor(models: readonly PiProviderModel[], late: CatalogRead, src: GatewaySources): GatewaySources {
	if (!models.some((model) => (model.route?.length ?? 0) > 0)) return src;
	const read = new Map(late.loaded.models.map((model) => [model.id, model]));
	const owners = new Map<string, string>();
	const accounts = new Map<string, readonly ListedAccount[]>();
	for (const saved of models) {
		const now = read.get(saved.id);
		const listed = src.accounts.get(saved.id);
		if (!now || !listed || !sameRoute(saved, now)) continue;
		accounts.set(saved.id, listed);
		const owner = src.owners.get(saved.id);
		if (owner !== undefined) owners.set(saved.id, owner);
	}
	return { ...src, owners, accounts };
}

function finishLateRead(state: ProcessStart, record: StartRecord, late: CatalogRead): void {
	const models = record.models ?? [];
	const keyRebound = record.initialApiKey !== undefined && record.connection?.apiKey !== record.initialApiKey;
	const src = late.sources;
	if (!keyRebound && src && (src.read || src.status === 406)) {
		const adopted = lateSourcesFor(models, late, src);
		if (record.protocol && !record.protocol.supported && record.protocol.reason === "rebind_pending") {
			record.startupSources = adopted;
		} else {
			record.sources = adopted;
			record.protocol = adopted.protocol;
			if (adopted.accounts.size > 0) record.listsCredentials = true;
		}
	}
	if (record.catalog.snapshot === null && late.catalog.snapshot !== null) record.catalog = late.catalog;
	const lines = changeLines(listChanges(models, late.loaded.models));
	if (lines.length > 0) {
		state.notice = `The ${PROVIDER_NAME} server's model list came after the start, so this window uses the list saved before. The list read is saved for the next start; against the models in use here:\n${lines.join("\n")}\n${RESTART_TO_USE}`;
	}
	notifyStartListeners(state);
}

export async function loadStart(
	agentDir: string,
	state: ProcessStart,
	fastMode: FastPreference,
	offline: boolean,
): Promise<StartRecord> {
	const readingsClient = state.readingsClient;
	const initialCatalog = readingsClient.getCatalog();
	let record: StartRecord = {
		modelsById: new Map(),
		catalog: initialCatalog,
		readingsClient,
		protocol: { supported: false, reason: offline ? "offline_no_protocol_3" : "not_configured" },
	};
	const holdForRebind = hasCliApiKeyFlag();
	try {
		const status = resolveConnectionStatus(agentDir);
		if (!status.connection) {
			if (status.invalidAddress || status.keyHeldFor || status.unboundKey) {
				logWarn(describeMissingConnection(status));
			} else {
				logInfo(
					`not configured yet. Use /login ${PROVIDER_NAME} or /login ${PROVIDER_ID}. ` +
						`Menu path: /login → Sign in with an account → ${PROVIDER_NAME}. ` +
						`Or set ${CONFIG_FILE_NAME} / PROVIMUX_API_KEY.`,
				);
			}
			return record;
		}
		const connection = status.connection;
		record.sources = emptyGatewaySources(offline ? "offline_no_protocol_3" : "unreachable");
		record.protocol = record.sources.protocol;
		const claudeMessages = resolveClaudeMessagesDefault(agentDir);
		const saved = resolveSavedModels(agentDir, connection.baseUrlInput, connection.apiKey, {
			fastMode,
			claudeMessages,
			anyMode: offline,
			catalog: initialCatalog,
		});
		const keep = (read: CatalogRead) => {
			sayLoaded(read.loaded);
			return recordOf(read, connection, { holdForRebind, offline });
		};
		if (offline) {
			if (!saved) throw new OfflineNoCacheError(connection.baseUrlInput);
			record = keep({ loaded: saved, catalog: initialCatalog, readingsClient });
			return record;
		}
		const controller = new AbortController();
		const begunAt = state.saves;
		const shouldCommit = () => state.saves === begunAt && !controller.signal.aborted;
		const fresh = readCatalog(agentDir, connection, state, {
			fastMode,
			claudeMessages,
			signal: controller.signal,
			shouldCommit,
		});
		if (!saved) {
			record = keep(await fresh);
			return record;
		}
		// A failed read uses the saved list permanently. Only a timeout leaves work to finish.
		let timer: NodeJS.Timeout | undefined;
		const outcome = await Promise.race([
			fresh.catch(() => null),
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), START_LIST_WAIT_MS);
			}),
		]);
		clearTimeout(timer);
		record = keep(outcome ?? { loaded: saved, catalog: initialCatalog, readingsClient });
		if (outcome === undefined) {
			const fallback = record;
			state.pending = {
				abort: () => controller.abort(),
				promise: fresh.then(
					(late) => {
						if (!shouldCommit() || state.record !== fallback) return false;
						finishLateRead(state, fallback, late);
						return true;
					},
					() => false,
				),
			};
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof OfflineNoCacheError) {
			logWarn(
				`${message}: no ${PROVIDER_NAME} models are registered, and nothing was sent. Start Pi without --offline, or type /provimux-refresh to save the server's list, then restart Pi.`,
			);
		} else if (isUnauthorizedModelsError(error)) {
			logWarn(`models request unauthorized (${message}). Use /login ${PROVIDER_NAME} to reconfigure.`);
		} else {
			logWarn(
				`failed to load models (${message}). When the server answers, restart Pi; or use /login ${PROVIDER_NAME}, or check ${CONFIG_FILE_NAME} / PROVIMUX_* env vars.`,
			);
		}
	} finally {
		setStartRecord(state, record);
	}
	return record;
}
