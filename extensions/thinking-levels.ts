/**
 * Thinking-level validation and clamping for Pi `>=1.8.0`:
 * - Refuses unsupported CLI levels (`--thinking`, `--model:level`, `--models:level`) in one-shot modes (`print`, `json`).
 * - Clamps Codex-format request options and mid-conversation `configuration_update` efforts to supported levels.
 */
export const PI_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type PiLevel = (typeof PI_LEVELS)[number];

export interface LevelModel {
	provider?: string;
	id?: string;
	reasoning?: boolean;
	thinkingLevelMap?: Partial<Record<string, string | null | undefined>>;
}

export function isPiLevel(value: unknown): value is PiLevel {
	return typeof value === "string" && (PI_LEVELS as readonly string[]).includes(value);
}

/** Levels Pi offers for `model` (matches `getSupportedThinkingLevels`). */
export function supportedThinkingLevels(model: LevelModel): PiLevel[] {
	if (!model.reasoning) return ["off"];
	return PI_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

/** Clamp an unsupported level to the next supported level up, else the next one down. */
export function clampThinkingLevel(model: LevelModel, level: PiLevel): PiLevel {
	const available = supportedThinkingLevels(model);
	if (available.includes(level)) return level;
	const index = PI_LEVELS.indexOf(level);
	for (let i = index; i < PI_LEVELS.length; i++) if (available.includes(PI_LEVELS[i])) return PI_LEVELS[i];
	for (let i = index - 1; i >= 0; i--) if (available.includes(PI_LEVELS[i])) return PI_LEVELS[i];
	return available[0] ?? "off";
}

export interface RequestedLevel {
	level: PiLevel;
	asked: string;
}

export interface CommandLine {
	thinking?: PiLevel;
	model?: string;
	provider?: string;
	models?: { given: string; patterns: string[] };
}

/** Parse Pi's model/thinking CLI flags (last flag wins; stops at `--`). */
export function readCommandLine(argv: readonly string[]): CommandLine {
	const line: CommandLine = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") break;
		if (i + 1 >= argv.length) continue;
		if (arg === "--thinking") {
			const value = argv[++i];
			if (isPiLevel(value)) line.thinking = value;
		} else if (arg === "--model") {
			line.model = argv[++i];
		} else if (arg === "--provider") {
			line.provider = argv[++i];
		} else if (arg === "--models") {
			const given = argv[++i]!;
			const patterns = given
				.split(",")
				.map((p) => p.trim())
				.filter((p) => p.length > 0);
			line.models = { given, patterns };
		}
	}
	return line;
}

const mayAskLevel = (line: CommandLine): boolean =>
	!!line.thinking || !!line.model?.includes(":") || !!line.models?.patterns.some((p) => p.includes(":"));

export interface ModelRef {
	provider: string;
	id: string;
	name?: string;
}

export interface ModelReading {
	model(text: string, provider: string | undefined): { model?: ModelRef; thinkingLevel?: string } | undefined;
	scope(patterns: string[]): Promise<Array<{ model: ModelRef; thinkingLevel?: string }>>;
}

const sameModel = (a: ModelRef | undefined, b: ModelRef | undefined) =>
	!!a && !!b && a.provider === b.provider && a.id === b.id;

/** Literal fallback when Pi's model registry resolver is unavailable. */
export function literalModelReading(models: readonly ModelRef[]): ModelReading {
	const find = (text: string, provider: string | undefined) => {
		const lower = text.trim().toLowerCase();
		const pool = provider ? models.filter((m) => m.provider.toLowerCase() === provider.toLowerCase()) : models;
		return pool.find((m) => m.id.toLowerCase() === lower || `${m.provider}/${m.id}`.toLowerCase() === lower);
	};
	const read = (text: string, provider: string | undefined) => {
		const whole = find(text, provider);
		if (whole) return { model: whole };
		const colon = text.lastIndexOf(":");
		const suffix = colon === -1 ? "" : text.slice(colon + 1);
		if (!isPiLevel(suffix)) return undefined;
		const base = find(text.slice(0, colon), provider);
		return base ? { model: base, thinkingLevel: suffix } : undefined;
	};
	return {
		model: read,
		scope: async (patterns) =>
			patterns.flatMap((pattern) => {
				const found = read(pattern, undefined);
				return found?.model ? [{ model: found.model, thinkingLevel: found.thinkingLevel }] : [];
			}),
	};
}

export interface RegistryLike {
	getAll(): readonly ModelRef[];
	getAvailable(): readonly ModelRef[] | Promise<readonly ModelRef[]>;
	hasConfiguredAuth(model: ModelRef): boolean;
}

export interface PiResolvers {
	resolveCliModel: (options: { cliProvider?: string; cliModel?: string; modelRuntime: never }) => {
		model?: ModelRef;
		thinkingLevel?: string;
		error?: string;
	};
	resolveModelScopeWithDiagnostics: (
		patterns: string[],
		modelRuntime: never,
	) => Promise<{ scopedModels: Array<{ model: ModelRef; thinkingLevel?: string }> }>;
}

/** Adapter around Pi's own `resolveCliModel` and `resolveModelScopeWithDiagnostics`. */
export function piModelReading(registry: RegistryLike, resolvers: PiResolvers): ModelReading {
	const models = () => [...registry.getAll()];
	const hasConfiguredAuth = (provider: string) => {
		const model = registry.getAll().find((m) => m.provider === provider);
		return !!model && registry.hasConfiguredAuth(model);
	};
	return {
		model: (text, provider) => {
			const resolved = resolvers.resolveCliModel({
				cliProvider: provider,
				cliModel: text,
				modelRuntime: { getModels: models, hasConfiguredAuth } as never,
			});
			return resolved.model ? { model: resolved.model, thinkingLevel: resolved.thinkingLevel } : undefined;
		},
		scope: async (patterns) => {
			const available = async () => [...(await registry.getAvailable())];
			return (await resolvers.resolveModelScopeWithDiagnostics(patterns, { getAvailable: available } as never))
				.scopedModels;
		},
	};
}

export interface SessionStart {
	reason?: string;
	continued: boolean;
}

/** Determine the CLI-requested thinking level for `selected` (`--thinking` > `--model:level` > `--models:level`). */
export async function requestedThinkingLevel(
	line: CommandLine,
	selected: ModelRef | undefined,
	reading: ModelReading,
	start: SessionStart = { continued: false },
): Promise<RequestedLevel | undefined> {
	if (line.thinking) return { level: line.thinking, asked: `--thinking ${line.thinking}` };
	if (line.model) {
		const read = reading.model(line.model, line.provider);
		if (read?.model) {
			return isPiLevel(read.thinkingLevel)
				? { level: read.thinkingLevel, asked: `--model ${line.model}` }
				: undefined;
		}
	}
	if (!line.models || !selected || start.continued || (start.reason && start.reason !== "startup")) return undefined;
	if (!line.models.patterns.some((p) => p.includes(":"))) return undefined;
	const scoped = (await reading.scope(line.models.patterns)).find((entry) => sameModel(entry.model, selected));
	return isPiLevel(scoped?.thinkingLevel)
		? { level: scoped.thinkingLevel, asked: `--models ${line.models.given}` }
		: undefined;
}

export function unsupportedLevelMessage(model: LevelModel, requested: RequestedLevel): string {
	const name = model.provider && model.id ? `${model.provider}/${model.id}` : (model.id ?? "the model");
	const levels = supportedThinkingLevels(model);
	return (
		`[pi-provimux] ${name} has no thinking level "${requested.level}" (asked with ${requested.asked}); ` +
		`its levels: ${levels.join(", ")}. Nothing was sent: run again with --thinking set to one of them.`
	);
}

export type ListRead = "saved" | "unsaved" | undefined;

const refreshCommand = (name: string) => `pi -p --no-session --model ${name} /provimux-refresh`;

export function changedRegistrationMessage(model: LevelModel, requested: RequestedLevel, list?: ListRead): string {
	const name = model.provider && model.id ? `${model.provider}/${model.id}` : (model.id ?? "the model");
	const then =
		list === "saved"
			? " Your server's list has now been read and saved: run the command again."
			: list === "unsaved"
				? ` Run the command again; if it is refused again, run \`${refreshCommand(name)}\` once, then the command.`
				: " Run the command again.";
	return (
		`[pi-provimux] Pi set this run's thinking level for ${name} from the model list it had saved, before your ` +
		`server's list was read again, so the request would not carry the thinking level "${requested.level}" asked ` +
		`with ${requested.asked}. Nothing was sent.${then}`
	);
}

const ONE_SHOT_MODES = new Set(["print", "json"]);
const CONTEXT_ENTRIES = new Set(["message", "custom_message", "compaction", "branch_summary"]);

export interface InputGuardContext {
	mode?: string;
	model?: LevelModel;
	modelRegistry?: RegistryLike;
	sessionManager?: { getBranch(): ReadonlyArray<{ type?: string }> };
}

interface InputGuardApi {
	on(event: "input", handler: (event: unknown, ctx: InputGuardContext) => unknown): void;
	on(event: "session_start", handler: (event: { reason?: string }, ctx: InputGuardContext) => unknown): void;
	getThinkingLevel?(): string;
}

async function loadPiResolvers(): Promise<PiResolvers> {
	const mod = (await import("@earendil-works/pi-coding-agent")) as unknown as PiResolvers;
	return {
		resolveCliModel: mod.resolveCliModel,
		resolveModelScopeWithDiagnostics: mod.resolveModelScopeWithDiagnostics,
	};
}

/** Refuse one-shot runs whose requested CLI thinking level is unsupported or mismatched with session startup level. */
export function registerThinkingLevelGuard(
	pi: InputGuardApi,
	providerId: string,
	argv: readonly string[] = process.argv.slice(2),
	report: (message: string) => void = (message) => console.error(message),
	resolvers: () => Promise<PiResolvers> = loadPiResolvers,
	settleList: () => Promise<ListRead> = async () => undefined,
): void {
	const line = readCommandLine(argv);
	if (!mayAskLevel(line)) return;
	let start: SessionStart | undefined;
	pi.on("session_start", (event, ctx) => {
		if (start) return;
		let continued = false;
		try {
			continued = !!ctx.sessionManager?.getBranch().some((entry) => CONTEXT_ENTRIES.has(entry.type ?? ""));
		} catch {}
		start = { reason: event?.reason, continued };
	});
	let requestedOnce: Promise<RequestedLevel | undefined> | undefined;
	let reported = false;
	pi.on("input", async (_event, ctx) => {
		if (!ONE_SHOT_MODES.has(ctx.mode ?? "")) return { action: "continue" };
		const model = ctx.model;
		if (!model || model.provider !== providerId) return { action: "continue" };
		requestedOnce ??= (async () => {
			const selected = model.id ? { provider: model.provider ?? providerId, id: model.id } : undefined;
			const registry = ctx.modelRegistry;
			const literal = () => literalModelReading(registry?.getAll() ?? (selected ? [selected] : []));
			try {
				const reading = registry ? piModelReading(registry, await resolvers()) : literal();
				return await requestedThinkingLevel(line, selected, reading, start);
			} catch {
				return requestedThinkingLevel(line, selected, literal(), start);
			}
		})().catch(() => undefined);
		const requested = await requestedOnce;
		if (!requested) return { action: "continue" };
		const level = pi.getThinkingLevel?.();
		const lacks = !supportedThinkingLevels(model).includes(requested.level);
		if (!lacks && (level === undefined || level === requested.level)) return { action: "continue" };
		process.exitCode = 1;
		if (!reported) {
			reported = true;
			const list = await settleList().catch((): ListRead => "unsaved");
			report(refusalMessage(model, requested, lacks, list, ctx.modelRegistry));
		}
		return { action: "handled" };
	});
}

function refusalMessage(
	model: LevelModel,
	requested: RequestedLevel,
	lacks: boolean,
	list: ListRead,
	registry: RegistryLike | undefined,
): string {
	if (!lacks) return changedRegistrationMessage(model, requested, list);
	if (list === "saved") {
		let now: LevelModel | undefined;
		try {
			now = registry?.getAll().find((one) => one.provider === model.provider && one.id === model.id) as
				| LevelModel
				| undefined;
		} catch {}
		if (now && supportedThinkingLevels(now).includes(requested.level)) {
			return changedRegistrationMessage(model, requested, list);
		}
	}
	const lacking = unsupportedLevelMessage(model, requested);
	if (list !== "unsaved") return lacking;
	const name = model.provider && model.id ? `${model.provider}/${model.id}` : (model.id ?? "the model");
	return (
		`${lacking} Pi's list of models was still being read from your server: if the model has that level there, run ` +
		`\`${refreshCommand(name)}\` once, then the command again.`
	);
}

/** Clamp `reasoning` / `reasoningEffort` in Codex request options to supported levels. */
export function withSupportedLevel<O extends object | undefined>(model: LevelModel, options: O): O {
	if (!options) return options;
	const record = options as Record<string, unknown>;
	let next: Record<string, unknown> | undefined;
	for (const key of ["reasoning", "reasoningEffort"] as const) {
		const value = record[key];
		if (!isPiLevel(value) || value === "off" || supportedThinkingLevels(model).includes(value)) continue;
		const moved = clampThinkingLevel(model, value);
		next ??= { ...record };
		next[key] = moved === "off" ? undefined : moved;
	}
	return (next ?? options) as O;
}

function effortOfLevel(model: LevelModel, level: PiLevel): string | undefined {
	const mapped = model.thinkingLevelMap?.[level];
	if (level === "off") return mapped === undefined ? "none" : (mapped ?? undefined);
	return mapped ?? level;
}

function levelOfEffort(model: LevelModel, effort: string): PiLevel | undefined {
	const mapped = PI_LEVELS.find((level) => model.thinkingLevelMap?.[level] === effort);
	if (mapped) return mapped;
	if (effort === "none") return "off";
	return isPiLevel(effort) ? effort : undefined;
}

export function supportedEffort(model: LevelModel, effort: string): string | undefined {
	const level = levelOfEffort(model, effort);
	if (!level || supportedThinkingLevels(model).includes(level)) return effort;
	return effortOfLevel(model, clampThinkingLevel(model, level));
}

interface EffortItem {
	type?: unknown;
	reasoning?: { effort?: unknown };
}

/** Clamp request-level and `configuration_update` efforts on a Codex body, dropping redundant updates. */
export function withSupportedEfforts<T extends Record<string, unknown>>(model: LevelModel, body: T): T {
	if (!model.reasoning) return body;
	let moved = false;
	const reasoning = body.reasoning as { effort?: unknown } | undefined;
	let nextReasoning = reasoning;
	let inForce: string | undefined;
	if (reasoning && typeof reasoning === "object" && typeof reasoning.effort === "string") {
		inForce = supportedEffort(model, reasoning.effort);
		if (inForce !== reasoning.effort) {
			moved = true;
			nextReasoning = { ...reasoning, effort: inForce };
		}
	}
	const input = Array.isArray(body.input) ? (body.input as EffortItem[]) : undefined;
	const nextInput: EffortItem[] = [];
	for (const item of input ?? []) {
		const effort = item?.type === "configuration_update" ? item.reasoning?.effort : undefined;
		if (typeof effort !== "string") {
			nextInput.push(item);
			continue;
		}
		const next = supportedEffort(model, effort);
		if (next !== effort) moved = true;
		if (next === undefined || (inForce !== undefined && next === inForce)) continue;
		nextInput.push(next === effort ? item : { ...item, reasoning: { ...item.reasoning, effort: next } });
		inForce = next;
	}
	if (!moved) return body;
	return {
		...body,
		...(nextReasoning !== reasoning ? { reasoning: nextReasoning } : {}),
		...(input ? { input: nextInput } : {}),
	};
}
