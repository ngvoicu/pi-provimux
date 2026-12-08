/**
 * The footer says which route answered the session's last turn: `answered: Anthropic sub`, `answered: Devin sub`,
 * `answered: OpenRouter api`.
 *
 * Reads the confirmed Protocol-3 `ConfirmedAttempt` attached to the assistant message (`confirmedAttemptOf`).
 * Pi hands only the session's own turns to `message_end`, so built-in refreshes and other extensions' requests
 * never alter the footer.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { answerLabel } from "./gateway.ts";
import { type AuthHeaderInfo, confirmedAttemptOf } from "./protocol3-transport.ts";

export const ANSWERED_STATUS_KEY = "provimux-answered";

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/**
 * The footer's words for what an answer said; undefined for nothing. `namesAnswers`: whether the proxy is known to
 * name what answers (an answer that names nobody is then one it would not name).
 */
export function answeredStatus(said: AuthHeaderInfo | null | undefined, namesAnswers: boolean): string | undefined {
	const kind = text(said?.kind)?.toLowerCase();
	const provider = text(said?.provider);
	if ((kind !== "oauth" && kind !== "apikey") || !provider) return namesAnswers ? "answered: unknown" : undefined;
	const host = text(said?.host);
	return `answered: ${answerLabel({ provider, kind, ...(host ? { host } : {}) })}`;
}

interface AnsweredMessage {
	role?: unknown;
	provider?: unknown;
	stopReason?: unknown;
	content?: unknown;
	timestamp?: unknown;
}

/** A block the user sees: text or thinking with something in it, a tool call, anything else pi shows. */
function shown(block: unknown): boolean {
	if (!block || typeof block !== "object") return false;
	const { type, text: said, thinking } = block as { type?: unknown; text?: unknown; thinking?: unknown };
	if (type === "text") return !!text(said);
	if (type === "thinking") return !!text(thinking);
	return typeof type === "string";
}

/** An answer the user sees: completed, or calling tools, with something in it. */
export function isAnswer(message: AnsweredMessage): boolean {
	if (message.stopReason !== "stop" && message.stopReason !== "toolUse") return false;
	return Array.isArray(message.content) && message.content.some(shown);
}

/**
 * Shows what answered each of the session's turns on this provider's models.
 */
export function registerAnsweredFooter(
	pi: ExtensionAPI,
	provider: string | ((provider: string | undefined) => boolean),
	namesAnswers: () => boolean = () => false,
) {
	const isOwn = typeof provider === "string" ? (id: string | undefined) => id === provider : provider;
	/** A turn of this session named a credential: the proxy names answers. */
	let namedBefore = false;
	let lastOwnStatus: { timestamp: unknown; status: string | undefined } | undefined;

	const show = (ctx: ExtensionContext | undefined, status: string | undefined) => {
		try {
			if (!ctx?.hasUI) return;
			ctx.ui.setStatus(ANSWERED_STATUS_KEY, status === undefined ? undefined : ctx.ui.theme.fg("dim", status));
		} catch {
			// A context from a session that is gone: its footer is too.
		}
	};

	const ownModel = (ctx: ExtensionContext) => {
		try {
			return isOwn(ctx.model?.provider) || ctx.model?.api === "pi-virtual";
		} catch {
			return false;
		}
	};

	const latestBranchAnswer = (ctx: ExtensionContext): AnsweredMessage | undefined => {
		try {
			const branch = ctx.sessionManager?.getBranch?.();
			if (!Array.isArray(branch)) return undefined;
			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i] as { type?: unknown; message?: AnsweredMessage } | undefined;
				if (entry?.type !== "message" || !entry.message || entry.message.role !== "assistant") continue;
				if (isAnswer(entry.message)) return entry.message;
			}
		} catch {}
		return undefined;
	};

	pi.on("message_end", (event, ctx) => {
		const message = event.message as AnsweredMessage;
		if (message.role !== "assistant") return;
		// No answer the user sees (failed, aborted, empty): what answered last still stands.
		if (!isAnswer(message)) return;
		if (typeof message.provider !== "string" || !isOwn(message.provider) || !ownModel(ctx)) {
			if (typeof message.provider === "string" && !isOwn(message.provider)) lastOwnStatus = undefined;
			show(ctx, undefined);
			return;
		}
		const attempt = confirmedAttemptOf(message);
		if (!attempt) {
			lastOwnStatus = undefined;
			show(ctx, undefined);
			return;
		}
		const auth = attempt.auth;
		const kind = text(auth?.kind)?.toLowerCase();
		if (kind === "oauth" || kind === "apikey") namedBefore = true;
		const status = answeredStatus(auth, namedBefore || namesAnswers());
		lastOwnStatus = { timestamp: message.timestamp, status };
		show(ctx, status);
	});

	pi.on("model_select", (event, ctx) => {
		if (isOwn(event.model.provider)) return;
		if (event.model.api === "pi-virtual") {
			const latest = latestBranchAnswer(ctx);
			if (latest && typeof latest.provider === "string" && isOwn(latest.provider)) {
				const attempt = confirmedAttemptOf(latest);
				const status = attempt
					? answeredStatus(attempt.auth, namedBefore || namesAnswers())
					: lastOwnStatus && lastOwnStatus.timestamp === latest.timestamp
						? lastOwnStatus.status
						: undefined;
				show(ctx, status);
				return;
			}
		}
		show(ctx, undefined);
	});

	pi.on("session_start", (_event, ctx) => {
		namedBefore = false;
		lastOwnStatus = undefined;
		show(ctx, undefined);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		namedBefore = false;
		lastOwnStatus = undefined;
		show(ctx, undefined);
	});
}
