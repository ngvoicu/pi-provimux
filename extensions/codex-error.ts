/**
 * Say who refused a request on the Codex protocol. Through the gateway, Pi words every WebSocket error frame as
 * `Codex error: …` and every HTTP 429 as `You have hit your ChatGPT usage limit.`, whichever provider answered. This
 * rewords those two, from the error the gateway sent, unless ChatGPT really answered. Only the final message changes,
 * and only to a text Pi reacts to as it did to the old one, so no retry or compaction is added or dropped.
 */
import { type AssistantMessage, isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { isObj } from "./readings/validate.ts";
import { normalizeTransientNetworkError } from "./retry.ts";

/** What the patched Codex module attaches to the error it throws for a non-2xx HTTP answer: the body as sent. */
export const GATEWAY_BODY_FIELD = "pmxGatewayBody" as const;

const CODEX_ERROR_PREFIX = "Codex error: ";
const CHATGPT_LIMIT_PREFIX = "You have hit your ChatGPT usage limit";
/** The error codes only the Codex backend sends, for a ChatGPT plan's limits. */
const CHATGPT_ERROR_CODES = new Set([
	"usage_limit_reached",
	"usage_not_included",
	"turn_rate_limit_exceeded",
	"subscription_sharing_usage_limit_exceeded",
]);
/** The gateway's provider for ChatGPT accounts. */
const CHATGPT_PROVIDER = "codex";
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]*$/i;

type Fields = Record<string, unknown>;

/** The error object the gateway sent with a failure, from an HTTP answer's body or an `error` event. */
function gatewayErrorObject(error: unknown): Fields | undefined {
	if (!(error instanceof Error)) return undefined;
	const body = (error as { [GATEWAY_BODY_FIELD]?: unknown })[GATEWAY_BODY_FIELD];
	if (typeof body === "string") {
		try {
			const parsed: unknown = JSON.parse(body);
			return isObj(parsed) && isObj(parsed.error) ? parsed.error : undefined;
		} catch {
			return undefined;
		}
	}
	const event = (error as { payload?: unknown }).payload;
	if (error.name !== "CodexApiError" || !isObj(event) || event.type !== "error") return undefined;
	return isObj(event.error) ? event.error : event;
}

const text = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() ? value.trim() : undefined;

/** What Pi does with a turn that ended with `errorMessage`: compact for an overflow, or retry (after our hook). */
function piReaction(errorMessage: string): string {
	const message = { role: "assistant", stopReason: "error", errorMessage } as AssistantMessage;
	if (isContextOverflow(message, 0)) return "compact";
	return isRetryableAssistantError(normalizeTransientNetworkError(message)) ? "retry" : "stop";
}

/**
 * The final error message for a failed Codex-protocol request: `message` as Pi built it, or, when it blames Codex or
 * ChatGPT for a failure another provider or the gateway sent, the provider and cause the gateway named.
 */
export function attributeCodexError(error: unknown, message: string): string {
	const fromFrame = message.startsWith(CODEX_ERROR_PREFIX);
	if (!fromFrame && !message.startsWith(CHATGPT_LIMIT_PREFIX)) return message;
	const body = gatewayErrorObject(error);
	if (!body) return message;
	const named = text(body.provider);
	const provider = named && PROVIDER_ID.test(named) ? named : undefined;
	const code = text(body.code);
	const chatGptCode = [code, text(body.type)].some((value) => value !== undefined && CHATGPT_ERROR_CODES.has(value));
	if (provider === CHATGPT_PROVIDER || chatGptCode) return message;

	const cause = code ?? text(body.status) ?? text(body.type);
	// A cooldown is the gateway's own refusal; anything else it relays from upstream.
	const who = provider ?? (code === "model_cooldown" ? "Gateway" : "Upstream");
	const source = `${who} ${cause ?? "error"}`;
	const said = fromFrame ? message.slice(CODEX_ERROR_PREFIX.length) : text(body.message);
	const detail = said === cause ? undefined : said;
	const resetTime = text(body.reset_time);
	const reset = resetTime ? ` (resets in ${resetTime})` : "";
	// The first wording Pi reacts to as it did to `message`; the upstream text alone can make Pi retry or compact.
	const reaction = piReaction(message);
	const wordings = [
		`${source}${detail ? `: ${detail}` : ""}${reset}`,
		`${source}${reset}`,
		`${who} refused the request${reset}`,
	];
	return wordings.find((wording) => piReaction(wording) === reaction) ?? message;
}
