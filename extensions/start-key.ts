/** Resolve Pi's runtime key once per start, keeping account projections hidden until the key settles. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PROVIDER_ID, resolveEndpoints } from "./config.ts";
import {
	emptyGatewaySources,
	fetchGatewaySources,
	type GatewaySources,
	namedEntriesOf,
	providersOfRefs,
	rebindPendingSources,
} from "./gateway.ts";
import {
	notifyStartListeners,
	type ProcessStart,
	START_LIST_WAIT_MS,
	type StartConnection,
	type StartRecord,
	setReadingsMirror,
} from "./start.ts";

async function runtimeApiKey(ctx: ExtensionContext): Promise<string | undefined> {
	const registry = ctx.modelRegistry;
	if (registry.getProviderAuthStatus(PROVIDER_ID).source !== "runtime") return;
	const model =
		ctx.model?.provider === PROVIDER_ID
			? ctx.model
			: registry.getAll?.().find((candidate) => candidate.provider === PROVIDER_ID);
	if (!model) return;
	const auth = await registry.getApiKeyAndHeaders(model);
	return auth.ok ? auth.apiKey : undefined;
}

function applySources(record: StartRecord, sources: GatewaySources): void {
	record.startupSources = undefined;
	record.sources = sources;
	record.protocol = sources.protocol;
	record.listsCredentials = sources.accounts.size > 0;
}

function releaseHeldStartup(record: StartRecord, offline: boolean): void {
	if (record.protocol?.supported !== false || record.protocol.reason !== "rebind_pending") return;
	applySources(
		record,
		record.startupSources ?? emptyGatewaySources(offline ? "offline_no_protocol_3" : "unreachable"),
	);
}

async function rebind(
	state: ProcessStart,
	record: StartRecord,
	connection: StartConnection,
	apiKey: string,
	offline: boolean,
): Promise<void> {
	connection.apiKey = apiKey;
	const owners = record.sources?.owners ?? record.startupSources?.owners;
	applySources(record, rebindPendingSources(owners));
	notifyStartListeners(state);
	if (offline) {
		applySources(record, emptyGatewaySources("offline_key_changed", { owners }));
		return;
	}
	const sources = await fetchGatewaySources(
		resolveEndpoints(connection.baseUrlInput).plainModelsUrl,
		apiKey,
		START_LIST_WAIT_MS,
	);
	setReadingsMirror(state, connection.baseUrlInput, apiKey, sources);
	if (sources.protocol.supported) {
		const refs = [...new Set([...sources.accounts.values()].flatMap(namedEntriesOf))];
		if (refs.length > 0) {
			try {
				await record.readingsClient.ensureProviders(providersOfRefs(refs));
			} catch {}
		}
		record.catalog = record.readingsClient.getCatalog();
	}
	applySources(record, sources);
}

/** Concurrent sessions share the pending check, including sessions with no registry of their own. */
export async function settleSessionStartKey(
	state: ProcessStart,
	ctx: ExtensionContext,
	offline: boolean,
): Promise<void> {
	if (state.requestKeyReady) return state.requestKeyReady;
	const record = state.record;
	const connection = record?.connection;
	if (!record || !connection || !ctx.modelRegistry?.getProviderAuthStatus) {
		if (record) releaseHeldStartup(record, offline);
		if (!state.requestKeySettled) {
			state.requestKeySettled = true;
			notifyStartListeners(state);
		}
		return;
	}
	// A session without a registry may have released the startup key before this lookup.
	const wasSettled = state.requestKeySettled;
	state.requestKeySettled = false;
	state.requestKeyReady = runtimeApiKey(ctx).then(async (key) => {
		if (key && key !== (record.initialApiKey ?? connection.apiKey)) {
			await rebind(state, record, connection, key, offline);
		} else {
			releaseHeldStartup(record, offline);
		}
		state.requestKeySettled = true;
		notifyStartListeners(state);
	});
	if (wasSettled) notifyStartListeners(state);
	return state.requestKeyReady;
}
