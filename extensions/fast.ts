export type FastPreference = boolean | "ultrafast";
export type FastServiceTier = "priority" | "ultrafast";
/** A core price of a tier: one providers.dev may publish beside others, or not. */
export type CoreRate = "input" | "output";

const CORE_RATES: readonly CoreRate[] = ["input", "output"];

/** The core prices named in a sentence: `input`, `output`, or both joined by `joiner`. */
export const coreRatesText = (rates: readonly CoreRate[], joiner: "or" | "and" = "or"): string =>
	rates.join(` ${joiner} `);

const ALL_TIERS: readonly FastServiceTier[] = ["priority", "ultrafast"];

/**
 * The global speed preference, and the service tiers each model's providers.dev entry offers (its `service_tier`
 * control): Fast sends `priority` and Ultra Fast `ultrafast`, each only to a model whose entry offers it.
 */
export class FastModeController {
	private tiersByModel = new Map<string, readonly FastServiceTier[]>();
	/** The offered tiers providers.dev publishes no price for, by model. */
	private unpricedByModel = new Map<string, readonly FastServiceTier[]>();
	/** The core prices providers.dev leaves out of an offered tier it publishes other prices for, by model. */
	private ratesUnknownByModel = new Map<string, Partial<Record<FastServiceTier, readonly CoreRate[]>>>();
	/** Models no tier is sent to because an account that may answer them has unknown support for it. */
	private tierSupportUnknown = new Set<string>();
	/** Models whose last answer named an entry whose price is unknown: counted 0, and said. */
	private answerPriceUnknown = new Set<string>();

	private preference: FastPreference;

	constructor(preference: FastPreference) {
		this.preference = preference;
	}

	getPreference(): FastPreference {
		return this.preference;
	}

	setPreference(preference: FastPreference): void {
		this.preference = preference;
	}

	/** The tiers each registered model's entry offers (`PiProviderModel.serviceTiers`); a model with none: no tier. */
	setServiceTiers(
		models: Iterable<{
			id: string;
			serviceTiers?: readonly FastServiceTier[];
			tierCosts?: Partial<Record<FastServiceTier, unknown>>;
			tierRatesUnknown?: Partial<Record<FastServiceTier, unknown>>;
			serviceTiersUnknown?: boolean;
		}>,
	): void {
		this.tiersByModel = new Map();
		this.unpricedByModel = new Map();
		this.ratesUnknownByModel = new Map();
		this.tierSupportUnknown = new Set();
		for (const model of models) {
			const id = model.id.trim();
			if (id && model.serviceTiersUnknown) this.tierSupportUnknown.add(id);
			if (!id || !model.serviceTiers || model.serviceTiers.length === 0) continue;
			this.tiersByModel.set(id, [...model.serviceTiers]);
			const unpriced = model.serviceTiers.filter((tier) => model.tierCosts?.[tier] === null);
			if (unpriced.length > 0) this.unpricedByModel.set(id, unpriced);
			// Only what the mapping recorded from the readings: Pi's 0 is never read as a missing price.
			const partial: Partial<Record<FastServiceTier, readonly CoreRate[]>> = {};
			for (const tier of model.serviceTiers) {
				const listed = model.tierRatesUnknown?.[tier];
				if (unpriced.includes(tier) || !Array.isArray(listed)) continue;
				const missing = CORE_RATES.filter((rate) => listed.includes(rate));
				if (missing.length > 0) partial[tier] = missing;
			}
			if (Object.keys(partial).length > 0) this.ratesUnknownByModel.set(id, partial);
		}
	}

	/** The tier is offered for the model and providers.dev publishes no price for it: Pi counts it at 0, unknown. */
	isTierPriceUnknown(modelId: string, tier: FastServiceTier): boolean {
		return this.unpricedByModel.get(modelId.trim())?.includes(tier) === true;
	}

	/**
	 * The core prices (input, output) providers.dev leaves out of an offered tier it publishes other prices for: Pi
	 * counts only those as 0. Empty when the tier is priced whole, has no price at all, or is not offered.
	 */
	tierRatesUnknown(modelId: string, tier: FastServiceTier): readonly CoreRate[] {
		return this.ratesUnknownByModel.get(modelId.trim())?.[tier] ?? [];
	}

	/** No tier is sent to the model: whether every account that may answer it supports one is unknown. */
	isTierSupportUnknown(modelId: string): boolean {
		return this.tierSupportUnknown.has(modelId.trim());
	}

	/** The price of the model's last answer: unknown (its entry is not in the data held) or known. */
	setAnswerPriceUnknown(modelId: string, unknown: boolean): void {
		if (unknown) this.answerPriceUnknown.add(modelId.trim());
		else this.answerPriceUnknown.delete(modelId.trim());
	}

	isAnswerPriceUnknown(modelId: string): boolean {
		return this.answerPriceUnknown.has(modelId.trim());
	}

	/** Models that offer both tiers, by id (tests and callers that know no more). */
	setSupportedModelIds(modelIds: Iterable<string>): void {
		this.setServiceTiers(Array.from(modelIds, (id) => ({ id, serviceTiers: ALL_TIERS })));
	}

	isEnabled(): boolean {
		return this.preference !== false;
	}

	/** The model offers a tier Fast or Ultra Fast sends. */
	isModelSupported(modelId: string): boolean {
		return this.tiersByModel.has(modelId.trim());
	}

	/** The tier the preference names, where the model offers it; else none is sent. */
	getServiceTierFor(modelId: string): FastServiceTier | undefined {
		return this.serviceTierUnder(modelId, this.preference);
	}

	/** The tier a preference would send to the model: what a start with it sends (`/fast` saves one for the next). */
	serviceTierUnder(modelId: string, preference: FastPreference): FastServiceTier | undefined {
		if (preference === false) return undefined;
		const tier: FastServiceTier = preference === "ultrafast" ? "ultrafast" : "priority";
		return this.tiersByModel.get(modelId.trim())?.includes(tier) ? tier : undefined;
	}
}
