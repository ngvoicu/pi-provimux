/** Pi adapter format selection (Claude Messages / OpenAI Responses), Pi's built-in format catalogs, Codex `/v1/models`. */
import { MODELS_REQUEST_TIMEOUT_MS, OPENAI_RESPONSES_API } from "./config.ts";
import { accountEntries, type GatewayAccount } from "./gateway.ts";
import { splitRef } from "./readings/index.ts";

export {
	applyFastModeCost,
	claudeBlockForRequest,
	type PiProviderCost,
	type PiProviderCostTier,
	piCostOf,
	piPrice,
	pricesAt,
	requestLifetime,
	resolveBillingRegion,
	serviceTierOf,
	tierPricePublished,
} from "./model-prices.ts";

export type ThinkingLevelMap = Partial<
	Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra", string | null>
>;

export interface PiProviderModelCompat {
	supportsMidConvoEffort?: boolean;
	[key: string]: unknown;
}

export interface CodexReasoningLevel {
	effort?: string;
	description?: string;
}

export interface CodexServiceTier {
	id?: string;
	name?: string;
	description?: string;
}

export interface CodexClientModel {
	slug?: string;
	id?: string;
	display_name?: string;
	name?: string;
	description?: string;
	context_window?: number;
	max_context_window?: number;
	max_tokens?: number;
	max_output_tokens?: number;
	max_completion_tokens?: number;
	input_modalities?: string[];
	supported_reasoning_levels?: CodexReasoningLevel[] | string[];
	supports_reasoning_effort_updates?: boolean;
	supports_decisions?: boolean;
	default_service_tier?: string | null;
	service_tiers?: Array<CodexServiceTier | string>;
	additional_speed_tiers?: string[];
	visibility?: string;
}

export interface CodexClientModelsResponse {
	models?: CodexClientModel[];
	data?: CodexClientModel[];
}

export interface ClaudeFormatEntry {
	api?: string;
	compat?: PiProviderModelCompat;
	thinkingLevelMap?: ThinkingLevelMap;
}

export interface ClaudeFormatCatalog {
	exact: Map<string, ClaudeFormatEntry>;
}

interface BuiltinFormatModel {
	id?: string;
	api?: string;
	compat?: Record<string, unknown>;
	thinkingLevelMap?: ThinkingLevelMap;
}

/** HTTP error from /v1/models (used to detect 401). */
export class ModelsHttpError extends Error {
	readonly status: number;
	readonly statusText: string;
	constructor(status: number, statusText: string, body: string) {
		super(`models request failed: ${status} ${statusText}${body ? ` body=${body.slice(0, 200)}` : ""}`);
		this.name = "ModelsHttpError";
		this.status = status;
		this.statusText = statusText;
	}
}

/** HTTP 200 from /v1/models without a model list: a wrong endpoint. */
export class NotAModelListError extends Error {
	constructor(url: string, detail: string) {
		super(
			`${url} answered, but not with a model list (${detail}): is this the address of a Provimux or CLIProxyAPI server?`,
		);
		this.name = "NotAModelListError";
	}
}

export const isUnauthorizedModelsError = (error: unknown): boolean =>
	error instanceof ModelsHttpError && error.status === 401;

/** Enable `x-session-affinity` headers on Claude-format models when registered. */
export function withSessionAffinity<T extends { compat?: PiProviderModelCompat }>(model: T): T {
	return { ...model, compat: { ...model.compat, sendSessionAffinityHeaders: true } };
}

function isModelRow(row: unknown): row is CodexClientModel {
	if (!row || typeof row !== "object" || Array.isArray(row)) return false;
	const { id, slug } = row as { id?: unknown; slug?: unknown };
	return [id, slug].some((value) => typeof value === "string" && value.trim() !== "");
}

/** The rows of a `/v1/models` answer: the answer itself when it is a list, else its `models` list, else its `data`. */
function modelRowsOf(payload: unknown): unknown {
	if (Array.isArray(payload)) return payload;
	const listObject = (payload && typeof payload === "object" ? payload : {}) as CodexClientModelsResponse;
	if (Array.isArray(listObject.models)) return listObject.models;
	return listObject.data;
}

export async function fetchCodexModels(
	modelsUrl: string,
	apiKey: string,
	timeoutMs = MODELS_REQUEST_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<CodexClientModel[]> {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	const response = await fetch(modelsUrl, {
		headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
		signal: requestSignal,
	});
	if (response.status !== 200) {
		throw new ModelsHttpError(response.status, response.statusText, await response.text().catch(() => ""));
	}
	const text = await response.text();
	let payload: unknown;
	try {
		payload = JSON.parse(text);
	} catch {
		throw new NotAModelListError(modelsUrl, text.trim() ? "not JSON" : "an empty body");
	}
	const rows = modelRowsOf(payload);
	if (!Array.isArray(rows)) throw new NotAModelListError(modelsUrl, "JSON without a models or data list");
	if (!rows.every(isModelRow)) throw new NotAModelListError(modelsUrl, "a row without a model id");
	return rows;
}

function withoutPrices(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutPrices);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => key !== "cost")
			.map(([key, inner]) => [key, withoutPrices(inner)]),
	);
}

export function buildClaudeFormatCatalog(models: ReadonlyArray<BuiltinFormatModel>, api?: string): ClaudeFormatCatalog {
	const catalog: ClaudeFormatCatalog = { exact: new Map() };
	for (const model of models) {
		const id = model.id?.trim();
		if (!id || catalog.exact.has(id)) continue;
		catalog.exact.set(id, {
			...(api ? { api } : {}),
			...(model.compat ? { compat: withoutPrices(model.compat) as PiProviderModelCompat } : {}),
			...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}),
		});
	}
	return catalog;
}

export const findClaudeFormatEntry = (modelId: string, catalog: ClaudeFormatCatalog): ClaudeFormatEntry | undefined =>
	catalog.exact.get(modelId.trim());

async function loadBuiltinFormatCatalog(
	provider: string,
	api?: string,
	filter?: (model: BuiltinFormatModel) => boolean,
): Promise<ClaudeFormatCatalog> {
	try {
		const builtins = (await import("@earendil-works/pi-ai/providers/all")) as {
			getBuiltinModels: (providerId: string) => BuiltinFormatModel[];
		};
		const models = builtins.getBuiltinModels(provider) ?? [];
		return buildClaudeFormatCatalog(filter ? models.filter(filter) : models, api);
	} catch {
		return buildClaudeFormatCatalog([], api);
	}
}

export const loadBuiltinClaudeFormatCatalog = (): Promise<ClaudeFormatCatalog> => loadBuiltinFormatCatalog("anthropic");

export const loadBuiltinOpenAIFormatCatalog = (): Promise<ClaudeFormatCatalog> =>
	loadBuiltinFormatCatalog("openai", OPENAI_RESPONSES_API, (model) => model.api === OPENAI_RESPONSES_API);

const CLAUDE_FORMAT_PROVIDERS: ReadonlySet<string> = new Set(["claude-subscription", "anthropic"]);
const OPENAI_FORMAT_PROVIDERS: ReadonlySet<string> = new Set(["openai"]);

/** Unique upstream model id across `accounts` when every account names only refs in `allowedProviders`. */
export function uniqueExpectedModel(
	accounts: readonly GatewayAccount[] | undefined,
	allowedProviders: ReadonlySet<string>,
): string | undefined {
	if (!accounts || accounts.length === 0) return undefined;
	let expected: string | undefined;
	for (const account of accounts) {
		const refs = accountEntries(account);
		if (refs.length === 0) return undefined;
		for (const ref of refs) {
			const parsed = splitRef(ref);
			const model = parsed?.model.trim();
			if (!parsed || !model || !allowedProviders.has(parsed.provider)) return undefined;
			if (expected === undefined) expected = model;
			if (expected !== model) return undefined;
		}
	}
	return expected;
}

function servedByClaudeOnly(accounts: readonly GatewayAccount[] | undefined): boolean {
	if (!accounts || accounts.length === 0) return false;
	return accounts.every((account) => account.provider.toLowerCase() === "claude");
}

export function servedByOpenAIKeysOnly(accounts: readonly GatewayAccount[] | undefined): boolean {
	if (!accounts || accounts.length === 0) return false;
	return accounts.every((account) => account.provider === "codex" && account.kind === "apikey");
}

/** A key sent to OpenAI's own API host (`api.openai.com` or a regional `*.api.openai.com`), or to a host not stated. */
function onOpenAIHost(account: GatewayAccount): boolean {
	const host = account.host?.trim().toLowerCase();
	return host === undefined || host === "api.openai.com" || host.endsWith(".api.openai.com");
}

/**
 * The OpenAI Responses format of a model every account of which is an OpenAI API key, else undefined. Where any
 * account names the entry it answers as, the gateway's rows decide alone: they must name one `openai` model behind
 * every account, listed in Pi's OpenAI catalog or not, and Pi's switches (`compat`, `thinkingLevelMap`) are that
 * model's where the catalog has it. Where no account names one, the keys must be on OpenAI's own host and Pi's catalog
 * must list the exact id. A vendor-prefixed id is never this format.
 */
export function openaiFormatFor(
	modelId: string,
	accounts: readonly GatewayAccount[] | undefined,
	catalog: ClaudeFormatCatalog,
): ClaudeFormatEntry | undefined {
	const trimmed = modelId.trim();
	if (!accounts || !servedByOpenAIKeysOnly(accounts) || trimmed.includes("/")) return undefined;
	if (accounts.some((account) => accountEntries(account).length > 0)) {
		const upstream = uniqueExpectedModel(accounts, OPENAI_FORMAT_PROVIDERS);
		return upstream ? { ...findClaudeFormatEntry(upstream, catalog), api: OPENAI_RESPONSES_API } : undefined;
	}
	const exact = accounts.every(onOpenAIHost) ? findClaudeFormatEntry(trimmed, catalog) : undefined;
	return exact ? { ...exact, api: OPENAI_RESPONSES_API } : undefined;
}

/**
 * The Claude Messages format of a Claude model Pi's Anthropic catalog has, by its exact id or the one upstream model
 * the gateway names; else undefined. Unlike OpenAI's, this format needs Pi's entry: only the catalog says whether a
 * model thinks adaptively (`forceAdaptiveThinking`), and no gateway or providers.dev field does. Without it Pi sends
 * budget thinking, which current Claude models refuse with a 400 (older ones refuse adaptive thinking instead), so a
 * Claude model Pi does not list stays on the Codex format, where the gateway shapes its thinking.
 */
export function claudeFormatFor(
	modelId: string,
	owners: Map<string, string>,
	catalog: ClaudeFormatCatalog,
	accounts?: readonly GatewayAccount[],
): ClaudeFormatEntry | undefined {
	const trimmed = modelId.trim();
	const anthropicOwned = owners.get(modelId) === "anthropic";
	if (anthropicOwned) {
		const exact = findClaudeFormatEntry(trimmed, catalog);
		if (exact) return exact;
	}
	if (trimmed.includes("/") || (!anthropicOwned && !servedByClaudeOnly(accounts))) return undefined;
	const upstream = uniqueExpectedModel(accounts, CLAUDE_FORMAT_PROVIDERS);
	return upstream ? findClaudeFormatEntry(upstream, catalog) : undefined;
}
