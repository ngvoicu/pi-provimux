// No test reaches the network: a request that no test answered, to anywhere but this machine, is refused, and the file
// that sent it fails. So no test asks models.dev or providers.dev for real; each answers them from a fixture. Ports
// 8317 and 8787 (a real gateway's) are refused on this machine too.
import { afterAll, beforeEach, expect } from "vitest";
import { resetStartRecords } from "../extensions/start.ts";

const refused: string[] = [];
const local = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const realFetch = globalThis.fetch;

globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	const gateway = url.port === "8317" || url.port === "8787";
	if ((local.has(url.hostname) && !gateway) || url.hostname.endsWith(".invalid")) return realFetch(input, init);
	refused.push(`${expect.getState().currentTestName ?? "(no test)"}: ${url.href}`);
	throw new Error(`a test sent a request to the network: ${url.href}`);
}) as typeof fetch;

afterAll(() => {
	expect(refused).toEqual([]);
});

// Each test starts its own Pi process as far as the extension knows: no test registers what another test's start read.
// A test that loads the extension twice for one agent folder is a second session of one process (start.ts).
beforeEach(() => {
	resetStartRecords();
});
