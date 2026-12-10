/** Strips `provimux.answered_attempt` receipt frames out of an SSE byte stream and hands each receipt to the attempt tracker. */
import { isObj } from "./readings/validate.ts";

export const PROVIMUX_ANSWERED_ATTEMPT_EVENT = "provimux.answered_attempt" as const;

/** What the stripper hands each removed receipt to: the request's `AttemptTracker`. */
type ReceiptSink = { onProvisionalReceipt(raw: unknown): void };

const NOT_RECEIPT = Symbol("not-receipt");
const RECEIPT_EVENT_BYTES = Buffer.from(PROVIMUX_ANSWERED_ATTEMPT_EVENT, "utf8");
const LF = 10;
const CR = 13;

/** Length from `start` through the first frame boundary (`\n\n`, `\r\n\r\n`, `\n\r\n` or `\r\n\n`) in `bytes`, or 0. */
const frameLengthFrom = (bytes: Uint8Array, start = 0): number => {
	for (let i = start; i < bytes.length; i++) {
		if (bytes[i] === LF && bytes[i + 1] === LF) return i + 2 - start;
		if (bytes[i] === CR && bytes[i + 1] === LF && bytes[i + 2] === CR && bytes[i + 3] === LF) return i + 4 - start;
		if (
			(bytes[i] === LF && bytes[i + 1] === CR && bytes[i + 2] === LF) ||
			(bytes[i] === CR && bytes[i + 1] === LF && bytes[i + 2] === LF)
		)
			return i + 3 - start;
	}
	return 0;
};

/**
 * Like `frameLengthFrom`, for a boundary that may begin in `tail` (the last bytes still pending from earlier chunks):
 * the length of `chunk` from `chunkOffset` through that boundary, or 0.
 */
const frameLengthAfterTail = (tail: Uint8Array, chunk: Uint8Array, chunkOffset: number): number => {
	const tailLength = tail.byteLength;
	const total = tailLength + (chunk.byteLength - chunkOffset);
	const byteAt = (i: number) => (i < tailLength ? tail[i] : chunk[chunkOffset + i - tailLength]);
	for (let i = 0; i < tailLength; i++) {
		if (i + 1 < total && byteAt(i) === LF && byteAt(i + 1) === LF) return i + 2 - tailLength;
		if (i + 3 < total && byteAt(i) === CR && byteAt(i + 1) === LF && byteAt(i + 2) === CR && byteAt(i + 3) === LF)
			return i + 4 - tailLength;
		if (
			i + 2 < total &&
			((byteAt(i) === LF && byteAt(i + 1) === CR && byteAt(i + 2) === LF) ||
				(byteAt(i) === CR && byteAt(i + 1) === LF && byteAt(i + 2) === LF))
		)
			return i + 3 - tailLength;
	}
	return frameLengthFrom(chunk, chunkOffset);
};

/** The last three pending bytes, enough to recognise a boundary split across chunks. */
const nextTail = (previousTail: Uint8Array, part: Uint8Array): Uint8Array => {
	if (part.byteLength >= 3) return part.slice(part.byteLength - 3);
	const keep = Math.min(3 - part.byteLength, previousTail.byteLength);
	const tail = new Uint8Array(keep + part.byteLength);
	if (keep > 0) tail.set(previousTail.subarray(previousTail.byteLength - keep), 0);
	tail.set(part, keep);
	return tail;
};

/** The receipt a frame carries (`null` when its JSON does not parse), or `NOT_RECEIPT` for any other frame. */
function parseSseReceipt(frame: Uint8Array, decoder: InstanceType<typeof TextDecoder>): unknown {
	if (Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).indexOf(RECEIPT_EVENT_BYTES) === -1)
		return NOT_RECEIPT;
	let eventName = "";
	const dataLines: string[] = [];
	for (const line of decoder.decode(frame).split(/\r?\n/)) {
		if (line.startsWith("event:")) eventName = line.slice(6).trim();
		else if (line.startsWith("data:")) dataLines.push(line[5] === " " ? line.slice(6) : line.slice(5));
	}
	const data = dataLines.join("\n");
	const namedReceipt = eventName === PROVIMUX_ANSWERED_ATTEMPT_EVENT;
	if (!namedReceipt && (eventName || !data.includes(PROVIMUX_ANSWERED_ATTEMPT_EVENT))) return NOT_RECEIPT;
	try {
		const parsed: unknown = JSON.parse(data.trim());
		if (namedReceipt) return parsed;
		return isObj(parsed) && parsed.type === PROVIMUX_ANSWERED_ATTEMPT_EVENT ? parsed.data : NOT_RECEIPT;
	} catch {
		return namedReceipt ? null : NOT_RECEIPT;
	}
}

export function createSseReceiptStripper(tracker: ReceiptSink): TransformStream<Uint8Array, Uint8Array> {
	const decoder = new TextDecoder("utf-8", { fatal: false });
	let pendingChunks: Uint8Array[] = [];
	let pendingLength = 0;
	let tail: Uint8Array = new Uint8Array(0);
	const emitFrame = (frame: Uint8Array, controller: TransformStreamDefaultController<Uint8Array>) => {
		const receipt = parseSseReceipt(frame, decoder);
		if (receipt !== NOT_RECEIPT) tracker.onProvisionalReceipt(receipt);
		else controller.enqueue(frame);
	};
	const clearPending = () => {
		pendingChunks = [];
		pendingLength = 0;
		tail = new Uint8Array(0);
	};
	return new TransformStream({
		transform(chunk, controller) {
			if (!chunk.byteLength) return;
			let offset = 0;
			while (offset < chunk.byteLength) {
				const frameLength =
					tail.byteLength > 0 ? frameLengthAfterTail(tail, chunk, offset) : frameLengthFrom(chunk, offset);
				if (frameLength <= 0) break;
				const part = chunk.subarray(offset, offset + frameLength);
				const frame =
					pendingChunks.length > 0 ? Buffer.concat([...pendingChunks, part], pendingLength + frameLength) : part;
				clearPending();
				emitFrame(frame, controller);
				offset += frameLength;
			}
			if (offset < chunk.byteLength) {
				const remainder = chunk.subarray(offset);
				pendingChunks.push(remainder);
				pendingLength += remainder.byteLength;
				tail = nextTail(tail, remainder);
			}
		},
		flush(controller) {
			if (pendingLength > 0) {
				const frame = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks, pendingLength);
				emitFrame(frame, controller);
			}
			clearPending();
		},
	});
}
