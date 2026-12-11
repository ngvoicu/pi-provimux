// The SSE stripper that takes the provimux.answered_attempt frame out of a streamed answer.
import { describe, expect, it } from "vitest";
import { AttemptTracker } from "../extensions/attempt-tracker.ts";
import { PROVIDER_ID } from "../extensions/config.ts";
import { createSseReceiptStripper } from "../extensions/sse-receipt-stripper.ts";

const ACCT_PRIMARY = "a.aaaaaaaaaaaaaaaaaaaa";

describe("the SSE receipt stripper", () => {
	it("strips the receipt frame across 1-byte splits of all four delimiter forms, and handles a large frame in linear time", async () => {
		// SSE receipt stripper: 1-byte chunk splits across all four delimiter forms.
		const receipt = {
			gateway_protocol: 3,
			request_id: "req-sse",
			attempt_id: "att-1",
			account: ACCT_PRIMARY,
			entry: "openai/gpt-5",
			api: "responses",
			billing_mode: null,
			block_ttls: null,
			write_tokens: null,
		};
		const tracker = new AttemptTracker({
			providerId: PROVIDER_ID,
			modelId: "gpt-5",
			registeredApi: "openai-responses",
			operation: "ordinary",
			protocolNegotiated: true,
		});
		tracker.onHttpAttemptStart(new Headers({ "x-provimux-request-id": "req-sse" }));
		const payload =
			`data: first\n\n` +
			`event: provimux.answered_attempt\r\ndata: ${JSON.stringify(receipt)}\r\n\r\n` +
			`data: second\n\r\n` +
			`data: third\r\n\n`;
		const bytes = new TextEncoder().encode(payload);
		const source = new ReadableStream<Uint8Array>({
			start(c) {
				for (let i = 0; i < bytes.length; i++) c.enqueue(bytes.subarray(i, i + 1));
				c.close();
			},
		});
		const stripped = await new Response(source.pipeThrough(createSseReceiptStripper(tracker))).text();
		expect(stripped).toBe("data: first\n\ndata: second\n\r\ndata: third\r\n\n");
		tracker.onProviderStreamEvent({ type: "response.completed", response: { status: "completed" } });
		const confirmed = tracker.finalize({
			ok: true,
			message: { stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
		});
		expect(confirmed?.receipt?.account).toBe(ACCT_PRIMARY);

		// Large multi-chunk frame finishes well within linear time budget.
		const bigTracker = new AttemptTracker({
			providerId: PROVIDER_ID,
			modelId: "gpt-5",
			registeredApi: "openai-responses",
			operation: "ordinary",
			protocolNegotiated: true,
		});
		const chunk = new Uint8Array(256).fill(97); // "a"
		const bigStart = Date.now();
		const bigStream = new ReadableStream<Uint8Array>({
			start(c) {
				c.enqueue(new TextEncoder().encode("data: "));
				for (let i = 0; i < 2000; i++) c.enqueue(chunk);
				c.enqueue(new TextEncoder().encode("\n\n"));
				c.close();
			},
		});
		const outBuf = await new Response(bigStream.pipeThrough(createSseReceiptStripper(bigTracker))).arrayBuffer();
		expect(outBuf.byteLength).toBe(6 + 2000 * 256 + 2);
		expect(Date.now() - bigStart).toBeLessThan(1000);
	});
});
