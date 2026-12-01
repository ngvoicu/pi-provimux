/**
 * Pi is offline (`pi --offline`, which sets PI_OFFLINE=1, or PI_OFFLINE set to 1, true or yes, as Pi reads it): the
 * extension sends nothing of its own at start or in the background, neither to the gateway nor to providers.dev.
 */
export function isPiOffline(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env.PI_OFFLINE?.trim().toLowerCase();
	return value === "1" || value === "true" || value === "yes";
}
