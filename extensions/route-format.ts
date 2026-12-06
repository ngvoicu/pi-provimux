/**
 * Lenient response parsers, release eligibility logic, and user-facing text formatting for `/provimux-route`.
 */
import { calculateCost } from "@earendil-works/pi-ai";
import { answerLabel } from "./gateway.ts";

export const ROUTE_COMMAND = "provimux-route";
/** The first Provimux version with the session-route endpoints. */
export const SESSION_ROUTE_SINCE = "8.1.7-pmx.4";
/** A bound account the model list no longer shows for the name (`{listed: false}`). */
export const UNLISTED = "unlisted" as const;

export type Reply = { kind: "answer"; status: number; body: unknown } | { kind: "unreachable"; message: string };
export type BoundRoute = RouteRow | typeof UNLISTED;
export type Eligibility = "release" | "cooling" | "on-first" | "nowhere";

export interface RouteRow {
	provider: string;
	kind: string;
	host?: string;
}

export interface ShowAnswer {
	observedAt: string;
	affinity: string;
	conversation: string;
	model: string;
	routedModel: string | null;
	binding: string | null;
	bound: {
		route: BoundRoute;
		since: string | null;
		origin: string;
		fellBackFrom: BoundRoute | null;
		fellBackAt: string | null;
	} | null;
	position: { belowFirst: boolean; higherPriorityFree: boolean; higherPriorityFreeAt: string | null } | null;
	first: RouteRow[];
	rule: { inEffect: boolean; coldAfterS: number | null };
	websocketMayHold: boolean;
	subagent: boolean;
}

export interface ReleaseAnswer {
	affinity: string;
	released: boolean;
	conversation: string;
	was: BoundRoute | null;
	next: RouteRow[];
	websocketMayHold: boolean;
}

export interface Clock {
	now: number;
	timeZone?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const strOrNull = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

function errorMessage(body: unknown): string {
	if (!isRecord(body)) return "";
	if (typeof body.error === "string") return body.error;
	if (isRecord(body.error) && typeof body.error.message === "string") return body.error.message;
	return "";
}

/** Human-readable error message for a non-200 or unreachable session-route reply. */
export function failureText(reply: Reply, url: string, providerName: string, release: boolean): string {
	const nothing = release ? " Nothing was released." : "";
	if (reply.kind === "unreachable") {
		return `Could not reach your ${providerName} server at ${url}: ${reply.message}.${nothing} Check that it is running, or type /login ${providerName} to change its address.`;
	}
	if (reply.status === 404) {
		return `This server has no conversation routes: /${ROUTE_COMMAND} needs Provimux ${SESSION_ROUTE_SINCE} or newer (plain CLIProxyAPI has none).${nothing} Update Provimux to use it; everything else works as before.`;
	}
	if (reply.status === 401) {
		return `The server refused the client key (HTTP 401).${nothing} Type /login ${providerName} to enter the key again.`;
	}
	const said = errorMessage(reply.body);
	if (reply.status === 400) {
		return `The server refused the request (HTTP 400)${said ? `: ${said}` : ""}.${nothing} If it says the model is not served, choose another in /model.`;
	}
	return `The server answered HTTP ${reply.status}${said ? `: ${said}` : ""}.${nothing} Try again in a moment; if it persists, check the server.`;
}

export const unreadable = (release: boolean): string =>
	`The server's answer could not be read as a conversation route: is it Provimux ${SESSION_ROUTE_SINCE} or newer?${release ? " Nothing was released." : ""}`;

export const unknownOutcome = (why: string): string =>
	`The release was sent, but ${why}, so whether this conversation was released is not known. Check with /${ROUTE_COMMAND}.`;

function parseRow(value: unknown): RouteRow | null {
	if (!isRecord(value) || typeof value.provider !== "string") return null;
	return {
		provider: value.provider,
		kind: typeof value.kind === "string" ? value.kind : "",
		...(typeof value.host === "string" && value.host ? { host: value.host } : {}),
	};
}

function parseBoundRoute(value: unknown): BoundRoute | null {
	if (isRecord(value) && value.listed === false) return UNLISTED;
	return parseRow(value);
}

const parseRows = (value: unknown): RouteRow[] =>
	Array.isArray(value) ? value.map(parseRow).filter((row): row is RouteRow => row !== null) : [];

/** Parse a show answer (or 409 conflict body); undefined when invalid. */
export function parseShowAnswer(value: unknown): ShowAnswer | undefined {
	if (!isRecord(value)) return undefined;
	const observedAt = str(value.observed_at);
	const affinity = str(value.affinity);
	const conversation = str(value.conversation);
	if (!observedAt || !Number.isFinite(Date.parse(observedAt)) || !affinity || !conversation) return undefined;
	let bound: ShowAnswer["bound"] = null;
	if (isRecord(value.bound)) {
		const route = parseBoundRoute(value.bound.route);
		if (route) {
			bound = {
				route,
				since: strOrNull(value.bound.since),
				origin: str(value.bound.origin) ?? "not-known",
				fellBackFrom: parseBoundRoute(value.bound.fell_back_from),
				fellBackAt: strOrNull(value.bound.fell_back_at),
			};
		}
	}
	if (conversation === "bound" && affinity === "on" && !bound) return undefined;
	const position = isRecord(value.position)
		? {
				belowFirst: value.position.below_first === true,
				higherPriorityFree: value.position.higher_priority_free === true,
				higherPriorityFreeAt: strOrNull(value.position.higher_priority_free_at),
			}
		: null;
	const rule = isRecord(value.rule) ? value.rule : {};
	return {
		observedAt,
		affinity,
		conversation,
		model: str(value.model) ?? "",
		routedModel: strOrNull(value.routed_model),
		binding: strOrNull(value.binding),
		bound,
		position,
		first: parseRows(value.first),
		rule: {
			inEffect: rule.in_effect === true,
			coldAfterS: typeof rule.cold_after_s === "number" && rule.cold_after_s > 0 ? rule.cold_after_s : null,
		},
		websocketMayHold: value.websocket_may_hold === true,
		subagent: value.subagent === true,
	};
}

/** Parse a release answer; undefined when invalid. */
export function parseReleaseAnswer(value: unknown): ReleaseAnswer | undefined {
	if (!isRecord(value)) return undefined;
	const affinity = str(value.affinity);
	const conversation = str(value.conversation);
	if (!affinity || !conversation || typeof value.released !== "boolean") return undefined;
	return {
		affinity,
		released: value.released,
		conversation,
		was: parseBoundRoute(value.was),
		next: parseRows(value.next),
		websocketMayHold: value.websocket_may_hold === true,
	};
}

export function releaseEligibility(answer: ShowAnswer): Eligibility {
	const position = answer.position;
	if (!position) return answer.first.length > 0 ? "release" : "nowhere";
	if (!position.belowFirst) return "on-first";
	return position.higherPriorityFree ? "release" : "cooling";
}

export function routeLabel(row: BoundRoute): string {
	if (row === UNLISTED) return "an account that is no longer listed";
	return answerLabel({ provider: row.provider, kind: row.kind, ...(row.host ? { host: row.host } : {}) }).trim();
}

function routesLabel(rows: RouteRow[]): string {
	const counts = new Map<string, number>();
	for (const row of rows) counts.set(routeLabel(row), (counts.get(routeLabel(row)) ?? 0) + 1);
	return [...counts].map(([label, count]) => (count > 1 ? `${count} ${label} accounts` : label)).join(" or ");
}

export const destination = (rows: RouteRow[]): string =>
	rows.length > 1 ? `one of ${routesLabel(rows)}` : routesLabel(rows);

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function durationWords(seconds: number): string {
	const minutes = Math.round(Math.max(0, seconds) / 60);
	if (minutes < 1) return "under a minute";
	if (minutes < 60) return plural(minutes, "minute");
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest === 0 ? plural(hours, "hour") : `${plural(hours, "hour")} ${plural(rest, "minute")}`;
}

function exactDuration(seconds: number): string {
	if (seconds % 3600 === 0) return plural(seconds / 3600, "hour");
	if (seconds % 60 === 0) return plural(seconds / 60, "minute");
	return plural(seconds, "second");
}

function clockTime(iso: string, clock: Clock): string {
	const at = new Date(iso);
	const day = (date: Date) =>
		new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: clock.timeZone }).format(date);
	const time = new Intl.DateTimeFormat("en-GB", {
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
		timeZone: clock.timeZone,
	}).format(at);
	return day(at) === day(new Date(clock.now)) ? time : `${day(at)} ${time}`;
}

const secondsFrom = (iso: string, clock: Clock) => (Date.parse(iso) - clock.now) / 1000;
const ago = (iso: string, clock: Clock) => `${clockTime(iso, clock)} (${durationWords(-secondsFrom(iso, clock))} ago)`;
const ahead = (iso: string, clock: Clock) => `${clockTime(iso, clock)} (in ${durationWords(secondsFrom(iso, clock))})`;

export function notReleasedText(answer: ShowAnswer, eligibility: Eligibility, here: string, clock: Clock): string {
	if (eligibility === "cooling") {
		const at = answer.position?.higherPriorityFreeAt;
		const when = at
			? `One is expected free at ${ahead(at, clock)}: type /${ROUTE_COMMAND} release again then.`
			: `Provimux does not know when one will be: check again later with /${ROUTE_COMMAND}.`;
		return `Nothing was released: no higher-priority route is free yet, so the conversation stays on ${here}. ${when}`;
	}
	if (eligibility === "on-first") {
		return `Nothing was released: this conversation is already on a first route (${here}).`;
	}
	return `Nothing was released: this conversation is on ${here}, and Provimux lists no route to move it to now. Check again later with /${ROUTE_COMMAND}.`;
}

export const nameOf = (answer: { model: string; routedModel?: string | null }, asked: string): string => {
	const model = answer.model || asked;
	return answer.routedModel && answer.routedModel !== model ? `${model} (routed to ${answer.routedModel})` : model;
};

export function unboundText(answer: { affinity: string; conversation: string }, model: string): string | undefined {
	switch (answer.affinity) {
		case "on":
			break;
		case "off":
			return "Provimux does not bind conversations to a route (its session affinity is off): every request already goes to the first available route, so there is nothing to move.";
		case "home":
			return "Provimux runs in Home mode: Home chooses the route of every request, so there is no binding here to show or move.";
		case "not-supported":
			return "A plugin chooses the routes on this Provimux, so there is no binding here to show or move.";
		default:
			return `Provimux says its session affinity is "${answer.affinity}", which this version of pi-provimux does not know: nothing to show.`;
	}
	if (answer.conversation === "not-seen") {
		return `Provimux has no record of this conversation on ${model} from your key. Send a message, then type /${ROUTE_COMMAND} again.`;
	}
	if (answer.conversation === "not-bound") {
		return `This conversation is not bound to a route on ${model} right now: its next message goes to the first available route.`;
	}
	if (answer.conversation !== "bound") {
		return `Provimux says the conversation is "${answer.conversation}", which this version of pi-provimux does not know: nothing to show.`;
	}
	return undefined;
}

function ruleText(rule: ShowAnswer["rule"]): string {
	if (!rule.inEffect) return "Automatic return: off on this server.";
	const after = rule.coldAfterS ? ` for ${exactDuration(rule.coldAfterS)}` : "";
	return `Automatic return: on. Once no request of this conversation has been routed${after} (a keep-warm request counts), Provimux can send its next request to a free higher-priority route; a pinned Codex follow-up stays on its account.`;
}

export function showText(answer: ShowAnswer, model: string, clock: Clock, tui: boolean): string {
	const name = nameOf(answer, model);
	const head = `Route of this conversation on ${name}, as Provimux says now (this check sends nothing to a model and costs nothing):`;
	const unbound = unboundText(answer, name);
	if (unbound !== undefined || !answer.bound) return `${head}\n${unbound}`;
	const { bound, position, first } = answer;
	const lines = [
		head,
		bound.since
			? `• Now on: ${routeLabel(bound.route)}, since ${ago(bound.since, clock)}.`
			: `• Now on: ${routeLabel(bound.route)}.`,
	];
	if (bound.origin === "fallback") {
		const from = bound.fellBackFrom ? `: it was on ${routeLabel(bound.fellBackFrom)}` : "";
		const until = bound.fellBackFrom && bound.fellBackAt ? ` until ${clockTime(bound.fellBackAt, clock)}` : "";
		lines.push(`• A fallback${from}${until}.`);
	} else if (bound.origin === "first") {
		lines.push("• No fallback recorded for this binding.");
	} else {
		lines.push("• No history recorded for this binding.");
	}
	if (!position) {
		lines.push(
			first.length > 0
				? `• Provimux does not say where this account ranks. The first route now: ${destination(first)}.`
				: "• Provimux does not say where this account ranks.",
		);
	} else if (!position.belowFirst) {
		lines.push(
			first.length > 1
				? `• It is on a first route: no available route has a higher priority (${first.length} available at the top: ${routesLabel(first)}).`
				: "• It is on a first route: no available route has a higher priority.",
		);
	} else if (position.higherPriorityFree) {
		lines.push(`• A higher-priority route is free now: ${destination(first)}.`);
	} else if (position.higherPriorityFreeAt) {
		lines.push(
			`• No higher-priority route is free yet: one is expected free at ${ahead(position.higherPriorityFreeAt, clock)}.`,
		);
	} else {
		lines.push("• No higher-priority route is free yet, and Provimux does not know when one will be.");
	}
	lines.push(`• ${ruleText(answer.rule)}`);
	if (answer.subagent) {
		lines.push("• This is a sub-agent's conversation: a release of its main conversation does not move it.");
	}
	const eligibility = releaseEligibility(answer);
	if (tui && answer.binding && eligibility === "release") {
		lines.push(`To move it now: /${ROUTE_COMMAND} release (it says what that may cost and asks first).`);
	}
	if (eligibility === "cooling") lines.push(`To check again later: /${ROUTE_COMMAND}.`);
	return lines.join("\n");
}

const money = (amount: number) => (amount < 0.01 ? "less than $0.01" : `about $${amount.toFixed(2)}`);
type PricedModel = Parameters<typeof calculateCost>[0];

function priceOf(model: PricedModel, tokens: number, cached: boolean): number {
	const cost = calculateCost(model, {
		input: cached ? 0 : tokens,
		output: 0,
		cacheRead: cached ? tokens : 0,
		cacheWrite: 0,
		totalTokens: tokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
	return cached ? cost.cacheRead : cost.input;
}

export function costText(options: { tokens: number | null | undefined; model: PricedModel; to: RouteRow[] }): string {
	const { tokens, model, to } = options;
	const known = typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0;
	const priced = (model.cost?.input ?? 0) > 0;
	const read = known
		? `about ${Math.round(tokens).toLocaleString("en-US")} tokens${priced ? `, ${money(priceOf(model, tokens, false))} at the list price` : ""}`
		: "its size is not known until its next answer";
	const parts = [
		`Its next message may read the whole conversation once without cache (${read}; more where the vendor also charges for writing the new cache).`,
	];
	if (known && priced && (model.cost?.cacheRead ?? 0) > 0) {
		parts.push(
			`Staying costs a cached read, ${money(priceOf(model, tokens, true))} a message, while the cache is warm.`,
		);
	}
	if (!priced) parts.push("Pi has no price for this model, so no amount is given.");
	const subscriptions = to.filter((row) => row.kind === "oauth");
	if (subscriptions.length > 0) {
		const where =
			subscriptions.length === to.length ? [...new Set(to.map(routeLabel))].join(" or ") : "a subscription route";
		parts.push(
			`On ${where} this is quota of the subscription, not money${priced ? ": the amounts are at API list price, for comparison" : ""}.`,
		);
	}
	return parts.join(" ");
}
