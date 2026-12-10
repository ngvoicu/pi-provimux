/** Strips `provimux.answered_attempt` receipt frames out of an SSE byte stream and hands each receipt to the attempt tracker. */
import type { AttemptTracker } from "./attempt-tracker.ts";
import { isObj } from "./readings/validate.ts";

export const PROVIMUX_ANSWERED_ATTEMPT_EVENT = "provimux.answered_attempt" as const;

const NOT_RECEIPT = Symbol("not-receipt");
const RECEIPT_EVENT_BYTES = Buffer.from(PROVIMUX_ANSWERED_ATTEMPT_EVENT, "utf8");

const sseFrameEnd = (b: Uint8Array, start = 0): number => {
	for (let i = start; i < b.length; i++) {
		if (b[i] === 10 && b[i + 1] === 10) return i + 2 - start;
		if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i + 4 - start;
		if ((b[i] === 10 && b[i + 1] === 13 && b[i + 2] === 10) || (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 10))
			return i + 3 - start;
	}
	return 0;
};

const sseBoundaryEndInChunk = (tail: Uint8Array, chunk: Uint8Array, chunkOff: number): number => {
	const tLen = tail.byteLength;
	const total = tLen + (chunk.byteLength - chunkOff);
	const at = (i: number) => (i < tLen ? tail[i] : chunk[chunkOff + i - tLen]);
	for (let i = 0; i < tLen; i++) {
		if (i + 1 < total && at(i) === 10 && at(i + 1) === 10) return i + 2 - tLen;
		if (i + 3 < total && at(i) === 13 && at(i + 1) === 10 && at(i + 2) === 13 && at(i + 3) === 10)
			return i + 4 - tLen;
		if (
			i + 2 < total &&
			((at(i) === 10 && at(i + 1) === 13 && at(i + 2) === 10) ||
				(at(i) === 13 && at(i + 1) === 10 && at(i + 2) === 10))
		)
			return i + 3 - tLen;
	}
	return sseFrameEnd(chunk, chunkOff);
};

const nextTail = (prev: Uint8Array, part: Uint8Array): Uint8Array => {
	if (part.byteLength >= 3) return part.slice(part.byteLength - 3);
	const keep = Math.min(3 - part.byteLength, prev.byteLength);
	const out = new Uint8Array(keep + part.byteLength);
	if (keep > 0) out.set(prev.subarray(prev.byteLength - keep), 0);
	out.set(part, keep);
	return out;
};

function parseSseReceipt(frame: Uint8Array, dec: InstanceType<typeof TextDecoder>): unknown {
	if (Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).indexOf(RECEIPT_EVENT_BYTES) === -1)
		return NOT_RECEIPT;
	let ev = "";
	const data: string[] = [];
	for (const l of dec.decode(frame).split(/\r?\n/)) {
		if (l.startsWith("event:")) ev = l.slice(6).trim();
		else if (l.startsWith("data:")) data.push(l[5] === " " ? l.slice(6) : l.slice(5));
	}
	const joined = data.join("\n");
	if (ev !== PROVIMUX_ANSWERED_ATTEMPT_EVENT && (ev || !joined.includes(PROVIMUX_ANSWERED_ATTEMPT_EVENT)))
		return NOT_RECEIPT;
	try {
		const parsed: unknown = JSON.parse(joined.trim());
		if (ev === PROVIMUX_ANSWERED_ATTEMPT_EVENT) return parsed;
		return isObj(parsed) && parsed.type === PROVIMUX_ANSWERED_ATTEMPT_EVENT ? parsed.data : NOT_RECEIPT;
	} catch {
		return ev === PROVIMUX_ANSWERED_ATTEMPT_EVENT ? null : NOT_RECEIPT;
	}
}

export function createSseReceiptStripper(tracker: AttemptTracker): TransformStream<Uint8Array, Uint8Array> {
	const dec = new TextDecoder("utf-8", { fatal: false });
	let chunks: Uint8Array[] = [];
	let pendingLen = 0;
	let tail: Uint8Array = new Uint8Array(0);
	const emit = (f: Uint8Array, c: TransformStreamDefaultController<Uint8Array>) => {
		const p = parseSseReceipt(f, dec);
		if (p !== NOT_RECEIPT) tracker.onProvisionalReceipt(p);
		else c.enqueue(f);
	};
	return new TransformStream({
		transform(chunk, c) {
			if (!chunk.byteLength) return;
			let off = 0;
			while (off < chunk.byteLength) {
				const n = tail.byteLength > 0 ? sseBoundaryEndInChunk(tail, chunk, off) : sseFrameEnd(chunk, off);
				if (n <= 0) break;
				const part = chunk.subarray(off, off + n);
				const frame = chunks.length > 0 ? Buffer.concat([...chunks, part], pendingLen + n) : part;
				chunks = [];
				pendingLen = 0;
				tail = new Uint8Array(0);
				emit(frame, c);
				off += n;
			}
			if (off < chunk.byteLength) {
				const rem = chunk.subarray(off);
				chunks.push(rem);
				pendingLen += rem.byteLength;
				tail = nextTail(tail, rem);
			}
		},
		flush(c) {
			if (pendingLen > 0) emit(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, pendingLen), c);
			chunks = [];
			pendingLen = 0;
			tail = new Uint8Array(0);
		},
	});
}
