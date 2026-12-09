/**
 * Codex request payload shaping: TranscriptContext normalization, GPT developer prompt placement,
 * service-tier injection hook, and mid-conversation `configuration_update` effort reshaping.
 */
import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { FastServiceTier } from "./fast.ts";
import { accountEntries, type GatewayAccount } from "./gateway.ts";
import { forecastAccounts } from "./lifetimes.ts";
import { splitRef } from "./readings/index.ts";

export type CodexStreamFn = (
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

type PayloadHook = NonNullable<SimpleStreamOptions["onPayload"]>;

function isGptModelId(id: unknown): boolean {
	return typeof id === "string" && id.trim().toLowerCase().startsWith("gpt-");
}

/** True when the highest-priority route accounts are non-empty and every account entry resolves to a `gpt-*` model. */
export function isGptPrimaryRoute(route: readonly GatewayAccount[] | undefined): boolean {
	if (!Array.isArray(route)) return false;
	const primary = forecastAccounts(route);
	if (primary.length === 0) return false;
	return primary.every((account) => {
		const refs = accountEntries(account);
		return refs.length > 0 && refs.every((ref) => isGptModelId(splitRef(ref)?.model));
	});
}

/** Ensure a classic context with top-level systemPrompt/tools is represented as a TranscriptContext. */
export function ensureTranscriptContext(context: Context | { messages?: unknown[]; [key: string]: unknown }): Context {
	if (!context || !Array.isArray(context.messages)) return context as Context;
	const hasSystemMessage = (context.messages as Array<{ role?: string }>).some((m) => m && m.role === "system");
	if (hasSystemMessage) return context as Context;

	const hasSystemPrompt = typeof context.systemPrompt === "string" && context.systemPrompt.length > 0;
	const hasTools = Array.isArray(context.tools) && context.tools.length > 0;
	if (!hasSystemPrompt && !hasTools) return context as Context;

	return {
		...(context as Record<string, unknown>),
		messages: [
			{
				role: "system",
				content: context.systemPrompt ?? "",
				...(hasTools ? { toolsAdded: context.tools } : {}),
				timestamp: 0,
			},
			...context.messages,
		] as Context["messages"],
	};
}

/** Ensure a `gpt-` request (or GPT-routed alias) carries its base prompt as the leading developer input item (never `instructions`). */
export function moveGptInstructionsToInput(body: Record<string, unknown>, forceGpt = false): Record<string, unknown> {
	if (!forceGpt && !isGptModelId(body.model)) return body;
	const { input, instructions, ...rest } = body;
	if (input !== undefined && typeof input !== "string" && !Array.isArray(input)) return body;
	const messages =
		typeof input === "string" ? [{ role: "user", content: [{ type: "input_text", text: input }] }] : (input ?? []);
	const text = typeof instructions === "string" && instructions.trim() ? instructions : "You are a helpful assistant.";

	const first = messages[0];
	if (
		instructions === undefined &&
		first?.role === "developer" &&
		(first.type === undefined || first.type === "message") &&
		(typeof first.content === "string" || Array.isArray(first.content))
	) {
		return body;
	}
	return {
		...rest,
		input: [{ type: "message", role: "developer", content: [{ type: "input_text", text }] }, ...messages],
	};
}

export function withServiceTier(payload: unknown, tier: FastServiceTier): unknown {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
	return { ...(payload as Record<string, unknown>), service_tier: tier };
}

/** Apply the tier before Pi's shared payload hooks so later extensions retain final control. */
export async function applyServiceTierPayloadHook(
	payload: unknown,
	model: Model<Api>,
	tier: FastServiceTier,
	onPayload?: PayloadHook,
): Promise<unknown> {
	const tierPayload = withServiceTier(payload, tier);
	const nextPayload = await onPayload?.(tierPayload, model);
	return nextPayload === undefined ? tierPayload : nextPayload;
}

export function wrapStreamForServiceTier(
	stream: CodexStreamFn,
	resolveServiceTier?: (model: Model<Api>, options?: SimpleStreamOptions) => FastServiceTier | undefined,
): CodexStreamFn {
	return (model, context, streamOptions) => {
		const tier = resolveServiceTier?.(model, streamOptions);
		if (!tier) return stream(model, context, streamOptions);
		return stream(model, context, {
			...streamOptions,
			onPayload: (payload, payloadModel) =>
				applyServiceTierPayloadHook(payload, payloadModel, tier, streamOptions?.onPayload),
		});
	};
}

interface WireInputItemLike {
	type?: string;
	role?: string;
	reasoning?: { effort?: unknown };
}

const ASSISTANT_ITEM_TYPES = new Set([
	"reasoning",
	"message",
	"function_call",
	"custom_tool_call",
	"tool_search_call",
	"web_search_call",
	"programmatic_tool_calling",
]);

function isAssistantItem(item: WireInputItemLike | undefined): boolean {
	if (!item || item.type === undefined || !ASSISTANT_ITEM_TYPES.has(item.type)) return false;
	return item.type !== "message" || item.role === "assistant" || item.role === undefined;
}

const isTurnStart = (item: WireInputItemLike | undefined): boolean =>
	item?.role === "user" || item?.type === "function_call_output" || item?.type === "custom_tool_call_output";

const isPertinent = (item: WireInputItemLike | undefined): boolean => isTurnStart(item) || isAssistantItem(item);

const effortOf = (update: WireInputItemLike): string | undefined =>
	typeof update.reasoning?.effort === "string" ? update.reasoning.effort : undefined;

/**
 * Reshape `configuration_update` placement to the documented mid-conversation semantics:
 * the first assistant turn's effort lives at request-level `reasoning.effort`, and each later change
 * is placed immediately before the user message (or after the tool-continuation prompt) it governs.
 */
export function reshapeConfigurationUpdates<T extends Record<string, unknown>>(body: T, defaultEffort?: string): T {
	const input = (body as { input?: unknown }).input;
	if (!Array.isArray(input)) return body;
	const items = input as WireInputItemLike[];
	const firstUpdate = items.find((item) => item?.type === "configuration_update");
	if (!firstUpdate) return body;

	const firstEffort = typeof firstUpdate.reasoning?.effort === "string" ? firstUpdate.reasoning.effort : undefined;
	const bodyReasoning = (body as { reasoning?: { effort?: unknown } }).reasoning;
	const piEffort = typeof bodyReasoning?.effort === "string" ? bodyReasoning.effort : undefined;
	const pinnedByPi =
		piEffort !== undefined && items.slice(0, items.indexOf(firstUpdate)).some((item) => isAssistantItem(item));
	const baseline = pinnedByPi ? piEffort : (firstEffort ?? defaultEffort);

	interface TurnSegment {
		startIndex: number;
		update: WireInputItemLike | undefined;
		answered: boolean;
		toolContinuation: boolean;
		lastToolOutputIndex: number;
		promptBoundaryIndex: number;
	}
	const turns: TurnSegment[] = [];
	let seenFirstUpdate = pinnedByPi;
	let pendingForwardUpdate: WireInputItemLike | undefined;
	let trailingForwardUpdate: WireInputItemLike | undefined;
	let trailingForwardIsTrailing = false;
	const orphanUpdates: Array<{ update: WireInputItemLike; anchorIndex: number }> = [];

	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		const previousPertinent = [...items.slice(0, index)].reverse().find((entry) => isPertinent(entry));
		if (isTurnStart(item) && !(previousPertinent && isTurnStart(previousPertinent))) {
			turns.push({
				startIndex: index,
				update: pendingForwardUpdate,
				answered: false,
				toolContinuation: item?.role !== "user",
				lastToolOutputIndex: -1,
				promptBoundaryIndex: -1,
			});
			pendingForwardUpdate = undefined;
		}
		const currentTurn = turns[turns.length - 1];
		if (currentTurn) {
			if (isAssistantItem(item)) {
				currentTurn.answered = true;
			} else if (currentTurn.toolContinuation && !currentTurn.answered && item?.type !== "configuration_update") {
				if (isTurnStart(item)) currentTurn.lastToolOutputIndex = index;
				currentTurn.promptBoundaryIndex = index;
			}
		}
		if (item?.type !== "configuration_update") continue;
		if (!seenFirstUpdate) {
			seenFirstUpdate = true;
			continue;
		}
		let nextPertinent: WireInputItemLike | undefined;
		for (let scan = index + 1; scan < items.length; scan++) {
			if (isPertinent(items[scan])) {
				nextPertinent = items[scan];
				break;
			}
		}
		if (nextPertinent && isAssistantItem(nextPertinent)) {
			if (currentTurn) currentTurn.update ??= item;
			else orphanUpdates.push({ update: item, anchorIndex: index });
		} else {
			pendingForwardUpdate = item;
			trailingForwardUpdate = item;
			trailingForwardIsTrailing = items.slice(index + 1).every((entry) => !isPertinent(entry));
		}
	}

	let trackedEffort = baseline ?? piEffort;
	const orphanByAnchorIndex = new Map<number, WireInputItemLike>();
	for (const orphan of orphanUpdates) {
		const orphanEffort = effortOf(orphan.update);
		if (orphanEffort !== undefined) trackedEffort = orphanEffort;
		orphanByAnchorIndex.set(orphan.anchorIndex, orphan.update);
	}
	const announcementByIndex = new Map<number, WireInputItemLike>();
	const announcementAfterIndex = new Map<number, WireInputItemLike>();
	let currentEffort = trackedEffort;
	for (const turn of turns) {
		const effort = turn.update ? effortOf(turn.update) : undefined;
		if (effort !== undefined && effort !== currentEffort) {
			if (turn.toolContinuation) {
				const boundaryIndex =
					turn.promptBoundaryIndex !== -1
						? turn.promptBoundaryIndex
						: turn.lastToolOutputIndex !== -1
							? turn.lastToolOutputIndex
							: turn.startIndex;
				announcementAfterIndex.set(boundaryIndex, turn.update!);
			} else {
				announcementByIndex.set(turn.startIndex, turn.update!);
			}
			currentEffort = effort;
		}
	}
	const trailingTarget = [...turns].reverse().find((turn) => !turn.answered);
	let trailingAtEnd = false;
	if (trailingForwardUpdate && trailingForwardIsTrailing) {
		if (trailingTarget && announcementByIndex.get(trailingTarget.startIndex) === trailingForwardUpdate) {
			announcementByIndex.delete(trailingTarget.startIndex);
			let effortBefore = baseline ?? piEffort;
			for (const turn of turns) {
				if (turn === trailingTarget) break;
				const announced = announcementByIndex.get(turn.startIndex);
				const announcedEffort = announced ? effortOf(announced) : undefined;
				if (announcedEffort !== undefined) effortBefore = announcedEffort;
			}
			currentEffort = effortBefore;
		}
		const effort = effortOf(trailingForwardUpdate);
		if (effort === undefined || effort !== currentEffort) {
			if (trailingTarget && items[trailingTarget.startIndex]?.role === "user") {
				announcementByIndex.set(trailingTarget.startIndex, trailingForwardUpdate);
			} else {
				trailingAtEnd = true;
			}
		}
	}

	const reshaped: WireInputItemLike[] = [];
	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		if (item?.type === "configuration_update") {
			const orphan = orphanByAnchorIndex.get(index);
			if (orphan) reshaped.push(orphan);
			continue;
		}
		const announced = announcementByIndex.get(index);
		if (announced) reshaped.push(announced);
		reshaped.push(item);
		const announcedAfter = announcementAfterIndex.get(index);
		if (announcedAfter) reshaped.push(announcedAfter);
	}
	if (trailingAtEnd && trailingForwardUpdate) reshaped.push(trailingForwardUpdate);

	if (pinnedByPi || baseline === undefined) return { ...body, input: reshaped };
	const nextReasoning =
		bodyReasoning && typeof bodyReasoning === "object"
			? { ...bodyReasoning, effort: baseline }
			: { effort: baseline, summary: "auto" };
	return { ...body, input: reshaped, reasoning: nextReasoning };
}
