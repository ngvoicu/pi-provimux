/** Gateway policy for an upgrade from readings published before typed request facts. */
import { readFileSync, unlinkSync } from "node:fs";
import { keyFingerprint, writePrivateFile } from "./config.ts";
import { generationKey } from "./readings/cache.ts";
import { supersededOnDisk } from "./readings/client.ts";
import type { ReadingsMirror } from "./readings/fallback.ts";
import { instantKey, isObj } from "./readings/guards.ts";
import type { ReadingsDiskCache, Snapshot } from "./readings/types.ts";

// The first published generation with typed request facts. Dataset IDs have no ordering.
const REQUEST_FACTS_SINCE = instantKey("2026-12-20T15:50:31.155Z");
export const predatesRequestFacts = (snapshot: Snapshot) => instantKey(snapshot.generated_at) < REQUEST_FACTS_SINCE;

export type RequestDemand = ReadonlyMap<string, "messages" | "responses">;

/** Any block on a relevant shard proves support, even when individual model facts are missing. */
export function needsRequestFacts(held: ReadingsDiskCache, demand: RequestDemand): boolean {
	if (!predatesRequestFacts(held.snapshot)) return false;
	let eligible = false;
	for (const [provider, api] of demand) {
		for (const reading of held.providers[provider]?.body.data.readings ?? []) {
			if (reading.request?.[api]) return false;
			if (!reading.listing_only && reading.apis?.includes(api)) eligible = true;
		}
	}
	return eligible;
}

type Deadline = { until: number; failed: boolean };
type Deadlines = Record<string, Deadline>;

// Neither gateway credentials nor a list of the user's models belongs in retry state.
function scope(target: ReadingsMirror, snapshot: Snapshot | null): string {
	return keyFingerprint(
		JSON.stringify([target.baseUrl, target.apiKey, REQUEST_FACTS_SINCE, snapshot && generationKey(snapshot)]),
	);
}

/** A single small file of active deadlines beside the gateway cache. Never advance checked_at on failure. */
export class GatewayRetries {
	private readonly cachePath: string;
	private readonly path: string;
	private readonly now: () => number;
	private memory?: Deadlines;

	constructor(cachePath: string, now: () => number) {
		this.cachePath = cachePath;
		this.path = `${cachePath}.retry`;
		this.now = now;
	}

	private read(): Deadlines {
		const deadlines: Deadlines = {};
		try {
			const stored = this.memory ?? JSON.parse(readFileSync(this.path, "utf8"));
			for (const [key, value] of Object.entries(stored)) {
				if (!/^[0-9a-f]{16}$/.test(key) || !isObj(value)) continue;
				const { until, failed } = value;
				if (typeof until === "number" && Number.isFinite(until) && typeof failed === "boolean")
					deadlines[key] = { until, failed };
			}
		} catch {}
		return deadlines;
	}

	cooling(target: ReadingsMirror, snapshot: Snapshot | null, failuresOnly = false): boolean {
		const deadline = this.read()[scope(target, snapshot)];
		return !!deadline && deadline.until > this.now() && (!failuresOnly || deadline.failed);
	}

	record(
		target: ReadingsMirror,
		previous: Snapshot | null,
		result: Snapshot | null,
		delay: number,
		failed: boolean,
	): void {
		const deadlines = this.read();
		const before = scope(target, previous);
		const after = scope(target, result);
		const existing = deadlines[after];
		if (!delay && !deadlines[before] && !existing) return;
		if (supersededOnDisk(this.cachePath, result)) return;
		const now = this.now();
		for (const [key, deadline] of Object.entries(deadlines)) {
			if (deadline.until <= now || key === before || key === after) delete deadlines[key];
		}
		if (delay) {
			const until = Math.max(existing?.until ?? 0, now + delay);
			deadlines[after] = { until, failed };
		}
		try {
			if (Object.keys(deadlines).length) writePrivateFile(this.path, JSON.stringify(deadlines));
			else unlinkSync(this.path);
			this.memory = undefined;
		} catch {
			this.memory = deadlines;
		}
	}
}
