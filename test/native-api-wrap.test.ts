// Pi's API provider, wrapped for this extension's models, and wrapped again when resetApiProviders replaces it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROVIDER_ID } from "../extensions/config.ts";
import { ensureNativeApiWrap, registerNativeApiWrap } from "../extensions/native-api-wrap.ts";
import { canonicalDir } from "../extensions/readings/index.ts";
import { attachModelBinding, getRuntime, type ModelBinding } from "../extensions/runtime.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("ensureNativeApiWrap across resetApiProviders", () => {
	it("re-wraps a replaced provider object and keeps instance dispatch, without double-wrapping an outer wrapper", () => {
		const dir = makeTempDir("pipmx-native-api-wrap-");

		// ensureNativeApiWrap re-wraps only when provider object identity changes.
		const api = "test-native-api-reset";
		const calls: string[] = [];
		let currentImpl = {
			stream: () => "orig-1",
			streamSimple: () => "orig-1",
		};
		const binding = {
			agentDir: canonicalDir(dir),
			instanceId: "inst-native-api-reset",
			providerId: PROVIDER_ID,
			getConnection: () => undefined,
			protocol3Enabled: () => false,
			isKeeperFetch: () => undefined,
			keeperMessagesUrl: () => undefined,
			transport: {} as never,
		} satisfies ModelBinding;
		const release = registerNativeApiWrap({
			api,
			getApiProvider: () => currentImpl,
			instanceId: binding.instanceId,
			agentDir: binding.agentDir,
			binding,
			wrapStream: (orig) => (m, c, o) => {
				calls.push("wrapped");
				return orig(m, c, o);
			},
		});
		try {
			// External outer wrapper on the same object must NOT trigger double-wrap.
			const prev = currentImpl.streamSimple;
			currentImpl.streamSimple = (...args) => {
				calls.push("outer");
				return (prev as (...a: unknown[]) => string)(...args);
			};
			expect(ensureNativeApiWrap(api, () => currentImpl)).toBe(false);

			// Replacing provider object (resetApiProviders) triggers re-wrap and preserves instance dispatch.
			currentImpl = { stream: () => "orig-2", streamSimple: () => "orig-2" };
			expect(ensureNativeApiWrap(api, () => currentImpl)).toBe(true);
			const model = attachModelBinding({ provider: PROVIDER_ID, id: "gpt-5", api }, binding);
			calls.length = 0;
			expect((currentImpl.streamSimple as (m: unknown, c: unknown, o: unknown) => unknown)(model, {}, {})).toBe(
				"orig-2",
			);
			expect(calls).toEqual(["wrapped"]);
		} finally {
			release();
			expect(getRuntime().apiWraps.has(api)).toBe(false);
		}
	});
});
