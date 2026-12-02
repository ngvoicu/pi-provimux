/**
 * The effort of each turn and the WebSocket's continuation, with Pi's request handed on as Pi built it: Pi's real
 * agent loop and this extension's Codex-format transport against a recording server (effort-wire.ts), over the
 * WebSocket and over SSE, on the installed Pi. `npm run check` runs it on the lockfile's Pi (1.6.0, the lowest
 * supported) and on the newest released one (test/pi-newest.ts).
 *
 * On every request of every case:
 * - the effort in force (the request-level effort, then each update in order, held across continued requests) is the
 *   one chosen for it;
 * - the body sent is Pi's own, taken in the payload hook: its reasoning and its input items, in Pi's order;
 * - the request-level effort does not change during the conversation;
 * - its input begins with everything sent before it;
 * - over the WebSocket, it continues wherever it must.
 *
 * The frames are kept, by Pi version, in test/fixtures/codex-effort-frames.json for the gateway's tests, which read
 * them as a gateway receives them. A changed frame fails here. To write the installed Pi's frames into it:
 *   EFFORT_FRAMES_FIXTURE="$PWD/test/fixtures/codex-effort-frames.json" npx vitest run test/effort-wire.test.ts
 * (through test/pi-newest.ts for another Pi).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadProvimuxCodexStreams, type ProvimuxCodexStreams } from "../extensions/codex-stream.ts";
import {
	cases,
	fixtureText,
	installedPiVersion,
	read,
	runCase,
	type Sent,
	type Transport,
	WireServer,
} from "./effort-wire.ts";

const FIXTURE = join(import.meta.dirname, "fixtures", "codex-effort-frames.json");
const CLIENT = "as-built";
const piVersion = installedPiVersion();
/** Pi 1.6.0's own shape: "medium" at the request level, and an update on every turn. */
const fixedMedium = piVersion === "1.6.0";

/**
 * The requests (1-based) that must continue over the WebSocket, by case (its reverse alike). On Pi 1.6.0 an empty reply
 * costs one re-send, Pi's own (stock Pi 1.6.0 re-sends there too): Pi drops the update of the turn that got no answer
 * from the history, so the next request no longer begins with what was sent.
 */
const MUST_CONTINUE: Record<string, number[]> = {
	plain: [2, 3, 4, 5],
	"system-only": [2, 4, 5],
	"empty-reply": fixedMedium ? [2, 3, 5] : [2, 3, 4, 5],
	"lost-socket": [2, 4, 5],
	"tool-loop": [2, 3],
	"no-change": [2, 3, 4, 5],
};

/**
 * Where Pi itself re-sends, pinned so that a change in Pi shows: after an empty first reply (Pi 1.6.1 and later then
 * take the second answer's effort as the first), and on a model that takes no update (Pi changes the request-level
 * effort at each change). The request-level effort is Pi's to change there.
 */
const PINNED: Record<string, number[]> = { "first-empty": [3, 4, 5], "no-updates": [3, 5] };

/**
 * Where Pi's own body does not begin with the one before: the system-only turn, whose text Pi folds into the leading
 * item (every Pi); and on Pi 1.6.0 the request after an empty reply.
 */
const NOT_A_PREFIX: Record<string, number[]> = fixedMedium
	? { "system-only": [3], "empty-reply": [4], "first-empty": [2] }
	: { "system-only": [3] };

const base = (name: string) => name.replace(/-reverse$/, "");

const server = new WireServer();
let streams: ProvimuxCodexStreams;
const captured: Record<string, Partial<Record<Transport, Sent[]>>> = {};

beforeAll(async () => {
	await server.start();
	streams = await loadProvimuxCodexStreams(["provimux"]);
});

afterAll(async () => {
	await server.stop();
});

/** The body sent without what the transport adds: the WebSocket's type, and a continuation's previous answer. */
function withoutTransport(frame: Record<string, any>): Record<string, any> {
	const { type: _type, previous_response_id: _previous, input: _input, ...rest } = frame;
	return rest;
}

describe(`the effort of each turn and the continuation, on Pi ${piVersion}`, () => {
	for (const one of cases()) {
		for (const transport of ["websocket", "sse"] as const) {
			it(`${one.name} over ${transport === "sse" ? "SSE" : "the WebSocket"}`, async () => {
				const sent = await runCase(streams, server, one, transport);
				captured[one.name] = { ...captured[one.name], [transport]: sent };
				const reads = read(sent);
				const name = base(one.name);

				sent.forEach(({ frame, pi }, index) => {
					const at = `request ${index + 1}`;
					// The effort chosen for this request is the one in force for its answer.
					expect(reads[index]!.inForce, at).toBe(one.requests[index]!.effort);
					// Pi's body as Pi built it: all but the input the same, and the input Pi's (a continuation: its end).
					expect(withoutTransport(frame), at).toEqual(withoutTransport(pi));
					const input = frame.input as unknown[];
					expect(input, at).toEqual(
						reads[index]!.continued ? (pi.input as unknown[]).slice(-input.length) : pi.input,
					);
					if (index === 0) return;
					const previous = sent[index - 1]!.pi;
					// The request-level effort stays the conversation's, except where Pi itself changes it.
					if (!PINNED[name]) expect(pi.reasoning, at).toEqual(previous.reasoning);
					// Each request begins with everything sent before it.
					if (!NOT_A_PREFIX[name]?.includes(index + 1))
						expect((pi.input as unknown[]).slice(0, (previous.input as unknown[]).length), at).toEqual(
							previous.input,
						);
				});

				const continued = reads.flatMap((read, index) => (read.continued ? [index + 1] : []));
				if (transport === "sse") {
					expect(continued).toEqual([]);
				} else if (MUST_CONTINUE[name]) {
					expect(continued).toEqual(MUST_CONTINUE[name]);
				} else {
					expect(continued, "pinned: where Pi itself re-sends").toEqual(PINNED[name]);
				}
				if (name === "lost-socket" && transport === "websocket") {
					// The re-send after the lost socket comes on a new connection, with every item sent before it.
					expect(sent.map((request) => request.connection)).toEqual([1, 1, 2, 2, 2]);
				}

				// Pi's shape: 1.6.0 sends "medium" at the request level and an update on every turn; later Pis send the
				// first turn's effort at the request level and an update only at a change.
				const updates = one.updates ?? true;
				if (updates && fixedMedium) {
					for (const { pi } of sent) expect(pi.reasoning?.effort).toBe("medium");
				} else if (updates && !PINNED[name]) {
					for (const { pi } of sent) expect(pi.reasoning?.effort).toBe(one.requests[0]!.effort);
				}
				const all = reads.flatMap((read) => read.updates);
				if (name === "no-change") {
					expect(all.every((effort) => effort === "low")).toBe(true);
					if (!fixedMedium) expect(all).toEqual([]);
				}
				if (!updates) expect(all).toEqual([]);
			});
		}
	}

	it("the frames are the ones kept for the gateway's tests", () => {
		const frames = Object.fromEntries(
			Object.entries(captured).map(([name, byTransport]) => [
				name,
				Object.fromEntries(
					Object.entries(byTransport).map(([transport, sent]) => [
						transport,
						sent.map(({ connection, frame, reply }) => ({ ...(connection ? { connection } : {}), frame, reply })),
					]),
				),
			]),
		);
		expect(Object.keys(frames)).toHaveLength(cases().length);
		const described = Object.fromEntries(cases().map(({ name, ...rest }) => [name, rest]));
		const target = process.env.EFFORT_FRAMES_FIXTURE;
		if (target) {
			const kept = JSON.parse(readFileSync(target, "utf8"));
			kept.cases = described;
			kept.frames[CLIENT] = { ...kept.frames[CLIENT], [piVersion]: frames };
			writeFileSync(target, `${fixtureText(kept)}\n`);
			return;
		}
		const fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));
		expect(fixture.cases).toEqual(described);
		const kept = fixture.frames[CLIENT]?.[piVersion];
		// A Pi newer than the fixture's: nothing kept to compare with (the checks above still ran on its frames).
		if (!kept) return;
		expect(frames).toEqual(kept);
	});
});
