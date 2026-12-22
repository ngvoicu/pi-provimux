/** The native Pi adapter format of a route (Claude Messages / OpenAI Responses) and the Codex `/v1/models` list. */
import { ANTHROPIC_MESSAGES_API, MODELS_REQUEST_TIMEOUT_MS, OPENAI_RESPONSES_API } from "./config.ts";
import type { GatewayAccount } from "./gateway.ts";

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
	supportsOpenAIGrammarTools?: boolean;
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
	/** Whether every account that may answer takes OpenAI's grammar tools as they are, untranslated by the gateway. */
	supports_openai_grammar_tools?: boolean;
	default_service_tier?: string | null;
	service_tiers?: Array<CodexServiceTier | string>;
	additional_speed_tiers?: string[];
	visibility?: string;
}

export interface CodexClientModelsResponse {
	models?: CodexClientModel[];
	data?: CodexClientModel[];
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

/** The Pi adapter formats a route can be registered on besides the Codex format. */
export type NativeFormat = typeof ANTHROPIC_MESSAGES_API | typeof OPENAI_RESPONSES_API;

/**
 * The Pi adapter format every account of a route answers natively, from the gateway's account rows alone: its Claude
 * executor speaks Anthropic Messages, an API key on its Codex executor speaks OpenAI Responses. Undefined for a route
 * with no account, with accounts of several kinds, or of any other kind: that route stays on the Codex format. Which
 * provider and model answer, and what they accept, is for the readings the accounts name.
 */
export function nativeFormatOf(accounts: readonly GatewayAccount[] | undefined): NativeFormat | undefined {
	if (!accounts || accounts.length === 0) return undefined;
	if (accounts.every((account) => account.provider.toLowerCase() === "claude")) return ANTHROPIC_MESSAGES_API;
	if (accounts.every((account) => account.provider === "codex" && account.kind === "apikey")) {
		return OPENAI_RESPONSES_API;
	}
	return undefined;
}
