/**
 * `/provimux-route`: inspect session-affinity binding (`POST /v1/provimux/session-route`)
 * and release it back to a higher-priority route (`POST /v1/provimux/session-route/release`),
 * closing only this instance's Codex WebSocket for the conversation.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { ANTHROPIC_MESSAGES_API, resolveEndpoints } from "./config.ts";
import {
	type Clock,
	costText,
	destination,
	failureText,
	nameOf,
	notReleasedText,
	parseReleaseAnswer,
	parseShowAnswer,
	type Reply,
	ROUTE_COMMAND,
	releaseEligibility,
	routeLabel,
	type ShowAnswer,
	showText,
	unboundText,
	unknownOutcome,
	unreadable,
} from "./route-format.ts";
import type { StartConnection } from "./start.ts";

export {
	type BoundRoute,
	costText,
	parseReleaseAnswer,
	parseShowAnswer,
	type ReleaseAnswer,
	ROUTE_COMMAND,
	type RouteRow,
	routeLabel,
	SESSION_ROUTE_SINCE,
	type ShowAnswer,
	showText,
	UNLISTED,
} from "./route-format.ts";

const REQUEST_TIMEOUT_MS = 10_000;
const CODEX_SESSION_ID_MAX = 64;
const USAGE = `/${ROUTE_COMMAND} takes nothing (show where this conversation is), or release (move it back to a free higher-priority route).`;

type Fetch = typeof fetch;

export interface RouteCommandOptions {
	pi: ExtensionAPI;
	providerId: string;
	providerName: string;
	startConnection?: () => StartConnection | undefined;
	/** Instance-scoped closer for Codex WebSockets (`closeScopedCodexWebSocketSessions(instanceId, sessionId)`). */
	closeWebSocketSessions?: (sessionId: string) => void;
	report?: (message: string) => void;
	priceNote?: (modelId: string) => string | undefined;
	fetch?: Fetch;
	timeZone?: string;
}

export function registerRouteCommand(options: RouteCommandOptions): void {
	const { pi, providerId, providerName, closeWebSocketSessions, timeZone } = options;
	const doFetch: Fetch = options.fetch ?? ((...args) => fetch(...args));
	const report = options.report ?? ((message: string) => console.error(message));

	const handler = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
		if (ctx.mode === "print" || ctx.mode === "json") {
			report(
				`/${ROUTE_COMMAND} works in Pi's interactive terminal (and shows the route in RPC mode): nothing was sent.`,
			);
			return;
		}
		const words = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
		const release = words[0] === "release";
		if (words.length > 1 || (words.length === 1 && !release)) {
			ctx.ui.notify(USAGE, "error");
			return;
		}
		if (release && ctx.mode !== "tui") {
			ctx.ui.notify(
				`Nothing was released: /${ROUTE_COMMAND} release asks before it moves the conversation, and it can ask only in Pi's interactive terminal. Here, /${ROUTE_COMMAND} shows the route.`,
				"warning",
			);
			return;
		}
		const busy = () => {
			if (ctx.isIdle()) return false;
			ctx.ui.notify(
				`Nothing was released: Pi is answering. Type /${ROUTE_COMMAND} release again when the answer is done.`,
				"warning",
			);
			return true;
		};
		if (release && busy()) return;

		const model = ctx.model;
		if (!model || model.provider !== providerId) {
			const current = model ? `the current model is ${model.provider}/${model.id}` : "no model is selected";
			ctx.ui.notify(
				`/${ROUTE_COMMAND} shows the route of a ${providerName} model, and ${current}. Choose a ${providerName} model in /model, then type /${ROUTE_COMMAND} again.`,
				"error",
			);
			return;
		}
		const connection = options.startConnection?.();
		const auth = connection
			? { ok: true, baseUrl: connection.baseUrlInput, apiKey: connection.apiKey }
			: await ctx.modelRegistry.getApiKeyAndHeaders(model);
		if (!auth.ok || !auth.apiKey) {
			ctx.ui.notify(
				`${providerName} has no key set up, so there is no conversation route to show. Type /login ${providerName} (or /login ${providerId}) and enter your server's address and key.`,
				"error",
			);
			return;
		}
		const apiKey = auth.apiKey;
		const root = resolveEndpoints(auth.baseUrl ?? model.baseUrl).messagesBaseUrl;
		const showUrl = `${root}/v1/provimux/session-route`;
		const releaseUrl = `${root}/v1/provimux/session-route/release`;
		const sessionId = ctx.sessionManager.getSessionId();
		const claudeFormat = model.api === ANTHROPIC_MESSAGES_API;
		const header: Record<string, string> = claudeFormat
			? { "x-session-affinity": sessionId }
			: { "session-id": Array.from(sessionId).slice(0, CODEX_SESSION_ID_MAX).join("") };
		const clockOf = (answer: ShowAnswer): Clock => ({ now: Date.parse(answer.observedAt), timeZone });

		const reply = await post(doFetch, showUrl, apiKey, header, { model: model.id });
		if (reply.kind !== "answer" || reply.status !== 200) {
			ctx.ui.notify(failureText(reply, showUrl, providerName, release), "error");
			return;
		}
		const shown = parseShowAnswer(reply.body);
		if (!shown) {
			ctx.ui.notify(unreadable(release), "error");
			return;
		}
		if (!release) {
			const note = options.priceNote?.(model.id);
			ctx.ui.notify(
				`${showText(shown, model.id, clockOf(shown), ctx.mode === "tui")}${note ? `\n${note}` : ""}`,
				"info",
			);
			return;
		}

		const name = nameOf(shown, model.id);
		const bound = shown.bound;
		const unbound = unboundText(shown, name);
		if (unbound !== undefined || !bound) {
			ctx.ui.notify(`${unbound} Nothing was released.`, "info");
			return;
		}
		const here = routeLabel(bound.route);
		const eligibility = releaseEligibility(shown);
		if (eligibility !== "release") {
			ctx.ui.notify(notReleasedText(shown, eligibility, here, clockOf(shown)), "info");
			return;
		}
		if (!shown.binding) {
			ctx.ui.notify(
				`Nothing was released: Provimux could not identify this conversation's binding just now. Check again with /${ROUTE_COMMAND}.`,
				"warning",
			);
			return;
		}

		const ok = await ctx.ui.confirm(
			`Move this conversation from ${here} to ${destination(shown.first)} now?`,
			costText({ tokens: ctx.getContextUsage()?.tokens, model, to: shown.first }),
		);
		if (!ok) {
			ctx.ui.notify("Nothing was released.", "info");
			return;
		}
		if (busy()) return;

		const answer = await post(doFetch, releaseUrl, apiKey, header, { model: model.id, expect: shown.binding });
		if (answer.kind === "answer" && answer.status === 409) {
			const changed = parseShowAnswer(answer.body);
			const moved = "Nothing was released: this conversation's binding changed since the check.";
			ctx.ui.notify(
				changed
					? `${moved}\n${showText(changed, model.id, clockOf(changed), true)}`
					: `${moved} Check again with /${ROUTE_COMMAND}.`,
				"warning",
			);
			return;
		}
		if (answer.kind === "unreachable" || answer.status >= 500) {
			const why =
				answer.kind === "unreachable"
					? `the server's answer did not come (${answer.message})`
					: `the server could not confirm the release (HTTP ${answer.status})`;
			ctx.ui.notify(unknownOutcome(why), "error");
			return;
		}
		if (answer.status !== 200) {
			ctx.ui.notify(failureText(answer, releaseUrl, providerName, true), "error");
			return;
		}
		const released = parseReleaseAnswer(answer.body);
		if (!released) {
			ctx.ui.notify(unknownOutcome("the server's answer could not be read"), "error");
			return;
		}
		if (!released.released) {
			ctx.ui.notify(
				released.affinity === "on" && released.conversation === "not-bound"
					? "Nothing was released: the conversation was no longer bound (its binding expired or was released meanwhile). Its next message goes to the first available route."
					: `${unboundText(released, name)} Nothing was released.`,
				"info",
			);
			return;
		}

		const onSocket = closeWebSocketSessions && (released.websocketMayHold || shown.websocketMayHold || !claudeFormat);
		if (onSocket) closeWebSocketSessions(sessionId);
		const was = released.was ? routeLabel(released.was) : here;
		const next =
			released.next.length > 0
				? `Its next message goes to the first available route (now: ${destination(released.next)}), and may read the whole conversation once without cache.`
				: "Provimux lists no route for its next message right now.";
		const socket = onSocket
			? " Its Codex WebSocket, if one was open, was closed, so that message is routed afresh."
			: "";
		ctx.ui.notify(`Released: this conversation is no longer bound to ${was}. ${next}${socket}`, "info");
	};

	pi.registerCommand(ROUTE_COMMAND, {
		description:
			"Show which account this conversation is on and whether a higher-priority route is free; /provimux-route release moves it back, after saying what that may cost and asking",
		getArgumentCompletions: (prefix: string) =>
			"release".startsWith(prefix.trim().toLowerCase()) ? [{ value: "release", label: "release" }] : null,
		handler,
	});
}

async function post(
	doFetch: Fetch,
	url: string,
	apiKey: string,
	header: Record<string, string>,
	body: unknown,
): Promise<Reply> {
	try {
		const response = await doFetch(url, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiKey}`,
				"Content-Type": "application/json",
				Accept: "application/json",
				...header,
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		const text = await response.text();
		let parsed: unknown;
		try {
			parsed = text ? JSON.parse(text) : undefined;
		} catch {
			parsed = undefined;
		}
		return { kind: "answer", status: response.status, body: parsed };
	} catch (error) {
		return { kind: "unreachable", message: error instanceof Error ? error.message : String(error) };
	}
}
